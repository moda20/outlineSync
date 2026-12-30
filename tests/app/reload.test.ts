import fs from "node:fs";
import path from "node:path";
import { SqliteDatabase as Database } from "../../src/store/driver";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { runReload } from "../../src/app/reload";
import { runStart, type CommandOutput, type RunOptions } from "../../src/app/run";
import { runStatus } from "../../src/app/show-status";
import { lockPathFor } from "../../src/app/lock";
import { StatusFile } from "../../src/app/status";
import { loadConfig, type LoadOptions, type LoadedConfig } from "../../src/config/loader";
import type { Config } from "../../src/config/schema";
import { sha256 } from "../../src/sync/files";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, outlineSignature, useCleanSecrets, useTempDirs, waitFor, writeConfig } from "../helpers";
import { API_ORIGIN, collection, document, OutlineApi, type OutlineState } from "../fixtures/outline-api";
import { delivery } from "../fixtures/sync-rig";

const REAL_FETCH = globalThis.fetch;
const PERSONAL = collection(1, "Personal");
const TEAM = collection(2, "Team");
const agents = () => document(1, "Agents.md", PERSONAL.id, "agent body");
const guide = () => document(2, "Onboarding guide", PERSONAL.id, "welcome");
const plan = () => document(3, "Plan.md", TEAM.id, "the plan");
const state = (): OutlineState => ({ collections: [PERSONAL, TEAM], documents: [agents(), guide(), plan()] });

const PERSONAL_TARGET = ["  targets:", "    - kind: collection", "      collection: Personal"];
const PERSONAL_SYNC = ["  debounceMs: 20", ...PERSONAL_TARGET];
const BOTH_SYNC = [...PERSONAL_SYNC, "    - kind: collection", "      collection: Team"];

type Sections = { readonly server?: readonly string[]; readonly sync: readonly string[] };

const source = (sections: Sections): string =>
  [
    "server:",
    "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
    ...(sections.server ?? []),
    "outline:",
    "  apiKey: ${OUTLINE_API_KEY}",
    `  baseUrl: ${API_ORIGIN}`,
    "sync:",
    "  rootDir: ./docs",
    ...sections.sync,
    "storage:",
    "  sqlitePath: ./data/state.sqlite",
    "log:",
    "  level: debug",
    "  dir: ./logs",
    "  maxSize: 1m",
    "  keepFiles: 2",
    "",
  ].join("\n");

interface App {
  readonly dir: string;
  readonly root: string;
  readonly configPath: string;
  readonly safeFile: string;
  readonly config: Config;
  readonly api: OutlineApi;
  readonly output: string[];
  readonly errors: string[];
  readonly io: CommandOutput;
  readonly lockFile: string;
  readonly statusFile: string;
  readonly load: (options: LoadOptions) => LoadedConfig;
  out(): string;
  files(): string[];
  file(relative: string): string;
  read(relative: string): string;
  status(): Record<string, unknown>;
  logText(): string;
  runs(): string[];
  events(): string[];
  write(sections: Sections): void;
  remockFetch(impl: typeof fetch): void;
}

// A real config in a real data folder, a real lock, status and safe-config file, and Outline
// answered from memory. The daemon runs in this process, so its signals are ours to send.
function app(given: OutlineState = state()): App {
  const dir = tmp("app");
  // A free port written into the file, so the config the daemon runs and the file never disagree
  // about it for a reason no test asked for.
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
  const port = probe.port;
  probe.stop(true);
  const configPath = writeConfig(dir, source({ server: [`  port: ${port}`], sync: PERSONAL_SYNC }));
  const loaded = loadConfig({ configPath, env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir });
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
    configPath,
    safeFile: path.join(dir, "data", "config.safe.json"),
    config: loaded.config,
    api,
    output,
    errors,
    io: { out: (text) => void output.push(text), err: (text) => void errors.push(text) },
    lockFile: lockPathFor(loaded.config.storage.sqlitePath),
    statusFile,
    load: (options) => loadConfig({ ...options, env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir }),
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
    events: () => {
      const reader = new Database(loaded.config.storage.sqlitePath);
      try {
        return (reader.query("SELECT event FROM webhook_events WHERE event IS NOT NULL ORDER BY rowid").all() as Array<{ event: string }>).map((row) => row.event);
      } finally {
        reader.close();
      }
    },
    write: (sections) => fs.writeFileSync(configPath, source({ server: [`  port: ${port}`], ...sections })),
    // A test that needs to see (or hold) a fetch the daemon makes, such as the receiver's port
    // probe, replaces the whole implementation; the spy's restore still puts the real fetch back.
    remockFetch: (impl) => spy.mockImplementation(impl),
  };
}

const tmp = useTempDirs();
useCleanSecrets();
const spies: ReturnType<typeof spyOn>[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const noSecrets = (...texts: string[]) => {
  for (const text of texts) {
    expect(text).not.toContain(FAKE_KEY.slice(2));
    expect(text).not.toContain(FAKE_SECRET.slice(2));
    expect(text.toLowerCase()).not.toContain("authorization");
  }
};

const fileSha = (a: App): string => sha256(fs.readFileSync(a.configPath));

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) }, out: () => out.join(""), err: () => err.join("") };
}

describe("the daemon's signals", () => {
  const running: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of running.splice(0)) await stop();
  });

  function start(a: App, extra: Partial<RunOptions> = {}) {
    const controller = new AbortController();
    const run = runStart(a.config, a.io, {
      stop: controller.signal,
      shutdownGraceMs: 1000,
      clientOptions: { sleep: async () => undefined },
      configPath: a.configPath,
      loadConfig: a.load,
      ...extra,
    });
    running.push(async () => {
      controller.abort();
      await run.catch(() => undefined);
    });
    return { run, stop: () => controller.abort() };
  }

  async function runningApp(a: App): Promise<void> {
    await waitFor(() => a.status().state === "running", "the app to come up");
    await waitFor(() => fs.existsSync(a.file("Personal/Agents.md")), "the start-up sync");
  }

  test("SIGHUP applies an edited config: the fingerprint moves, the engine swaps, the helper's snapshot follows", async () => {
    const a = app();
    const signalsBefore = process.listenerCount("SIGHUP") + process.listenerCount("SIGUSR1");
    const { run, stop } = start(a, { platform: "darwin" });
    await runningApp(a);

    const before = a.status();
    const loadedAtBefore = Date.parse(String(before.configLoadedAt));
    expect(before).toMatchObject({ configFile: a.configPath, configSha: fileSha(a), configLoadedAt: expect.any(String) });

    a.write({ sync: BOTH_SYNC });
    process.kill(process.pid, "SIGHUP");

    await waitFor(() => a.status().configSha === fileSha(a), "the reload to be recorded");
    await waitFor(() => fs.existsSync(a.file("Team/Plan.md")), "the new target to be synced");
    expect(a.read("Team/Plan.md")).toBe("# Plan.md\n\nthe plan");

    const after = a.status();
    expect(after.configFile).toBe(a.configPath);
    expect(Date.parse(String(after.configLoadedAt))).toBeGreaterThan(loadedAtBefore);
    expect(after.collections).toBe(2);
    expect(a.runs()).toContain("reload");
    const safe = fs.readFileSync(a.safeFile, "utf8");
    expect((JSON.parse(safe) as { sync: { targets: unknown[] } }).sync.targets).toHaveLength(2);
    expect(a.logText()).toContain('"msg":"config reloaded"');
    expect(a.logText()).toContain('"applied":["sync.targets"]');
    noSecrets(safe, JSON.stringify(after), a.logText());

    stop();
    expect(await run).toBe(0);
    running.pop();
    expect(a.status()).toMatchObject({ state: "stopped" });
    expect(fs.existsSync(a.lockFile)).toBe(false);
    expect(process.listenerCount("SIGHUP") + process.listenerCount("SIGUSR1")).toBe(signalsBefore);
  });

  test("SIGHUP with a config that no longer parses changes nothing and the daemon carries on", async () => {
    const a = app();
    const { run, stop } = start(a);
    await runningApp(a);
    const before = a.status();

    fs.writeFileSync(a.configPath, "sync:\n  targets: []\n");
    process.kill(process.pid, "SIGHUP");
    await waitFor(() => a.logText().includes("config reload failed"), "the failed reload to be logged");

    const after = a.status();
    expect(after.configFile).toBe(before.configFile);
    expect(after.configSha).toBe(before.configSha);
    expect(after.configLoadedAt).toBe(before.configLoadedAt);
    expect(after.state).toBe("running");
    expect(a.files()).toEqual(["Personal/Agents.md", "Personal/Onboarding guide.md"]);

    process.kill(process.pid, "SIGUSR1");
    await waitFor(() => (a.status().lastSync as { trigger: string }).trigger === "manual", "the engine to still sync");
    stop();
    expect(await run).toBe(0);
    running.pop();
    expect(a.status()).toMatchObject({ state: "stopped", lastSync: { trigger: "manual" } });
  });

  test("a reload that touches fields needing a restart moves the loaded time but not the sha", async () => {
    const a = app();
    const { run, stop } = start(a);
    await runningApp(a);
    const before = a.status();
    const oldSha = fileSha(a);

    a.write({ server: ["  port: 39721"], sync: ["  debounceMs: 40", ...PERSONAL_TARGET] });
    process.kill(process.pid, "SIGHUP");

    await waitFor(() => a.status().configLoadedAt !== before.configLoadedAt, "the reload to be accepted");
    await waitFor(() => a.runs().includes("reload"), "the engine to be swapped");

    const after = a.status();
    expect(after.configSha).toBe(oldSha);
    expect(after.configFile).toBe(a.configPath);
    expect(after.collections).toBe(1);
    const log = a.logText();
    expect(log).toContain("these fields need a restart and were not applied");
    expect(log).toContain('"fields":["server"]');
    expect(log).toContain('"applied":["sync.debounceMs"]');

    stop();
    expect(await run).toBe(0);
    running.pop();
  });

  test("SIGUSR1 runs a manual pass", async () => {
    const a = app();
    const { run, stop } = start(a);
    await runningApp(a);
    expect(a.runs()).toEqual(["startup"]);

    process.kill(process.pid, "SIGUSR1");
    await waitFor(() => (a.status().lastSync as { trigger: string }).trigger === "manual", "the manual pass");
    expect(a.runs()).toEqual(["startup", "manual"]);

    stop();
    expect(await run).toBe(0);
    running.pop();
  });

  test("a SIGHUP during startup is honoured once the app is up", async () => {
    const a = app();
    a.write({ sync: BOTH_SYNC });
    const signalsBefore = process.listenerCount("SIGHUP") + process.listenerCount("SIGUSR1");
    const { run, stop } = start(a, { platform: "darwin" });
    process.kill(process.pid, "SIGHUP");

    await waitFor(() => a.status().state === "running", "the app to come up");
    await waitFor(() => a.runs().includes("reload"), "the pending reload to run");
    await waitFor(() => fs.existsSync(a.file("Team/Plan.md")), "the new target to be synced");
    expect(a.status().configSha).toBe(fileSha(a));

    stop();
    expect(await run).toBe(0);
    running.pop();
    expect(process.listenerCount("SIGHUP") + process.listenerCount("SIGUSR1")).toBe(signalsBefore);
  });

  test("a reload that reverts a field to its start-time value still swaps the engine and moves the fingerprint", async () => {
    const a = app();
    const { run, stop } = start(a);
    await runningApp(a);
    expect(a.runs()).toEqual(["startup"]);

    a.write({ sync: ["  debounceMs: 40", ...PERSONAL_TARGET] });
    process.kill(process.pid, "SIGHUP");
    await waitFor(() => a.status().configSha === fileSha(a), "the first reload to be recorded");
    await waitFor(() => a.runs().filter((trigger) => trigger === "reload").length === 1, "the engine to be swapped");
    const first = a.status();

    a.write({ sync: PERSONAL_SYNC });
    process.kill(process.pid, "SIGHUP");
    await waitFor(() => a.runs().filter((trigger) => trigger === "reload").length === 2, "the engine to be swapped back");
    const second = a.status();
    expect(second.configSha).toBe(fileSha(a));
    expect(Date.parse(String(second.configLoadedAt))).toBeGreaterThan(Date.parse(String(first.configLoadedAt)));
    expect(a.logText().match(/"msg":"config reloaded"/gu)).toHaveLength(2);
    expect(a.logText().match(/"applied":\["sync\.debounceMs"\]/gu)).toHaveLength(2);

    stop();
    expect(await run).toBe(0);
    running.pop();
    expect(a.status()).toMatchObject({ state: "stopped", configSha: fileSha(a) });
  });

  test("a SIGHUP that arrives while a reload runs is queued, and the change it asked for is applied by the next one", async () => {
    const a = app();
    const { run, stop } = start(a);
    await runningApp(a);
    expect(a.runs()).toEqual(["startup"]);

    // The first reload is held where it resolves its new targets, so the second signal lands
    // while it runs.
    let release: () => void = () => undefined;
    let reachedListing = 0;
    const gate = new Promise<void>((resolve) => (release = resolve));
    a.api.hold = { "collections.list": () => (reachedListing += 1, gate) };
    a.write({ sync: BOTH_SYNC });
    process.kill(process.pid, "SIGHUP");
    await waitFor(() => reachedListing === 1, "the reload to reach the target listing");

    a.write({ sync: ["  debounceMs: 40", ...PERSONAL_TARGET, "    - kind: collection", "      collection: Team"] });
    process.kill(process.pid, "SIGHUP");
    // A sync signal in the same window is refused outright: it would land on the old engine.
    process.kill(process.pid, "SIGUSR1");
    // The gate is still closed, so the second signal provably arrives while the first reload
    // runs — dropped by the old code, queued by the new one.
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    release();
    a.api.hold = {};

    // Without the queueing, the second signal would be dropped: the debounce change would never
    // be applied and the sha would stay at the first reload's file.
    await waitFor(() => a.status().configSha === fileSha(a), "both reloads to be recorded");
    expect(a.logText().match(/"msg":"config reloaded"/gu)).toHaveLength(2);
    expect(a.logText().match(/"applied":\["sync\.debounceMs"\]/gu)).toHaveLength(1);
    expect(a.runs()).toEqual(["startup", "reload", "reload"]);

    stop();
    expect(await run).toBe(0);
    running.pop();
    expect(a.status()).toMatchObject({ state: "stopped", configSha: fileSha(a) });
  });

  test("a sync signal and a webhook that arrive while a reload drains the old engine reach no engine", async () => {
    const a = app();
    const { run, stop } = start(a);
    await runningApp(a);
    await waitFor(() => (a.status().lastSync as { trigger: string } | null)?.trigger === "startup", "the start-up pass to finish");

    // A manual pass is held open on the listing, so the reload's drain of the old engine has
    // in-flight work to wait for: exactly the window in which the old engine must not be handed
    // more work.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    a.api.hold = { "documents.list": () => gate };
    process.kill(process.pid, "SIGUSR1");
    await waitFor(() => a.runs().includes("manual"), "the manual pass to start");
    a.write({ sync: BOTH_SYNC });
    process.kill(process.pid, "SIGHUP");
    await waitFor(() => a.api.calls.filter((call) => call === "collections.list").length === 2, "the reload to resolve its new target");
    await new Promise<void>((resolve) => setTimeout(resolve, 25));

    // Both land while the reload runs and the old engine is draining: neither may reach it, or
    // its work would run beside the new engine's own pass.
    process.kill(process.pid, "SIGUSR1");
    const port = Number(String(a.status().server).split(":")[1]);
    const body = JSON.stringify(delivery("documents.delete", null, agents().id));
    const accepted = await fetch(`http://127.0.0.1:${port}/webhook`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json", "outline-signature": outlineSignature(body, FAKE_SECRET) },
    });
    expect(accepted.status).toBe(200);
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(a.read("Personal/Agents.md")).toBe("# Agents.md\n\nagent body");
    expect(a.events()).toEqual([]);

    release();
    a.api.hold = {};
    await waitFor(() => a.status().configSha === fileSha(a), "the reload to be recorded");
    // One manual pass only: the second signal was refused while the reload ran, and it works
    // again afterwards.
    expect(a.runs()).toEqual(["startup", "manual", "reload"]);
    process.kill(process.pid, "SIGUSR1");
    await waitFor(() => a.runs().filter((trigger) => trigger === "manual").length === 2, "the manual pass after the reload");

    stop();
    expect(await run).toBe(0);
    running.pop();
    expect(a.status()).toMatchObject({ state: "stopped" });
  });

  test("a hybrid reload leaves the helper's snapshot at what runs: the old restart-only fields beside the fresh sync", async () => {
    const a = app();
    const { run, stop } = start(a, { platform: "darwin" });
    await runningApp(a);
    const oldPort = a.config.server.port;

    a.write({ server: ["  port: 39721"], sync: ["  debounceMs: 40", ...PERSONAL_TARGET] });
    process.kill(process.pid, "SIGHUP");
    await waitFor(() => a.status().restartPending === true, "the hybrid reload to be recorded");

    const safe = JSON.parse(fs.readFileSync(a.safeFile, "utf8")) as { server: { port: number }; sync: { debounceMs: number } };
    expect(safe.server.port).toBe(oldPort);
    expect(safe.sync.debounceMs).toBe(40);

    stop();
    expect(await run).toBe(0);
    running.pop();
  });

  test("a SIGHUP while the app is still coming up waits for the first engine instead of racing it", async () => {
    const a = app();
    a.write({ sync: BOTH_SYNC });
    const port = a.config.server.port;
    // The receiver's port probe is held open, so the daemon sits between building its first
    // engine and starting it: exactly where a reload must not run yet.
    let probeArrived: () => void = () => undefined;
    let releaseProbe: () => void = () => undefined;
    const arrived = new Promise<void>((resolve) => (probeArrived = resolve));
    const gate = new Promise<void>((resolve) => (releaseProbe = resolve));
    a.remockFetch(
      Object.assign(
        (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
          const url = new URL(input instanceof Request ? input.url : String(input));
          if (url.origin === `http://127.0.0.1:${port}` && url.pathname === "/health") {
            probeArrived();
            return gate.then(() => Promise.reject(new TypeError("fetch failed")));
          }
          return a.api.fetch(input, init);
        },
        { preconnect: REAL_FETCH.preconnect },
      ) as typeof fetch,
    );
    const signalsBefore = process.listenerCount("SIGHUP") + process.listenerCount("SIGUSR1");
    const { run, stop } = start(a);
    await arrived;
    process.kill(process.pid, "SIGHUP");
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
    releaseProbe();

    await waitFor(() => a.status().state === "running", "the app to come up");
    await waitFor(() => a.status().configSha === fileSha(a), "the reload to be applied");
    await waitFor(() => fs.existsSync(a.file("Team/Plan.md")), "the new target to be synced");
    // One engine only: the start-up pass ran on the first engine, and the reload replaced it
    // afterwards, never the other way round.
    expect(a.runs()).toEqual(["startup", "reload"]);

    stop();
    expect(await run).toBe(0);
    running.pop();
    expect(process.listenerCount("SIGHUP") + process.listenerCount("SIGUSR1")).toBe(signalsBefore);
  });
});

describe("the reload command", () => {
  const running: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const stop of running.splice(0)) await stop();
  });

  function start(a: App) {
    const controller = new AbortController();
    const run = runStart(a.config, a.io, { stop: controller.signal, shutdownGraceMs: 1000, clientOptions: { sleep: async () => undefined }, configPath: a.configPath, loadConfig: a.load });
    running.push(async () => {
      controller.abort();
      await run.catch(() => undefined);
    });
    return { run, stop: () => controller.abort() };
  }

  test("tells a running daemon to reload, confirms it, and says so when it already runs the file", async () => {
    const a = app();
    const started = start(a);
    await waitFor(() => a.status().state === "running", "the app to come up");
    await waitFor(() => fs.existsSync(a.file("Personal/Agents.md")), "the start-up sync");

    a.write({ sync: BOTH_SYNC });
    const loaded = a.load({ configPath: a.configPath });
    const out = capture();
    expect(await runReload(loaded, out.io)).toBe(0);
    expect(out.err()).toBe("");
    expect(out.out()).toBe(`reloaded; the daemon now runs the config from ${a.configPath}\n`);
    await waitFor(() => fs.existsSync(a.file("Team/Plan.md")), "the new target to be synced");
    expect(a.status().configSha).toBe(fileSha(a));

    const again = capture();
    expect(await runReload(loaded, again.io)).toBe(0);
    expect(again.err()).toBe("");
    expect(again.out()).toBe("already current; the daemon runs this config\n");
    noSecrets(out.out(), again.out(), JSON.stringify(a.status()));

    started.stop();
    expect(await started.run).toBe(0);
    running.pop();
  });

  test("a daemon that cannot be signalled is said so, with its process number when it belongs to someone else", async () => {
    const a = app();
    new StatusFile(a.statusFile, a.root, null).update({
      state: "running",
      pid: process.pid,
      startedAt: "2026-12-29T10:00:00.000Z",
      heartbeatAt: new Date().toISOString(),
      configFile: a.configPath,
      configSha: "0000000000000000000000000000000000000000000000000000000000000000",
      configLoadedAt: "2026-12-29T10:00:00.000Z",
    });
    const loaded = a.load({ configPath: a.configPath });
    const refuses = (code: string) => () => {
      throw Object.assign(new Error("no"), { code });
    };

    const eperm = capture();
    expect(await runReload(loaded, eperm.io, { signal: refuses("EPERM") })).toBe(1);
    expect(eperm.out()).toBe("");
    expect(eperm.err()).toBe(`outline-sync: the daemon runs as another user; send SIGHUP to process ${process.pid} yourself\n`);

    const esrch = capture();
    expect(await runReload(loaded, esrch.io, { signal: refuses("ESRCH") })).toBe(1);
    expect(esrch.out()).toBe("");
    expect(esrch.err()).toBe("outline-sync: the daemon stopped while the reload was sent\n");
  });

  test("with no daemon for the config, it says so and exits 1 without touching anything", async () => {
    const a = app();
    const loaded = a.load({ configPath: a.configPath });
    const out = capture();
    expect(await runReload(loaded, out.io)).toBe(1);
    expect(out.out()).toBe("");
    expect(out.err()).toBe('outline-sync: no running daemon for this config; a one-shot "outline-sync sync" picks the file up on its own\n');
    expect(fs.existsSync(a.statusFile)).toBe(false);
    expect(fs.existsSync(a.lockFile)).toBe(false);
  });

  test("a second config file over the same database is refused instead of signalling a daemon that runs another one", async () => {
    const a = app();
    const started = start(a);
    await waitFor(() => a.status().state === "running", "the app to come up");

    const otherPath = writeConfig(a.dir, source({ server: [`  port: ${a.config.server.port}`], sync: ["  debounceMs: 90", ...PERSONAL_TARGET] }), "other.yaml");
    const other = a.load({ configPath: otherPath });
    const reload = capture();
    expect(await runReload(other, reload.io)).toBe(1);
    expect(reload.out()).toBe("");
    expect(reload.err()).toBe(`outline-sync: the daemon runs the config from ${a.configPath}, not ${otherPath}; reload that file, or restart the daemon with this one\n`);
    expect(a.status().state).toBe("running");
    expect(a.status().configSha).toBe(fileSha(a));

    const status = capture();
    expect(runStatus(other, status.io)).toBe(0);
    expect(status.err()).toBe("");
    expect(status.out()).toContain(`  config     the daemon runs ${a.configPath}, not ${otherPath}\n`);
    expect(status.out()).not.toContain("current (");
    noSecrets(status.out(), reload.err());

    started.stop();
    expect(await started.run).toBe(0);
    running.pop();
  });

  test("a reload the daemon could only partly apply is confirmed with the restart note and exit 0", async () => {
    const a = app();
    const started = start(a);
    await waitFor(() => a.status().state === "running", "the app to come up");
    await waitFor(() => fs.existsSync(a.file("Personal/Agents.md")), "the start-up sync");
    const oldSha = fileSha(a);

    a.write({ server: ["  port: 39721"], sync: PERSONAL_SYNC });
    const loaded = a.load({ configPath: a.configPath });
    const out = capture();
    expect(await runReload(loaded, out.io)).toBe(0);
    expect(out.err()).toBe("");
    expect(out.out()).toBe("reloaded; some fields need a restart — the daemon's log lists them\n");
    expect(a.status()).toMatchObject({ state: "running", configSha: oldSha, restartPending: true });
    expect(a.runs()).toEqual(["startup"]);
    expect(a.logText()).toContain('"fields":["server"]');

    started.stop();
    expect(await started.run).toBe(0);
    running.pop();
  });

  test("a hybrid reload, then the file edited back to the sha it names, is not current until a reload caught up", async () => {
    const a = app();
    const started = start(a);
    await waitFor(() => a.status().state === "running", "the app to come up");
    await waitFor(() => fs.existsSync(a.file("Personal/Agents.md")), "the start-up sync");
    const oldSha = fileSha(a);

    // The hybrid change: the sync part applies live, the server port only after a restart. The
    // file stays ahead of the sha, so status keeps the changed line.
    a.write({ server: ["  port: 39721"], sync: ["  debounceMs: 40", ...PERSONAL_TARGET] });
    const loaded = a.load({ configPath: a.configPath });
    const applied = capture();
    expect(await runReload(loaded, applied.io)).toBe(0);
    expect(applied.out()).toBe("reloaded; some fields need a restart — the daemon's log lists them\n");
    await waitFor(() => a.status().restartPending === true, "the pending restart to be recorded");
    expect(a.status().configSha).toBe(oldSha);
    const stays = capture();
    expect(runStatus(loaded, stays.io)).toBe(0);
    expect(stays.out()).toContain('  config     changed since the daemon fully applied it — run "outline-sync reload"; fields that cannot apply live need a restart\n');
    expect(stays.out()).not.toContain("current (");

    // The file goes back to the config the sha names: the daemon still runs the newer sync
    // settings, so neither status nor reload may call it current, and reload signals anyway.
    a.write({ sync: PERSONAL_SYNC });
    const reverted = capture();
    expect(runStatus(loaded, reverted.io)).toBe(0);
    expect(reverted.out()).toContain('  config     changed since the daemon fully applied it — run "outline-sync reload"; fields that cannot apply live need a restart\n');
    expect(reverted.out()).not.toContain("current (");

    const again = capture();
    expect(await runReload(loaded, again.io)).toBe(0);
    expect(again.out()).toBe(`reloaded; the daemon now runs the config from ${a.configPath}\n`);
    await waitFor(() => a.status().restartPending === false, "the pending restart to clear");
    expect(a.status().configSha).toBe(fileSha(a));
    expect(a.status().configSha).toBe(oldSha);
    expect(a.runs()).toEqual(["startup", "reload", "reload"]);
    const caught = capture();
    expect(runStatus(loaded, caught.io)).toBe(0);
    expect(caught.out()).toContain(`  config     current (${a.configPath})\n`);

    started.stop();
    expect(await started.run).toBe(0);
    running.pop();
    noSecrets(applied.out(), again.out(), caught.out(), JSON.stringify(a.status()));
  });

  test("a daemon from an older version, whose status file names no config at all, is never signalled", async () => {
    const a = app();
    fs.mkdirSync(path.dirname(a.statusFile), { recursive: true });
    fs.writeFileSync(
      a.statusFile,
      JSON.stringify({ app: "outlineSync", version: "0.1.0", state: "running", pid: process.pid, startedAt: "2026-12-29T10:00:00.000Z", heartbeatAt: new Date().toISOString() }),
    );
    const loaded = a.load({ configPath: a.configPath });
    const signalled: string[] = [];
    const out = capture();
    expect(await runReload(loaded, out.io, { signal: (pid) => void signalled.push(`${pid}`) })).toBe(1);
    expect(out.out()).toBe("");
    expect(out.err()).toBe("outline-sync: the running daemon is from an older version and cannot reload; restart it instead\n");
    expect(signalled).toEqual([]);
  });
});
