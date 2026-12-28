import fs from "node:fs";
import path from "node:path";
import { SqliteDatabase as Database } from "../../src/store/driver";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createContext, StartupError, type AppContext } from "../../src/app/context";
import { loadConfig } from "../../src/config/loader";
import type { Config } from "../../src/config/schema";
import { AddressInUseError } from "../../src/server/server";
import type { WebhookEnvelope } from "../../src/server/payload";
import { Store, StoreError } from "../../src/store/store";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, outlineSignature, useCleanSecrets, useTempDirs, waitFor, writeConfig } from "../helpers";

const started: AppContext[] = [];
const tmp = useTempDirs();
useCleanSecrets();

afterEach(async () => {
  for (const context of started.splice(0)) await context.stop().catch(() => undefined);
});

function configIn(dir: string, overrides: { port?: number; yaml?: string } = {}): Config {
  const file = writeConfig(dir, overrides.yaml ?? MINIMAL_YAML);
  const loaded = loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir });
  return { ...loaded.config, server: { ...loaded.config.server, port: overrides.port ?? 0 } };
}

async function startContext(config: Config, onEvent: (envelope: WebhookEnvelope) => void = () => undefined) {
  const context = await createContext(config, { onEvent });
  started.push(context);
  return context;
}

const logText = (config: Config) => fs.readFileSync(path.join(config.log.dir, "app.log"), "utf8");

describe("createContext", () => {
  test("composes the config, logger, store, client and receiver from one config", async () => {
    const dir = tmp("ctx");
    const config = configIn(dir);
    const events: WebhookEnvelope[] = [];
    const context = await startContext(config, (envelope) => void events.push(envelope));

    expect(context.config).toBe(config);
    expect(context.store.path).toBe(config.storage.sqlitePath);
    expect(context.store.schemaVersion).toBe(2);
    expect(context.server).toMatchObject({ host: "127.0.0.1" });
    expect(context.server.port).toBeGreaterThan(0);

    const body = JSON.stringify({
      id: "7d3e2c1b-9a8f-4e5d-b6c7-0f1e2d3c4b5a",
      actorId: "0a9c8f3e-6c1d-4b2e-8f4a-1b2c3d4e5f60",
      webhookSubscriptionId: "5f2b6a4e-0d55-4c43-9a0b-3c8f0f1f6a11",
      createdAt: new Date().toISOString(),
      event: "documents.update",
      payload: { id: "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e", model: { title: "Agents.md" } },
    });
    const accepted = await fetch(`http://127.0.0.1:${context.server.port}/webhook`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", "outline-signature": outlineSignature(body, FAKE_SECRET) },
    });
    expect(accepted.status).toBe(200);
    await waitFor(() => events.length === 1, "the delivery to be handed on");
    expect(events).toHaveLength(1);
    expect(context.store.eventCounts().pending).toBe(1);
    expect((await fetch(`http://127.0.0.1:${context.server.port}/health`)).status).toBe(200);
  });

  test("the client comes from the outline section of the config", async () => {
    const dir = tmp("client");
    const config = configIn(dir, { yaml: MINIMAL_YAML.replace("outline:\n", `outline:\n  baseUrl: ${`https://outline.example.com///`}\n`) });
    const context = await startContext(config);
    const spy = spyOn(globalThis, "fetch");
    try {
      spy.mockImplementation(Object.assign((): Promise<Response> => Promise.resolve(Response.json({ data: {} })), { preconnect: fetch.preconnect }));
      await context.client.documentsInfo("doc-id").catch(() => undefined);
      expect(spy).toHaveBeenCalledTimes(1);
      const [url, init] = spy.mock.calls[0] ?? [];
      expect(url).toBe("https://outline.example.com/api/documents.info");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${FAKE_KEY}`);
    } finally {
      spy.mockRestore();
    }
  });

  test("writes one start-up line to the log, with the address and without any secret", async () => {
    const dir = tmp("log");
    const config = configIn(dir);
    const context = await startContext(config);
    const lines = logText(config).trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines).toEqual([expect.objectContaining({ level: 30, msg: "webhook receiver listening", host: "127.0.0.1", port: context.server.port })]);
    expect(logText(config)).not.toContain(FAKE_KEY.slice(2));
    expect(logText(config)).not.toContain(FAKE_SECRET.slice(2));
  });

  test("the database file is private and leaves no sidecar behind after stop", async () => {
    const dir = tmp("files");
    const config = configIn(dir);
    const context = await startContext(config);
    expect(fs.statSync(config.storage.sqlitePath).mode & 0o777).toBe(0o600);
    await context.stop();
    expect(fs.readdirSync(path.dirname(config.storage.sqlitePath)).filter((name) => name.includes("-wal") || name.includes("-shm"))).toEqual([]);
  });

  test("stop() shuts the receiver and closes the store, and may be called again", async () => {
    const dir = tmp("stop");
    const config = configIn(dir);
    const context = await startContext(config);
    const port = context.server.port;
    await context.stop();
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    expect(() => context.store.docCounts()).toThrow(StoreError);
    await expect(context.stop()).resolves.toBeUndefined();
    const reopened = new Store(config.storage.sqlitePath);
    expect(reopened.docCounts()).toEqual({ total: 0, active: 0, deleted: 0 });
    reopened.close();
  });
});

describe("createContext when a step fails", () => {
  test.skipIf(process.getuid?.() === 0)("a log folder that cannot be written is reported as a start-up error with its path", async () => {
    const dir = tmp("nolog");
    const config = configIn(dir);
    fs.mkdirSync(config.log.dir, { recursive: true });
    fs.chmodSync(config.log.dir, 0o500);
    try {
      const error = (await createContext(config, { onEvent: () => undefined }).catch((caught: unknown) => caught)) as StartupError;
      expect(error).toBeInstanceOf(StartupError);
      expect(error.name).toBe("StartupError");
      expect(error.message).toBe(`cannot write to the log folder ${config.log.dir} (EACCES)`);
      expect(error.cause).toBeInstanceOf(Error);
      expect(fs.existsSync(config.storage.sqlitePath)).toBe(false);
    } finally {
      fs.chmodSync(config.log.dir, 0o700);
    }
  });

  test("a database that cannot be opened is reported by the store, before anything listens", async () => {
    const dir = tmp("nodb");
    const config = { ...configIn(dir), storage: { sqlitePath: dir } };
    const caught = (await createContext(config, { onEvent: () => undefined }).catch((error: unknown) => error)) as StoreError;
    expect(caught).toBeInstanceOf(StoreError);
    expect(caught.message).toBe(`cannot open the database at ${dir}`);
  });

  test("a database from a newer version is refused as a start-up failure", async () => {
    const dir = tmp("newer");
    const config = configIn(dir);
    const first = await startContext(config);
    await first.stop();
    const raw = new Database(config.storage.sqlitePath);
    raw.query("INSERT INTO schema_migrations (version) VALUES (99)").run();
    raw.close();
    await expect(createContext(config, { onEvent: () => undefined })).rejects.toThrow("schema version 99");
  });

  test("a port that is taken is reported as such, and nothing is left open or locked", async () => {
    const dir = tmp("port");
    const config = configIn(dir);
    const first = await startContext(config);
    const secondConfig = { ...configIn(tmp("port2")), server: { ...config.server, port: first.server.port } };
    const error = (await createContext(secondConfig, { onEvent: () => undefined }).catch((caught: unknown) => caught)) as AddressInUseError;
    expect(error).toBeInstanceOf(AddressInUseError);
    expect(error.port).toBe(first.server.port);
    expect((await fetch(`http://127.0.0.1:${first.server.port}/health`)).status).toBe(200);
    const reopened = new Store(secondConfig.storage.sqlitePath);
    expect(reopened.docCounts().total).toBe(0);
    reopened.close();
  });

  test("an address this machine does not have is reported as a start-up error with the cause", async () => {
    const dir = tmp("noaddr");
    const base = configIn(dir);
    const config = { ...base, server: { ...base.server, host: "203.0.113.1" } };
    const error = (await createContext(config, { onEvent: () => undefined }).catch((caught: unknown) => caught)) as StartupError;
    expect(error).toBeInstanceOf(StartupError);
    expect(error.message).toBe("cannot listen on 203.0.113.1:0");
    expect(error.cause).toBeInstanceOf(Error);
    const reopened = new Store(config.storage.sqlitePath);
    reopened.close();
  });

  test("an address this machine does not have on a real port is a start-up failure, not a taken port", async () => {
    const dir = tmp("noaddr2");
    const base = configIn(dir);
    const config = { ...base, server: { ...base.server, host: "203.0.113.9", port: 41999 } };
    const error = (await createContext(config, { onEvent: () => undefined }).catch((caught: unknown) => caught)) as StartupError;
    expect(error).toBeInstanceOf(StartupError);
    expect(error.message).toBe("cannot listen on 203.0.113.9:41999");
    expect(error.cause).toBeInstanceOf(Error);
  });
});
