import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { SAFE_CONFIG_FILE_NAME, safeConfigPathFor, StatusFile, statusPathFor, syncFinished, writeSafeConfig } from "../../src/app/status";
import { APP_VERSION } from "../../src/version";
import { registerSecret } from "../../src/logging/scrub";
import { FAKE_KEY, useCleanSecrets, useTempDirs } from "../helpers";
import { emptyCounts, type RunReport } from "../../src/sync/report";

const T0 = "2026-12-24T10:00:00.000Z";
const T1 = "2026-12-24T10:00:05.000Z";
const LOG = "/srv/logs/app.log";

describe("StatusFile", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  test("starts as stopped and knows nothing yet; it names the app, the version, the sync folder and the log", () => {
    const file = path.join(tmp("status"), "status.json");
    const status = new StatusFile(file, "/srv/docs", LOG);
    expect(status.value).toEqual({
      app: "outlineSync",
      version: APP_VERSION,
      state: "stopped",
      pid: process.pid,
      startedAt: null,
      heartbeatAt: null,
      lastSyncAt: null,
      lastSync: null,
      docs: 0,
      collections: 0,
      syncRoot: "/srv/docs",
      server: null,
      logFile: LOG,
      configFile: null,
      configSha: null,
      configLoadedAt: null,
      restartPending: false,
    });
    expect(fs.existsSync(file)).toBe(false);
  });

  test("every update is written whole, in one step, readable by its owner only", () => {
    const file = path.join(tmp("update"), "data", "status.json");
    const status = new StatusFile(file, "/srv/docs", LOG);
    status.update({ state: "running", startedAt: T0, server: "127.0.0.1:48127", docs: 12, collections: 2, heartbeatAt: T1 });
    status.update({ state: "stopped" });
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({
      app: "outlineSync",
      version: APP_VERSION,
      state: "stopped",
      pid: process.pid,
      startedAt: T0,
      heartbeatAt: T1,
      lastSyncAt: null,
      lastSync: null,
      docs: 12,
      collections: 2,
      syncRoot: "/srv/docs",
      server: "127.0.0.1:48127",
      logFile: LOG,
      configFile: null,
      configSha: null,
      configLoadedAt: null,
      restartPending: false,
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["status.json"]);
  });

  test("a sync result becomes the last sync line", () => {
    const status = new StatusFile(path.join(tmp("sync"), "status.json"), "/srv/docs", null);
    status.update(syncFinished({ trigger: "interval", startedAt: T0, finishedAt: T1, docsWritten: 3, docsDeleted: 1, errors: 0, targets: [] }, 41, 3));
    expect(status.value).toMatchObject({
      lastSyncAt: T1,
      lastSync: { trigger: "interval", at: T1, docsWritten: 3, docsDeleted: 1, docsUnconfirmed: 0, errors: 0 },
      docs: 41,
      collections: 3,
    });
  });

  test("the unconfirmed count of every target is summed into the last sync", () => {
    const target = (unconfirmed: number) => ({ ...emptyCounts(), unconfirmed });
    const report = { trigger: "interval", startedAt: T0, finishedAt: T1, docsWritten: 1, docsDeleted: 0, errors: 0, targets: [target(2), target(1)] } as unknown as RunReport;
    const status = new StatusFile(path.join(tmp("unconfirmed"), "status.json"), "/srv/docs", null);
    status.update(syncFinished(report, 5, 2));
    expect(status.value.lastSync).toMatchObject({ trigger: "interval", at: T1, docsWritten: 1, docsDeleted: 0, docsUnconfirmed: 3, errors: 0 });
  });

  test("holds no secret: a secret in the sync folder path is redacted like everywhere else", () => {
    registerSecret(FAKE_KEY);
    const file = path.join(tmp("secret"), "status.json");
    new StatusFile(file, `/srv/${FAKE_KEY}/docs`, `/srv/${FAKE_KEY}/app.log`).update({ state: "running", server: `admin:${FAKE_KEY}@127.0.0.1:1` });
    const text = fs.readFileSync(file, "utf8");
    expect(text).not.toContain(FAKE_KEY.slice(2));
    expect(JSON.parse(text).syncRoot).not.toContain(FAKE_KEY.slice(2));
    expect(JSON.parse(text).logFile).not.toContain(FAKE_KEY.slice(2));
  });

  test("an update merges into the current status and keeps the fields it did not name", () => {
    const status = new StatusFile(path.join(tmp("fixed"), "status.json"), "/srv/docs", LOG);
    status.update({ state: "running", restartPending: true });
    expect(status.value).toMatchObject({ state: "running", app: "outlineSync", version: APP_VERSION, syncRoot: "/srv/docs", logFile: LOG, pid: process.pid, docs: 0, restartPending: true });
    status.update({ heartbeatAt: T0 });
    expect(status.value).toMatchObject({ restartPending: true, heartbeatAt: T0 });
  });

  test("statusPathFor is the status file next to a database, and the masked config lies next to it", () => {
    expect(statusPathFor(path.join("srv", "state.sqlite"))).toBe(path.join("srv", "status.json"));
    expect(safeConfigPathFor(path.join("srv", "state.sqlite"))).toBe(path.join("srv", SAFE_CONFIG_FILE_NAME));
  });
});

describe("writeSafeConfig", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  test("writes the masked config as pretty JSON, whole and private, replacing what was there", () => {
    const file = path.join(tmp("safe"), "config.safe.json");
    writeSafeConfig(file, { server: { port: 48127, webhookSecret: "${OUTLINE_WEBHOOK_SECRET}" } });
    writeSafeConfig(file, { outline: { apiKey: "<set:ol... len=45>" } });
    expect(fs.readFileSync(file, "utf8")).toBe('{\n  "outline": {\n    "apiKey": "<set:ol... len=45>"\n  }\n}\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(["config.safe.json"]);
  });

  test("redacts a registered secret that reached the object by another way", () => {
    registerSecret(FAKE_KEY);
    const file = path.join(tmp("safe-secret"), "config.safe.json");
    writeSafeConfig(file, { note: `pasted ${FAKE_KEY}` });
    expect(fs.readFileSync(file, "utf8")).not.toContain(FAKE_KEY.slice(2));
  });
});
