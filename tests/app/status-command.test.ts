import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { runStatus } from "../../src/app/show-status";
import { StatusFile, syncFinished } from "../../src/app/status";
import { loadConfig, type LoadedConfig } from "../../src/config/loader";
import { sha256 } from "../../src/sync/files";
import { Store } from "../../src/store/store";
import { APP_VERSION } from "../../src/version";
import { ENV_WITH_SECRETS, MAC, MINIMAL_YAML, useTempDirs, writeConfig } from "../helpers";

const T0 = "2026-12-24T10:00:00.000Z";
const NOW = Date.parse("2026-12-24T10:05:00.000Z");
const dead = () => false;

function setup(dir: string): LoadedConfig {
  const file = writeConfig(dir, `${MINIMAL_YAML}storage:\n  sqlitePath: ./data/state.sqlite\n`);
  return loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) }, out: () => out.join(""), err: () => err.join("") };
}

function seededStore(file: string): Store {
  const store = new Store(file);
  store.upsertDocument({ id: "doc-1", collectionId: "col-1", urlId: null, title: "Onboarding guide", localPath: "Personal/Onboarding guide.md", contentHash: "hash", revision: 1, updatedAt: T0, deletedAt: null, lastSyncedAt: T0 });
  store.upsertDocument({ id: "doc-2", collectionId: "col-1", urlId: null, title: "Agents.md", localPath: "Personal/Agents.md", contentHash: "hash", revision: 1, updatedAt: T0, deletedAt: T0, lastSyncedAt: T0 });
  store.recordEvent({ id: "delivery-1", event: "documents.update", documentId: "doc-1", collectionId: "col-1", receivedAt: T0, outcome: "written", error: null });
  store.recordEvent({ id: "delivery-2", event: "documents.delete", documentId: "doc-2", collectionId: "col-1", receivedAt: T0, outcome: "removed", error: null });
  store.bindTarget({ key: "collection\u0000Personal\u0000", kind: "collection", collectionRef: "Personal", documentId: null, collectionId: "col-1", documentRef: null });
  return store;
}

describe("status", () => {
  const tmp = useTempDirs();

  test("nothing to show yet is exit 1 with a message naming what is missing", () => {
    const dir = tmp("empty");
    const loaded = setup(dir);
    const out = capture();
    expect(runStatus(loaded, out.io, { now: () => NOW })).toBe(1);
    expect(out.out()).toBe("");
    expect(out.err()).toBe(
      `outline-sync: nothing to show yet: there is no status file at ${path.join(dir, "data", "status.json")} and no database at ${path.join(dir, "data", "state.sqlite")}; run "outline-sync sync" or "start" first\n`,
    );
  });

  test("reads a running app from outside while the app still holds its store, and writes nothing", () => {
    const dir = tmp("running");
    const loaded = setup(dir);
    const store = seededStore(loaded.config.storage.sqlitePath);
    try {
      const status = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, path.join(dir, "logs", "app.log"));
      status.update({
        ...syncFinished({ trigger: "startup", startedAt: T0, finishedAt: "2026-12-24T10:04:00.000Z", docsWritten: 2, docsDeleted: 0, errors: 0, targets: [] }, 1, 1),
        state: "running",
        pid: process.pid,
        startedAt: T0,
        heartbeatAt: "2026-12-24T10:04:58.000Z",
        server: "127.0.0.1:48127",
      });
      const out = capture();
      expect(runStatus(loaded, out.io, { now: () => NOW })).toBe(0);
      expect(out.err()).toBe("");
      expect(out.out().split("\n")).toEqual([
        `outline-sync running`,
        `  version ${APP_VERSION}, process ${process.pid}, up 5 m`,
        "  heartbeat  just now",
        "  last sync  2026-12-24T10:04:00.000Z (1 m ago), by startup: 2 written, 0 deleted, 0 unconfirmed, 0 errors",
        "  documents  1 tracked in 1 collection",
        "    Personal  1 active, 1 deleted",
        "  webhooks   last 2 deliveries",
        `    ${T0}  documents.delete  removed`,
        `    ${T0}  documents.update  written`,
        `  sync root  ${path.join(dir, "docs")}`,
        `  database   ${path.join(dir, "data", "state.sqlite")}`,
        "  log        /Users/tester/Library/Logs/outlineSync/app.log",
        "",
      ]);
      // The app's own connection is unaffected.
      store.upsertDocument({ id: "doc-3", collectionId: "col-1", urlId: null, title: "Third", localPath: "Personal/Third.md", contentHash: "hash", revision: 1, updatedAt: T0, deletedAt: null, lastSyncedAt: T0 });
      expect(store.docCounts().active).toBe(2);
    } finally {
      store.close();
    }
  });

  test("a stopped app prints its last sync, errors included", () => {
    const loaded = setup(tmp("stopped"));
    const status = new StatusFile(path.join(path.dirname(loaded.config.storage.sqlitePath), "status.json"), loaded.config.sync.rootDir, null);
    status.update(syncFinished({ trigger: "interval", startedAt: T0, finishedAt: T0, docsWritten: 3, docsDeleted: 1, errors: 1, targets: [] }, 0, 0));
    const out = capture();
    expect(runStatus(loaded, out.io, { now: () => NOW })).toBe(0);
    expect(out.out().split("\n").slice(0, 4)).toEqual([
      "outline-sync stopped",
      `  version ${APP_VERSION}`,
      "  last sync  2026-12-24T10:00:00.000Z (5 m ago), by interval: 3 written, 1 deleted, 0 unconfirmed, 1 errors",
      "  documents  0 tracked in 0 collections",
    ]);
  });

  test("a last sync with documents Outline did not confirm shows that count", () => {
    const loaded = setup(tmp("unconfirmed-show"));
    const status = new StatusFile(path.join(path.dirname(loaded.config.storage.sqlitePath), "status.json"), loaded.config.sync.rootDir, null);
    status.update({ state: "stopped", lastSync: { trigger: "interval", at: T0, docsWritten: 0, docsDeleted: 0, docsUnconfirmed: 2, errors: 0 } });
    const out = capture();
    expect(runStatus(loaded, out.io, { now: () => NOW })).toBe(0);
    expect(out.out()).toContain("  last sync  2026-12-24T10:00:00.000Z (5 m ago), by interval: 0 written, 0 deleted, 2 unconfirmed, 0 errors");
  });

  test("a status that claims to run without a process behind it is an error that says why", () => {
    const dir = tmp("gone");
    const loaded = setup(dir);
    new Store(loaded.config.storage.sqlitePath).close();
    const status = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null);
    status.update({ state: "running", pid: 4242, startedAt: T0, heartbeatAt: "2026-12-24T10:04:58.000Z" });
    const gone = capture();
    expect(runStatus(loaded, gone.io, { now: () => NOW, alive: dead })).toBe(0);
    expect(gone.out().split("\n").slice(0, 2)).toEqual(["outline-sync error", `  version ${APP_VERSION}, process 4242 is gone, so it crashed or was killed`]);

  });

  test("a live process that stopped reporting is called out as maybe hung", () => {
    const dir = tmp("hung");
    const loaded = setup(dir);
    const status = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null);
    status.update({ state: "running", pid: process.pid, startedAt: T0, heartbeatAt: "2026-12-24T09:30:00.000Z" });
    const out = capture();
    expect(runStatus(loaded, out.io, { now: () => NOW })).toBe(0);
    expect(out.out().split("\n").slice(0, 2)).toEqual(["outline-sync error", `  version ${APP_VERSION}, process ${process.pid} is alive but last reported 35 m ago; it may be hung`]);
  });

  test("a running app says whether it still runs the config file this command reads", () => {
    const dir = tmp("config-live");
    const loaded = setup(dir);
    const status = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null);
    status.update({
      state: "running",
      pid: process.pid,
      startedAt: T0,
      heartbeatAt: "2026-12-24T10:04:58.000Z",
      configFile: loaded.configPath,
      configSha: sha256(fs.readFileSync(loaded.configPath)),
    });

    const current = capture();
    expect(runStatus(loaded, current.io, { now: () => NOW })).toBe(0);
    expect(current.out()).toContain(`  config     current (${loaded.configPath})\n`);

    writeConfig(dir, `${MINIMAL_YAML.replace("collection: Personal", "collection: Other")}storage:\n  sqlitePath: ./data/state.sqlite\n`);
    const changed = capture();
    expect(runStatus(loaded, changed.io, { now: () => NOW })).toBe(0);
    expect(changed.out()).toContain('  config     changed since the daemon fully applied it — run "outline-sync reload"; fields that cannot apply live need a restart\n');

    fs.rmSync(loaded.configPath);
    const unreadable = capture();
    expect(runStatus(loaded, unreadable.io, { now: () => NOW })).toBe(0);
    expect(unreadable.out()).toContain(`  config     ${loaded.configPath} could not be read\n`);
  });

  test("a matching sha with a restart still pending is not current: the daemon runs a newer config's live fields", () => {
    const dir = tmp("config-pending");
    const loaded = setup(dir);
    const status = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null);
    status.update({
      state: "running",
      pid: process.pid,
      startedAt: T0,
      heartbeatAt: "2026-12-24T10:04:58.000Z",
      configFile: loaded.configPath,
      configSha: sha256(fs.readFileSync(loaded.configPath)),
      restartPending: true,
    });

    const pending = capture();
    expect(runStatus(loaded, pending.io, { now: () => NOW })).toBe(0);
    expect(pending.out()).toContain('  config     changed since the daemon fully applied it — run "outline-sync reload"; fields that cannot apply live need a restart\n');
    expect(pending.out()).not.toContain("current (");

    status.update({ restartPending: false });
    const settled = capture();
    expect(runStatus(loaded, settled.io, { now: () => NOW })).toBe(0);
    expect(settled.out()).toContain(`  config     current (${loaded.configPath})\n`);
  });

  test("a running app that was started from another config file over the same database is said so", () => {
    const dir = tmp("config-other");
    const loaded = setup(dir);
    const other = writeConfig(dir, `${MINIMAL_YAML.replace("collection: Personal", "collection: Other")}storage:\n  sqlitePath: ./data/state.sqlite\n`, "other.yaml");
    const status = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null);
    status.update({
      state: "running",
      pid: process.pid,
      startedAt: T0,
      heartbeatAt: "2026-12-24T10:04:58.000Z",
      configFile: loaded.configPath,
      configSha: sha256(fs.readFileSync(loaded.configPath)),
    });
    const fromOther = loadConfig({ configPath: other, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });

    const out = capture();
    expect(runStatus(fromOther, out.io, { now: () => NOW })).toBe(0);
    expect(out.out()).toContain(`  config     the daemon runs ${loaded.configPath}, not ${other}\n`);
    expect(out.out()).not.toContain("current (");
    expect(out.out()).not.toContain("changed since");
  });

  test("an app that is not running only names the config file, and an old status file says nothing about it", () => {
    const dir = tmp("config-stopped");
    const loaded = setup(dir);
    const status = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null);
    status.update({ state: "stopped", configFile: loaded.configPath, configSha: "0".repeat(64) });
    const out = capture();
    expect(runStatus(loaded, out.io, { now: () => NOW })).toBe(0);
    expect(out.out()).toContain(`  config     ${loaded.configPath}\n`);

    // A status file from before the fingerprint existed leaves the line out entirely.
    const old = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null);
    old.update({ state: "running", pid: process.pid, startedAt: T0, heartbeatAt: "2026-12-24T10:04:58.000Z" });
    const silent = capture();
    expect(runStatus(loaded, silent.io, { now: () => NOW })).toBe(0);
    expect(silent.out()).not.toContain("config     ");
  });

  test("a status file without a database, and a database without a status file, both print what there is", () => {
    const dir = tmp("half");
    const loaded = setup(dir);
    const status = new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null);
    status.update({ state: "stopped" });
    const only = capture();
    expect(runStatus(loaded, only.io, { now: () => NOW })).toBe(0);
    expect(only.out()).toContain("outline-sync stopped\n");
    expect(only.out()).toContain(`  note       there is no database at ${path.join(dir, "data", "state.sqlite")} yet, so no documents or webhooks are tracked`);

    fs.rmSync(path.join(dir, "data", "status.json"));
    new Store(loaded.config.storage.sqlitePath).close();
    const other = capture();
    expect(runStatus(loaded, other.io, { now: () => NOW })).toBe(0);
    expect(other.out()).toContain("outline-sync unknown\n");
    expect(other.out()).toContain("  note       there is no status file yet; the lines above come from the database");
  });

  test("a status file that cannot be read is said so, and the database still shows", () => {
    const dir = tmp("broken");
    const loaded = setup(dir);
    seededStore(loaded.config.storage.sqlitePath).close();
    fs.writeFileSync(path.join(dir, "data", "status.json"), "{ not json");
    const out = capture();
    expect(runStatus(loaded, out.io, { now: () => NOW })).toBe(0);
    expect(out.out()).toContain("outline-sync unknown\n");
    expect(out.out()).toContain("the status file could not be read");
    expect(out.out()).toContain("  documents  1 tracked in 1 collection");
  });

  test("holds no secret: one in a configured path is replaced before printing", async () => {
    const { registerSecret } = await import("../../src/logging/scrub");
    const secret = "never-registered-token-0123456789";
    registerSecret(secret);
    const dir = tmp("secret");
    const file = writeConfig(dir, `${MINIMAL_YAML.replace("targets:\n", `rootDir: ./docs/${secret}\n  targets:\n`)}storage:\n  sqlitePath: ./data/state.sqlite\n`);
    const loaded = loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
    new StatusFile(path.join(dir, "data", "status.json"), loaded.config.sync.rootDir, null).update({ state: "stopped" });
    const out = capture();
    expect(runStatus(loaded, out.io, { now: () => NOW })).toBe(0);
    expect(out.out()).not.toContain(secret.slice(2));
    expect(out.out()).toContain(`  sync root  ${path.join(dir, "docs", `${secret.slice(0, 2)}...[redacted]`)}`);
  });
});
