import fs from "node:fs";
import path from "node:path";
import { SqliteDatabase as Database } from "../../src/store/driver";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { acquireLock, lockPathFor } from "../../src/app/lock";
import { RunError, runStart, runSync, type CommandOutput, type RunOptions } from "../../src/app/run";
import { loadConfig } from "../../src/config/loader";
import type { Config } from "../../src/config/schema";
import { AddressInUseError } from "../../src/server/server";
import { Store } from "../../src/store/store";
import { APP_VERSION } from "../../src/version";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, outlineSignature, useCleanSecrets, useTempDirs, waitFor, writeConfig } from "../helpers";
import { API_ORIGIN, collection, document, OutlineApi, type OutlineState } from "../fixtures/outline-api";
import { delivery } from "../fixtures/sync-rig";

const REAL_FETCH = globalThis.fetch;
const PERSONAL = collection(1, "Personal");
const agents = () => document(1, "Agents.md", PERSONAL.id, "agent body");
const guide = () => document(2, "Onboarding guide", PERSONAL.id, "welcome");
const state = (): OutlineState => ({ collections: [PERSONAL], documents: [agents(), guide()] });
const PERSONAL_TARGET = ["  targets:", "    - kind: collection", "      collection: Personal"];

interface App {
  readonly dir: string;
  readonly root: string;
  config: Config;
  readonly api: OutlineApi;
  readonly output: string[];
  readonly errors: string[];
  readonly io: CommandOutput;
  readonly lockFile: string;
  readonly statusFile: string;
  out(): string;
  files(): string[];
  file(relative: string): string;
  read(relative: string): string;
  status(): Record<string, unknown>;
  logText(): string;
  runs(): string[];
}

// A real config, a real data folder, a real lock and status file, and Outline answered from memory.
function app(given: OutlineState = state(), options: { sync?: string[]; outline?: string } = {}): App {
  const dir = tmp("app");
  const source = [
    "server:",
    "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
    "outline:",
    "  apiKey: ${OUTLINE_API_KEY}",
    `  baseUrl: ${options.outline ?? API_ORIGIN}`,
    "sync:",
    "  rootDir: ./docs",
    "  debounceMs: 20",
    ...(options.sync ?? PERSONAL_TARGET),
    "storage:",
    "  sqlitePath: ./data/state.sqlite",
    "log:",
    "  level: debug",
    "  dir: ./logs",
    "  maxSize: 1m",
    "  keepFiles: 2",
    "",
  ].join("\n");
  const loaded = loadConfig({ configPath: writeConfig(dir, source), env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir });
  const root = path.join(dir, "docs");
  const api = new OutlineApi(given);
  const spy = spyOn(globalThis, "fetch");
  spy.mockImplementation(Object.assign(api.fetch, { preconnect: REAL_FETCH.preconnect }) as typeof fetch);
  spies.push(spy);
  const output: string[] = [];
  const errors: string[] = [];
  const statusFile = path.join(dir, "data", "status.json");
  const walk = (folder: string, prefix = ""): string[] =>
    fs
      .readdirSync(folder, { withFileTypes: true })
      .flatMap((entry) => {
        const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        return entry.isDirectory() ? walk(path.join(folder, entry.name), relative) : [relative];
      })
      .sort();
  return {
    dir,
    root,
    config: { ...loaded.config, server: { ...loaded.config.server, port: 0 } },
    api,
    output,
    errors,
    io: { out: (text) => void output.push(text), err: (text) => void errors.push(text) },
    lockFile: lockPathFor(loaded.config.storage.sqlitePath),
    statusFile,
    out: () => output.join(""),
    files: () => (fs.existsSync(root) ? walk(root) : []),
    file: (relative) => path.join(root, ...relative.split("/")),
    read: (relative) => fs.readFileSync(path.join(root, ...relative.split("/")), "utf8"),
    status: () => (fs.existsSync(statusFile) ? (JSON.parse(fs.readFileSync(statusFile, "utf8")) as Record<string, unknown>) : {}),
    logText: () => fs.readFileSync(path.join(dir, "logs", "app.log"), "utf8"),
    runs: () => {
      const reader = new Database(loaded.config.storage.sqlitePath);
      try {
        return (reader.query('SELECT "trigger" FROM sync_runs ORDER BY id').all() as Array<{ trigger: string }>).map((row) => row.trigger);
      } finally {
        reader.close();
      }
    },
  };
}

const tmp = useTempDirs();
useCleanSecrets();
const spies: ReturnType<typeof spyOn>[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const caughtFrom = (work: Promise<unknown>) => work.catch((caught: unknown) => caught) as Promise<unknown>;
// Outline's retry waits are skipped, so a failing call costs no real time.
const FAST = { clientOptions: { sleep: async () => undefined } };
const noSecrets = (...texts: string[]) => {
  for (const text of texts) {
    expect(text).not.toContain(FAKE_KEY.slice(2));
    expect(text).not.toContain(FAKE_SECRET.slice(2));
    expect(text.toLowerCase()).not.toContain("authorization");
  }
};

describe("runSync", () => {
  test("syncs once, prints a summary, records the run and the status, and leaves no lock", async () => {
    const a = app();
    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    expect(a.files()).toEqual(["Personal/Agents.md", "Personal/Onboarding guide.md"]);
    expect(a.read("Personal/Agents.md")).toBe("# Agents.md\n\nagent body");
    expect(a.out()).toMatch(
      new RegExp(
        `^Synced 1 target to ${a.root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} in \\d+\\.\\d s: 2 written, 0 deleted, 0 skipped, 0 errors\n` +
          '  collection "Personal" \\(Personal/\\): 2 written, 0 deleted, 0 skipped, 0 unchanged\n$',
      ),
    );
    expect(a.errors).toEqual([]);
    expect(a.status()).toMatchObject({
      state: "stopped",
      pid: process.pid,
      startedAt: null,
      server: null,
      docs: 2,
      collections: 1,
      syncRoot: a.root,
      lastSyncAt: expect.any(String),
      lastSync: { trigger: "manual", at: expect.any(String), docsWritten: 2, docsDeleted: 0, errors: 0 },
    });
    expect(fs.existsSync(a.lockFile)).toBe(false);
    expect(fs.readdirSync(path.join(a.dir, "data")).sort()).toEqual(["state.sqlite", "status.json"]);
    noSecrets(a.out(), a.logText(), JSON.stringify(a.status()));
    expect(a.runs()).toEqual(["manual"]);
  });

  test("a second run writes nothing and says so; the webhook receiver is never started", async () => {
    const a = app();
    await runSync(a.config, a.io, FAST);
    a.output.length = 0;
    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    expect(a.out()).toContain(": 0 written, 0 deleted, 0 skipped, 0 errors\n");
    expect(a.out()).toContain(": 0 written, 0 deleted, 0 skipped, 2 unchanged\n");
    expect(a.runs()).toEqual(["manual", "manual"]);
    expect(a.api.calls).not.toContain("collections.documents");
    expect(a.status()).toMatchObject({ server: null, state: "stopped" });
  });

  test("a document that is not there yet is a warning in the summary, not a failure", async () => {
    const a = app(state(), { sync: [...PERSONAL_TARGET, "    - kind: document", "      collection: Personal", "      document: Later"] });
    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    expect(a.out()).toContain('  warning: sync.targets[1] (document "Later" in collection "Personal"): not in Outline yet; it is synced once it appears');
    expect(a.out()).toContain("2 written");
    expect(a.errors).toEqual([]);
  });

  test("a collection Outline does not have stops the command before anything is written", async () => {
    const a = app(state(), { sync: [...PERSONAL_TARGET, "    - kind: collection", "      collection: Nope"] });
    const caught = await caughtFrom(runSync(a.config, a.io, FAST));
    expect(caught).toBeInstanceOf(RunError);
    expect((caught as RunError).message).toBe('Outline does not match the config:\n  sync.targets[1] (collection "Nope"): Outline has no collection called "Nope", and none with that urlId or id');
    expect(a.out()).toBe("");
    expect(a.files()).toEqual([]);
    expect(fs.existsSync(a.lockFile)).toBe(false);
    expect(a.logText()).toContain("the command could not finish");
  });

  test("errors during the sync are printed per target and make the exit code 1", async () => {
    const a = app(state());
    a.api.failures = { "documents.list": 503 };
    expect(await runSync(a.config, a.io, FAST)).toBe(1);
    expect(a.out()).toMatch(/Synced with errors 1 target to .*: 0 written, 0 deleted, 0 skipped, 1 errors\n/);
    expect(a.out()).toContain('  error: collection "Personal": cannot list the documents of "Personal": Outline failed while handling documents.list (HTTP 503)');
    expect(a.files()).toEqual([]);
    expect(a.runs()).toEqual(["manual"]);
    expect(a.status()).toMatchObject({ state: "stopped", lastSync: { errors: 1 } });
  });

  test("another copy holding the lock is refused by its process number, before anything is opened", async () => {
    const a = app();
    const lock = acquireLock(a.lockFile);
    try {
      const caught = await caughtFrom(runSync(a.config, a.io, FAST));
      expect(caught).toBeInstanceOf(RunError);
      expect((caught as RunError).message).toBe(
        `another copy of this app is already running (process ${process.pid}); stop it first, or remove ${a.lockFile} if that process is not outlineSync`,
      );
      expect(a.out()).toBe("");
      expect(fs.existsSync(a.config.storage.sqlitePath)).toBe(false);
    } finally {
      lock.release();
    }
    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    expect(a.files()).toHaveLength(2);
  });

  test("deletions and conflicts are summarised the way they happened", async () => {
    const a = app(state(), { sync: [...PERSONAL_TARGET, "  conflict:", "    mode: skip", "  deletion:", "    propagate: true"] });
    await runSync(a.config, a.io, FAST);
    fs.writeFileSync(a.file("Personal/Agents.md"), "edited by hand\n");
    a.api.documents = [a.api.documents[0]!, { ...guide(), deletedAt: "2026-12-24T10:00:00.000Z", revision: 2 }];
    a.output.length = 0;

    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    expect(a.out()).toContain("0 written, 1 deleted, 1 skipped, 0 errors");
    expect(a.out()).toContain('  collection "Personal" (Personal/): 0 written, 1 deleted, 1 skipped, 0 unchanged');
    expect(a.read("Personal/Agents.md")).toBe("edited by hand\n");
    expect(a.status()).toMatchObject({ docs: 1, lastSync: { docsWritten: 0, docsDeleted: 1, errors: 0 } });
  });

  test("a document the listing no longer has, but that Outline still has, is said in the summary and is no error", async () => {
    const a = app();
    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    a.api.omitted = [guide().id];
    a.output.length = 0;

    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    expect(a.out()).toContain(': 0 written, 0 deleted, 0 skipped, 0 errors\n');
    expect(a.out()).toContain('  collection "Personal" (Personal/): 0 written, 0 deleted, 0 skipped, 1 unconfirmed, 1 unchanged');
    expect(a.out()).toContain('  warning: collection "Personal": "Onboarding guide": missing from the listing although Outline still has it');
    expect(a.errors).toEqual([]);
    expect(a.files()).toEqual(["Personal/Agents.md", "Personal/Onboarding guide.md"]);
  });

  test("a document gone from Outline right after it was written is kept for a later pass, and the summary says why", async () => {
    const a = app();
    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    a.api.documents = [agents()];
    a.output.length = 0;

    expect(await runSync(a.config, a.io, FAST)).toBe(0);
    expect(a.out()).toContain("1 unconfirmed");
    expect(a.out()).toContain('  warning: collection "Personal": "Onboarding guide": no longer in Outline, but written less than a minute ago');
    expect(a.read("Personal/Onboarding guide.md")).toBe("# Onboarding guide\n\nwelcome");
  });
});

describe("runStart", () => {
  const running: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of running.splice(0)) await stop();
  });

  function start(a: App, extra: Partial<RunOptions> = {}) {
    const controller = new AbortController();
    const run = runStart(a.config, a.io, { stop: controller.signal, shutdownGraceMs: 1000, ...FAST, ...extra });
    running.push(async () => {
      controller.abort();
      await run.catch(() => undefined);
    });
    return { run, stop: () => controller.abort() };
  }

  // Waits for the receiver and the start-up sync, and gives the port the receiver took.
  async function runningApp(a: App): Promise<number> {
    await waitFor(() => a.status().state === "running", "the app to come up");
    await waitFor(() => fs.existsSync(a.file("Personal/Agents.md")), "the start-up sync");
    return Number(String(a.status().server).split(":")[1]);
  }

  test("receives webhooks, keeps the status file current, and stops cleanly", async () => {
    const a = app(state(), { sync: [...PERSONAL_TARGET, "  reconcileIntervalSeconds: 1"] });
    const signalsBefore = process.listenerCount("SIGTERM") + process.listenerCount("SIGINT");
    const { run, stop } = start(a);
    const port = await runningApp(a);

    const status = a.status();
    expect(status).toMatchObject({
      state: "running",
      version: APP_VERSION,
      pid: process.pid,
      docs: 2,
      collections: 1,
      syncRoot: a.root,
      server: `127.0.0.1:${port}`,
      startedAt: expect.any(String),
      lastSync: { trigger: "startup", docsWritten: 2, errors: 0 },
    });
    expect(Object.keys(status).sort()).toEqual(
      ["app", "collections", "configFile", "configLoadedAt", "configSha", "docs", "heartbeatAt", "lastSync", "lastSyncAt", "logFile", "pid", "restartPending", "server", "startedAt", "state", "syncRoot", "version"].sort(),
    );
    expect(status.logFile).toBe(path.join(a.dir, "logs", "app.log"));
    // Read again: the matcher above leaves the compared object changed.
    const live = a.status();
    expect(Date.parse(String(live.heartbeatAt))).toBeGreaterThanOrEqual(Date.parse(String(live.startedAt)));
    expect(fs.readFileSync(a.lockFile, "utf8")).toBe(`${process.pid}\n`);
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);

    const body = JSON.stringify(delivery("documents.update", { ...agents(), text: "from the webhook", revision: 2 }));
    const accepted = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", "outline-signature": outlineSignature(body, FAKE_SECRET) },
    });
    expect(accepted.status).toBe(200);
    await waitFor(() => a.read("Personal/Agents.md") === "# Agents.md\n\nfrom the webhook", "the delivered change to be written", 5000);
    await waitFor(() => a.runs().length >= 2, "an interval pass", 5000);
    await waitFor(() => (a.status().lastSync as { trigger: string }).trigger === "interval", "the status after the interval pass", 5000);

    stop();
    expect(await run).toBe(0);
    running.pop();
    expect(a.status()).toMatchObject({ state: "stopped", docs: 2 });
    // The last heartbeat is as recent as the stop itself.
    expect(Date.parse(String(a.status().heartbeatAt))).toBeGreaterThanOrEqual(Date.parse(String(a.status().lastSyncAt)));
    expect(fs.existsSync(a.lockFile)).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    expect(process.listenerCount("SIGTERM") + process.listenerCount("SIGINT")).toBe(signalsBefore);

    const out = a.out();
    expect(out).toContain(`outline-sync ${APP_VERSION} starting (process ${process.pid})\n`);
    expect(out).toContain(`  webhooks  http://127.0.0.1:${port}/webhook\n`);
    expect(out).toContain("  outline   https://outline.example.com\n");
    expect(out).toContain('  target    collection "Personal" writes to Personal/\n');
    expect(out).toContain(`  files     ${a.root}\n`);
    expect(out).toContain(`  database  ${a.config.storage.sqlitePath}\n`);
    expect(out).toContain(`  status    ${a.statusFile}\n`);
    expect(out).toContain(`  logs      ${path.join(a.dir, "logs", "app.log")} (debug)\n`);
    expect(a.errors).toEqual([]);

    const log = a.logText();
    for (const message of ["webhook receiver listening", "started", "webhook accepted", "sync finished", "stopping", "stopped"]) {
      expect(log).toContain(`"msg":"${message}"`);
    }
    expect(log).toContain('"outline":"https://outline.example.com"');
    expect(log).toContain('"reconcileIntervalSeconds":1');
    expect(log).not.toContain("from the webhook");
    noSecrets(out, log, JSON.stringify(a.status()), fs.readFileSync(a.statusFile, "utf8"));

    const store = new Store(a.config.storage.sqlitePath);
    expect(store.latestSyncRun()?.trigger).toBe("interval");
    expect(store.docCounts().active).toBe(2);
    store.close();
  });

  test("SIGTERM stops it the same way", async () => {
    const a = app();
    const { run } = start(a);
    await runningApp(a);
    process.emit("SIGTERM");
    expect(await run).toBe(0);
    running.pop();
    expect(a.status()).toMatchObject({ state: "stopped" });
    expect(fs.existsSync(a.lockFile)).toBe(false);
  });

  test("a second and a third signal while it is stopping do not cut the stop short", async () => {
    const a = app(state(), {
      sync: ["  targets:", "    - kind: document", "      collection: Personal", "      document: Agents.md", "  reconcileIntervalSeconds: 1"],
    });
    const signalsBefore = process.listenerCount("SIGTERM") + process.listenerCount("SIGINT");
    let release: () => void = () => undefined;
    let entered: () => void = () => undefined;
    const inFlight = new Promise<void>((resolve) => (entered = resolve));
    a.api.hold = {
      "documents.info": () =>
        new Promise<void>((resolve) => {
          release = resolve;
          entered();
        }),
    };
    const { run, stop } = start(a);
    await waitFor(() => a.status().state === "running", "the app to come up");
    await inFlight;

    stop();
    process.emit("SIGTERM");
    process.emit("SIGINT");
    // The handlers stay until the stop has finished, so the extra signals found them and were ignored.
    expect(process.listenerCount("SIGTERM")).toBe(1);
    expect(process.listenerCount("SIGINT")).toBe(1);
    release();
    a.api.hold = {};
    expect(await run).toBe(0);
    running.pop();
    expect(a.status()).toMatchObject({ state: "stopped" });
    expect(fs.existsSync(a.lockFile)).toBe(false);
    expect(process.listenerCount("SIGTERM") + process.listenerCount("SIGINT")).toBe(signalsBefore);
    expect(a.logText()).toContain('"msg":"stopped"');
  });

  test("a masked snapshot of the config for the menu bar helper is written at a start on macOS, and only there", async () => {
    const refs = new Map([
      ["outline.apiKey", "OUTLINE_API_KEY"],
      ["server.webhookSecret", "OUTLINE_WEBHOOK_SECRET"],
    ]);
    const mac = app();
    const onMac = start(mac, { platform: "darwin", envRefs: refs });
    await runningApp(mac);
    onMac.stop();
    expect(await onMac.run).toBe(0);
    running.pop();

    const snapshot = path.join(mac.dir, "data", "config.safe.json");
    const text = fs.readFileSync(snapshot, "utf8");
    const masked = JSON.parse(text) as Record<string, unknown>;
    expect(masked.outline).toEqual({ baseUrl: API_ORIGIN, apiKey: "${OUTLINE_API_KEY}" });
    expect(masked.server).toMatchObject({ host: "127.0.0.1", webhookSecret: "${OUTLINE_WEBHOOK_SECRET}" });
    expect(fs.statSync(snapshot).mode & 0o777).toBe(0o600);
    noSecrets(text);

    // Without knowing the variables, the snapshot still masks; and on another system nothing is written.
    const elsewhere = app();
    const offMac = start(elsewhere, { platform: "linux" });
    await runningApp(elsewhere);
    offMac.stop();
    expect(await offMac.run).toBe(0);
    running.pop();
    expect(fs.existsSync(path.join(elsewhere.dir, "data", "config.safe.json"))).toBe(false);

    const unnamed = app();
    const runningUnnamed = start(unnamed, { platform: "darwin" });
    await runningApp(unnamed);
    runningUnnamed.stop();
    expect(await runningUnnamed.run).toBe(0);
    running.pop();
    const unnamedText = fs.readFileSync(path.join(unnamed.dir, "data", "config.safe.json"), "utf8");
    expect(JSON.parse(unnamedText)).toMatchObject({ outline: { apiKey: `<set:ol... len=${FAKE_KEY.length}>` }, server: { webhookSecret: `<set:ol... len=${FAKE_SECRET.length}>` } });
    noSecrets(unnamedText);
  });

  test("a port that another copy holds is reported with the receiver's message, and the status is not left at starting", async () => {
    const first = app();
    const firstRun = start(first);
    const port = await runningApp(first);

    const second = app();
    second.config = { ...second.config, server: { ...second.config.server, port } };
    const caught = await caughtFrom(runStart(second.config, second.io, { shutdownGraceMs: 1000 }));
    expect(caught).toBeInstanceOf(RunError);
    expect((caught as RunError).cause).toBeInstanceOf(AddressInUseError);
    expect((caught as RunError).message).toBe(`something is already answering on 127.0.0.1:${port}: another copy of this app or another service. Stop it, or change server.port.`);
    expect(second.status()).toMatchObject({ state: "stopped", pid: process.pid });
    expect(fs.existsSync(second.lockFile)).toBe(false);
    expect(second.out()).not.toContain("starting");
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);

    firstRun.stop();
    expect(await firstRun.run).toBe(0);
    running.pop();
  });

  test("the same data folder as a running copy is refused before the port is even asked", async () => {
    const a = app();
    const runningCopy = start(a);
    await runningApp(a);

    const again = await caughtFrom(runStart(a.config, a.io));
    expect(again).toBeInstanceOf(RunError);
    const refusal = `another copy of this app is already running (process ${process.pid}); stop it first, or remove ${a.lockFile} if that process is not outlineSync`;
    expect((again as RunError).message).toBe(refusal);
    expect(await caughtFrom(runSync(a.config, a.io, FAST))).toMatchObject({ message: refusal });

    runningCopy.stop();
    expect(await runningCopy.run).toBe(0);
    running.pop();
  });

  test("a target Outline does not have stops the start before anything listens", async () => {
    const a = app(state(), { sync: ["  targets:", "    - kind: collection", "      collection: Nope"] });
    const signalsBefore = process.listenerCount("SIGTERM") + process.listenerCount("SIGINT");
    const caught = await caughtFrom(runStart(a.config, a.io, { shutdownGraceMs: 1000, ...FAST }));
    expect(caught).toBeInstanceOf(RunError);
    expect((caught as RunError).message).toContain('sync.targets[0] (collection "Nope"): Outline has no collection called "Nope"');
    expect(a.out()).toBe("");
    expect(a.files()).toEqual([]);
    expect(a.status()).toMatchObject({ state: "stopped" });
    expect(fs.existsSync(a.lockFile)).toBe(false);
    expect(process.listenerCount("SIGTERM") + process.listenerCount("SIGINT")).toBe(signalsBefore);
  });

  test("a user name and password inside the Outline address never reach the screen, the log or the status file", async () => {
    const a = app(state(), { outline: "https://admin:hunter2-password@outline.example.com" });
    const { run, stop } = start(a);
    await runningApp(a);
    stop();
    expect(await run).toBe(0);
    running.pop();
    const shown = [a.out(), a.logText(), fs.readFileSync(a.statusFile, "utf8")].join("\n");
    expect(shown).not.toContain("hunter2-password");
    expect(shown).not.toContain("admin");
    expect(a.out()).toContain("  outline   https://outline.example.com\n");
  });
});
