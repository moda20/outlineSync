import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { runDoctor, type DoctorOptions } from "../../src/app/doctor";
import { loadConfig, type LoadedConfig } from "../../src/config/loader";
import { SqliteDatabase as Database } from "../../src/store/driver";
import { Store } from "../../src/store/store";
import { MIGRATIONS } from "../../src/store/migrations";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, useCleanSecrets, useTempDirs } from "../helpers";
import { API_ORIGIN } from "../fixtures/outline-api";
import { outlineRoutes, page, subscription, type Recorded } from "../fixtures/outline-routes";

const EVENT_LIST = [
  "documents.create",
  "documents.publish",
  "documents.unpublish",
  "documents.archive",
  "documents.unarchive",
  "documents.restore",
  "documents.move",
  "documents.update",
  "documents.title_change",
  "documents.delete",
  "documents.permanent_delete",
  "collections.create",
  "collections.update",
  "collections.delete",
  "collections.archive",
  "collections.restore",
  "collections.move",
];

function config(dir: string, change: { host?: string; port?: number; secrets?: "literal" | "equal" } = {}): LoadedConfig {
  const key = change.secrets === undefined ? "${OUTLINE_API_KEY}" : change.secrets === "equal" ? FAKE_KEY : FAKE_KEY;
  const secret = change.secrets === undefined ? "${OUTLINE_WEBHOOK_SECRET}" : change.secrets === "equal" ? FAKE_KEY : FAKE_SECRET;
  const file = path.join(dir, "config.yaml");
  fs.writeFileSync(
    file,
    [
      "server:",
      `  webhookSecret: ${secret}`,
      `  host: ${change.host ?? "127.0.0.1"}`,
      `  port: ${change.port ?? 48127}`,
      "outline:",
      `  apiKey: ${key}`,
      `  baseUrl: ${API_ORIGIN}`,
      "sync:",
      "  rootDir: ./docs",
      "  targets:",
      "    - kind: collection",
      "      collection: Personal",
      "storage:",
      "  sqlitePath: ./data/state.sqlite",
      "log:",
      "  dir: ./logs",
      "",
    ].join("\n"),
  );
  return loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) }, out: () => out.join(""), err: () => err.join("") };
}

const lines = (text: string) => text.split("\n").filter((line) => line !== "");
const verdictOf = (text: string, name: string) => lines(text).find((line) => line.slice(5).startsWith(name.padEnd(14)));
// A check line as the doctor prints it.
const said = (verdict: string, name: string, detail: string) => `${verdict.padEnd(5)}${name.padEnd(14)}${detail}`;

describe("doctor, offline", () => {
  useCleanSecrets();
  const tmp = useTempDirs();
  const probes: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of probes.splice(0)) await stop();
  });

  test("a fresh setup passes, with one warning that there is no database yet, and asks nothing from Outline", async () => {
    const routes = outlineRoutes(() => undefined);
    try {
      const dir = tmp("fresh");
      const out = capture();
      expect(await runDoctor(config(dir), out.io, { online: false })).toBe(0);
      for (const name of ["config file", "secrets", "log folder", "data folder", "sync folder", "links", "port"]) {
        expect(verdictOf(out.out(), name), name).toMatch(/^PASS/);
      }
      expect(verdictOf(out.out(), "store")).toMatch(/^WARN .*no database yet/);
      expect(out.out()).toContain("7 passed, 1 warning, 0 failed");
      expect(out.out()).toContain("Add --online");
      expect(routes.calls).toEqual([]);
      // The folders the app would create exist now, and nothing else was left in them.
      for (const folder of ["logs", "data", "docs"]) expect(fs.readdirSync(path.join(dir, folder))).toEqual([]);
      expect(out.err()).toBe("");
    } finally {
      routes.restore();
    }
  });

  test("after a sync the store passes with its schema version, and the log may go to standard output", async () => {
    const dir = tmp("store");
    const loaded = config(dir);
    new Store(loaded.config.storage.sqlitePath).close();
    const out = capture();
    expect(await runDoctor({ ...loaded, config: { ...loaded.config, log: { ...loaded.config.log, destination: "stdout" } } }, out.io, { online: false })).toBe(0);
    expect(verdictOf(out.out(), "store")).toBe(`PASS store         ${loaded.config.storage.sqlitePath}, schema version 2 of 2 (0 documents tracked)`);
    expect(verdictOf(out.out(), "log folder")).toBe(said("PASS", "log folder", "logs go to standard output"));
    expect(out.out()).toContain("8 passed, 0 warnings, 0 failed");
  });

  test("the same value for both secrets fails, and a config with secrets in it that others can read is a warning", async () => {
    const dir = tmp("secrets");
    const out = capture();
    expect(await runDoctor(config(dir, { secrets: "equal" }), out.io, { online: false })).toBe(1);
    expect(verdictOf(out.out(), "secrets")).toBe(said("FAIL", "secrets", "outline.apiKey and server.webhookSecret are the same value; use two different secrets"));
    expect(verdictOf(out.out(), "config file")).toMatch(/^WARN .*readable by other users; run: chmod 600 /);
    expect(out.out()).toContain("1 failed");
    expect(out.out()).not.toContain(FAKE_KEY.slice(2));
  });

  test("a config with no secrets in it is not warned about, however readable it is", async () => {
    const dir = tmp("mode");
    const loaded = config(dir);
    fs.chmodSync(path.join(dir, "config.yaml"), 0o666);
    const out = capture();
    expect(await runDoctor(loaded, out.io, { online: false })).toBe(0);
    expect(verdictOf(out.out(), "config file")).toMatch(/^PASS .*no secrets in the file/);
  });

  test("another service on the port fails the check; a copy of this app passes it", async () => {
    const dir = tmp("port");
    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("hello") });
    probes.push(async () => void other.stop(true));
    const port = other.port ?? 0;
    const out = capture();
    expect(await runDoctor(config(dir, { port }), out.io, { online: false })).toBe(1);
    expect(verdictOf(out.out(), "port")).toBe(`FAIL port          another service is listening on 127.0.0.1:${port}; stop it or change server.port`);
    expect(await runDoctor(config(dir, { port: 48127 }), capture().io, { online: false })).toBe(0);
  });

  test("a linked folder inside the sync root fails", async () => {
    const dir = tmp("links");
    const loaded = config(dir);
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(dir, "elsewhere"), { recursive: true });
    fs.symlinkSync(path.join(dir, "elsewhere"), path.join(dir, "docs", "escape"));
    const out = capture();
    expect(await runDoctor(loaded, out.io, { online: false })).toBe(1);
    expect(verdictOf(out.out(), "links")).toBe(said("FAIL", "links", "linked folders are refused: escape"));
  });

  test("a database from a newer app fails, and an older one only warns", async () => {
    const dir = tmp("schema");
    const loaded = config(dir);
    const file = loaded.config.storage.sqlitePath;
    new Store(file, { migrations: [...MIGRATIONS, { version: 3, name: "later", sql: "CREATE TABLE later (id INTEGER)" }] }).close();
    const newer = capture();
    expect(await runDoctor(loaded, newer.io, { online: false })).toBe(1);
    expect(verdictOf(newer.out(), "store")).toMatch(/^FAIL .*schema version 3 is newer than this app knows \(2\)/);
    // A database as the previous version of the app left it: no target bindings, version 1 only.
    fs.rmSync(file);
    new Store(file).close();
    const raw = new Database(file);
    raw.exec("DROP TABLE target_bindings; DELETE FROM schema_migrations WHERE version = 2;");
    raw.close();
    const older = capture();
    expect(await runDoctor(loaded, older.io, { online: false })).toBe(0);
    expect(verdictOf(older.out(), "store")).toMatch(/^WARN .*schema version 1 of 2; the next start upgrades it/);
    fs.rmSync(file);
    fs.writeFileSync(file, "not a database");
    const broken = capture();
    expect(await runDoctor(loaded, broken.io, { online: false })).toBe(1);
    expect(verdictOf(broken.out(), "store")).toMatch(/^FAIL /);
  });

  test("a folder that cannot be written to fails its check", async () => {
    if (process.getuid?.() === 0) return;
    const dir = tmp("readonly");
    const loaded = config(dir);
    fs.mkdirSync(path.join(dir, "data"), { recursive: true });
    fs.chmodSync(path.join(dir, "data"), 0o500);
    try {
      const out = capture();
      expect(await runDoctor(loaded, out.io, { online: false })).toBe(1);
      expect(verdictOf(out.out(), "data folder")).toMatch(/^FAIL .*cannot write to .* \(EACCES\)/);
    } finally {
      fs.chmodSync(path.join(dir, "data"), 0o700);
    }
  });
});

describe("doctor, online", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  const httpDate = (offsetMs = 0) => new Date(Date.now() + offsetMs).toUTCString();
  const healthy = (headers: Record<string, string> = {}) => (method: string) => (method === "collections.list" ? page([collectionRow()], headers) : method === "webhookSubscriptions.list" ? page([LOCAL_WEBHOOK]) : undefined);
  const LOCAL_WEBHOOK = subscription({ url: "http://127.0.0.1:48127/webhook", events: EVENT_LIST });
  const collectionRow = () => ({ id: "22222222-2222-3333-4444-555555555555", urlId: "21KLjWegl3", name: "Personal", deletedAt: null, archivedAt: null });
  const online = { online: true, clientOptions: { maxRetries: 0, sleep: async () => undefined } } satisfies DoctorOptions;

  test("Outline answers, the webhook is right and the clocks agree: all pass with one cheap call", async () => {
    const routes = outlineRoutes(
      (method) =>
        method === "collections.list"
          ? page([collectionRow()], { date: httpDate() })
          : method === "webhookSubscriptions.list"
            ? page([subscription({ events: EVENT_LIST, secret: FAKE_SECRET })])
            : undefined,
    );
    try {
      const dir = tmp("online-ok");
      const loaded = config(dir, { host: "192.168.100.29" });
      const out = capture();
      { const code = await runDoctor(loaded, out.io, online); if (code !== 0) throw new Error(out.out()); }
      expect(verdictOf(out.out(), "outline")).toBe(`PASS outline       ${API_ORIGIN} answers and accepts the API key`);
      expect(verdictOf(out.out(), "webhook")).toBe(said("PASS", "webhook", "http://192.168.100.29:48127/webhook is enabled with 17 events, and its secret matches"));
      expect(verdictOf(out.out(), "clock")).toMatch(/^PASS\s+clock\s+within \d+ s of Outline$/);
      expect(out.out()).toContain("10 passed, 1 warning, 0 failed");
      expect(out.out()).not.toContain("Add --online");
      expect(routes.calls.map((call: Recorded) => call.method)).toEqual(["collections.list", "webhookSubscriptions.list"]);
      expect(routes.calls[0]?.body).toEqual({ limit: 1, offset: 0 });
      expect(JSON.stringify(routes.calls)).not.toContain(FAKE_SECRET);
    } finally {
      routes.restore();
    }
  });

  test("a missing webhook fails and says what to run", async () => {
    const routes = outlineRoutes((method) => (method === "collections.list" ? page([collectionRow()], { date: httpDate() }) : method === "webhookSubscriptions.list" ? page([]) : undefined));
    try {
      const out = capture();
      { const code = await runDoctor(config(tmp("online-none")), out.io, online); if (code !== 1) throw new Error(out.out()); }
      expect(verdictOf(out.out(), "webhook")).toMatch(/^FAIL\s+webhook\s+none of the 0 webhooks points at http:\/\/127\.0\.0\.1:48127\/webhook; run "outline-sync webhook register"$/);
    } finally {
      routes.restore();
    }
  });

  test("a webhook that drifted fails with every difference named", async () => {
    const routes = outlineRoutes(
      (method) =>
        method === "collections.list"
          ? page([collectionRow()], { date: httpDate() })
          : method === "webhookSubscriptions.list"
            ? page([subscription({ url: "http://10.0.0.5:48127/webhook", events: ["documents.update"], enabled: false, secret: "ol_whs_something-else-entirely" })])
            : undefined,
    );
    try {
      const out = capture();
      { const code = await runDoctor(config(tmp("online-drift")), out.io, online); if (code !== 1) throw new Error(out.out()); }
      expect(verdictOf(out.out(), "webhook")).toBe(
        'FAIL webhook       "outlineSync" at http://10.0.0.5:48127/webhook differs in address, now http://10.0.0.5:48127/webhook, events (missing documents.create, documents.publish, documents.unpublish, documents.archive, documents.unarchive, documents.restore, documents.move, documents.title_change, documents.delete, documents.permanent_delete, collections.create, collections.update, collections.delete, collections.archive, collections.restore, collections.move), enabled state: Outline had switched it off, secret; run "outline-sync webhook register"',
      );
    } finally {
      routes.restore();
    }
  });

  test("a secret Outline does not show is said so, not guessed", async () => {
    const routes = outlineRoutes((method) => (method === "collections.list" ? page([collectionRow()], { date: httpDate() }) : method === "webhookSubscriptions.list" ? page([LOCAL_WEBHOOK]) : undefined));
    try {
      const out = capture();
      const loaded = config(tmp("online-hidden"));
      { const code = await runDoctor(loaded, out.io, online); if (code !== 0) throw new Error(out.out()); }
      expect(verdictOf(out.out(), "webhook")).toBe(said("PASS", "webhook", "http://127.0.0.1:48127/webhook is enabled with 17 events, its secret is not shown to this key, so it was not compared"));
    } finally {
      routes.restore();
    }
  });

  test("a clock more than a minute out is a warning, and one past the signature window fails", async () => {
    const ahead = outlineRoutes(healthy({ date: httpDate(120_000) }));
    try {
      const out = capture();
      { const code = await runDoctor(config(tmp("skew-warn")), out.io, online); if (code !== 0) throw new Error(out.out()); }
      expect(verdictOf(out.out(), "clock")).toMatch(/^WARN\s+clock\s+this machine is 1\d\d s behind Outline$/);
      expect(out.out()).toContain("9 passed, 2 warnings, 0 failed");
    } finally {
      ahead.restore();
    }
    const behind = outlineRoutes(healthy({ date: httpDate(-400_000) }));
    try {
      const out = capture();
      { const code = await runDoctor(config(tmp("skew-fail")), out.io, online); if (code !== 1) throw new Error(out.out()); }
      expect(verdictOf(out.out(), "clock")).toMatch(/^FAIL\s+clock\s+this machine is 4\d\d s ahead of Outline, more than the 300 s signature window: every webhook would be refused\. /);
    } finally {
      behind.restore();
    }
  });

  test("no Date header is a warning; the rest still passes", async () => {
    const routes = outlineRoutes(healthy());
    try {
      const out = capture();
      { const code = await runDoctor(config(tmp("no-date")), out.io, online); if (code !== 0) throw new Error(out.out()); }
      expect(verdictOf(out.out(), "clock")).toBe(said("WARN", "clock", "Outline sent no Date header, so the clocks could not be compared"));
    } finally {
      routes.restore();
    }
  });

  test("when Outline refuses the key, the two checks that need it say they were not done", async () => {
    const routes = outlineRoutes(() => Response.json({ ok: false, error: "upstream-leak-text-0123456789" }, { status: 403 }));
    try {
      const out = capture();
      { const code = await runDoctor(config(tmp("refused")), out.io, online); if (code !== 1) throw new Error(out.out()); }
      expect(verdictOf(out.out(), "outline")).toMatch(/^FAIL\s+outline\s+Outline refused collections\.list \(HTTP 403\)/);
      expect(verdictOf(out.out(), "webhook")).toBe(said("FAIL", "webhook", "not checked: the outline check above failed"));
      expect(verdictOf(out.out(), "clock")).toBe(said("FAIL", "clock", "not checked: the outline check above failed"));
      expect(out.out()).not.toContain("upstream-leak");
      expect(out.out()).not.toContain(FAKE_KEY.slice(2));
    } finally {
      routes.restore();
    }
  });
});
