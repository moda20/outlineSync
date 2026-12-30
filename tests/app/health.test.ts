import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { describeAge, describeSpan, healthOf, HEARTBEAT_STALE_AFTER_MS, readStatusSnapshot, type StatusSnapshot } from "../../src/app/health";
import { useTempDirs } from "../helpers";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const running = (patch: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
  app: "outlineSync",
  version: "0.1.0",
  state: "running",
  pid: 4242,
  startedAt: "2026-12-24T08:47:00.000Z",
  heartbeatAt: "2026-12-24T11:59:58.000Z",
  lastSyncAt: null,
  lastSync: null,
  docs: 0,
  collections: 0,
  syncRoot: "/srv/docs",
  server: null,
  logFile: null,
  ...patch,
});
const alive = () => true;
const dead = () => false;

describe("healthOf", () => {
  test("a running app with a live process and a fresh heartbeat is running", () => {
    expect(healthOf(running(), NOW, alive)).toEqual({ kind: "running", pid: 4242 });
  });

  test("a stopped app is stopped, whatever its process does", () => {
    expect(healthOf(running({ state: "stopped" }), NOW, dead)).toEqual({ kind: "stopped" });
  });

  test("a process that is gone is an error, even with a fresh heartbeat", () => {
    expect(healthOf(running(), NOW, dead)).toEqual({ kind: "error", reason: "gone", pid: 4242 });
  });

  test("a live process that stopped reporting is an error; the limit is the stale age", () => {
    const quiet = (ageMs: number) => healthOf(running({ heartbeatAt: new Date(NOW - ageMs).toISOString() }), NOW, alive);
    expect(quiet(HEARTBEAT_STALE_AFTER_MS - 1000)).toEqual({ kind: "running", pid: 4242 });
    expect(quiet(HEARTBEAT_STALE_AFTER_MS + 1000)).toEqual({ kind: "error", reason: "stale", pid: 4242 });
  });

  test("a starting app only needs a live process, and an old file without a heartbeat counts as running", () => {
    expect(healthOf(running({ state: "starting", heartbeatAt: null }), NOW, alive)).toEqual({ kind: "starting", pid: 4242 });
    expect(healthOf(running({ heartbeatAt: null }), NOW, alive)).toEqual({ kind: "running", pid: 4242 });
    expect(healthOf(running({ heartbeatAt: "yesterday" }), NOW, alive)).toEqual({ kind: "running", pid: 4242 });
  });

  test("a status that names no process is an error, and no status is unknown", () => {
    expect(healthOf(running({ pid: undefined }), NOW, alive)).toEqual({ kind: "error", reason: "no-pid", pid: undefined });
    expect(healthOf(undefined, NOW, alive)).toEqual({ kind: "unknown" });
  });

  test("the real check asks the system: this process is alive and a huge number is not", () => {
    expect(healthOf(running({ pid: process.pid }), NOW)).toMatchObject({ kind: "running" });
    expect(healthOf(running({ pid: 2147483000 }), NOW)).toMatchObject({ kind: "error", reason: "gone" });
  });
});

describe("ages", () => {
  test("an age is said in the largest unit that is not empty", () => {
    expect(describeAge(NOW - 1000, NOW)).toBe("just now");
    expect(describeAge(NOW - 45_000, NOW)).toBe("45 s ago");
    expect(describeAge(NOW - 5 * 60_000, NOW)).toBe("5 m ago");
    expect(describeAge(NOW - (3 * 3600 + 12 * 60) * 1000, NOW)).toBe("3 h 12 m ago");
    expect(describeAge(NOW - 2 * 86_400_000, NOW)).toBe("2 d ago");
    expect(describeAge(NOW + 60_000, NOW)).toBe("just now");
  });

  test("a span has no suffix", () => {
    expect(describeSpan(NOW - 7200_000, NOW)).toBe("2 h 0 m");
    expect(describeSpan(NOW - 90_000, NOW)).toBe("1 m");
  });
});

describe("readStatusSnapshot", () => {
  const tmp = useTempDirs();

  test("reads what the app writes", () => {
    const file = path.join(tmp("ok"), "status.json");
    fs.writeFileSync(file, JSON.stringify(running()));
    expect(readStatusSnapshot(file)).toEqual({ kind: "read", snapshot: running() });
  });

  test("is lenient: a missing field, an unknown field and a wrong type cost only that field", () => {
    const file = path.join(tmp("lenient"), "status.json");
    fs.writeFileSync(file, JSON.stringify({ state: "running", pid: "4242", future: 1, docs: 12 }));
    const read = readStatusSnapshot(file);
    expect(read.kind).toBe("read");
    if (read.kind !== "read") return;
    expect(read.snapshot).toMatchObject({ state: "running", pid: undefined, docs: 12 });
    expect(read.snapshot).not.toHaveProperty("future");
  });

  test("a missing file and a file that is not JSON are told apart", () => {
    const dir = tmp("missing");
    expect(readStatusSnapshot(path.join(dir, "none.json"))).toEqual({ kind: "missing" });
    fs.writeFileSync(path.join(dir, "broken.json"), "{ half");
    expect(readStatusSnapshot(path.join(dir, "broken.json"))).toEqual({ kind: "unreadable" });
  });

  test("the config fingerprint fields are read, and a value of the wrong type costs only them", () => {
    const withFingerprint = running({ configFile: "/srv/outline/config.yaml", configSha: "abc123", configLoadedAt: "2026-12-24T09:00:00.000Z", restartPending: true });
    const file = path.join(tmp("fingerprint"), "status.json");
    fs.writeFileSync(file, JSON.stringify(withFingerprint));
    expect(readStatusSnapshot(file)).toEqual({ kind: "read", snapshot: withFingerprint });

    fs.writeFileSync(file, JSON.stringify({ ...running(), configFile: 1, configSha: {}, configLoadedAt: true, restartPending: "yes" }));
    const read = readStatusSnapshot(file);
    expect(read.kind).toBe("read");
    if (read.kind !== "read") return;
    expect(read.snapshot.configFile).toBeUndefined();
    expect(read.snapshot.configSha).toBeUndefined();
    expect(read.snapshot.configLoadedAt).toBeUndefined();
    expect(read.snapshot.restartPending).toBeUndefined();
  });

  test("the snapshot the app really writes decodes, including the unconfirmed count", async () => {
    const { StatusFile, syncFinished } = await import("../../src/app/status");
    const file = path.join(tmp("real"), "status.json");
    const status = new StatusFile(file, "/srv/docs", null);
    status.update({ ...syncFinished({ trigger: "startup", startedAt: "2026-12-24T11:00:00.000Z", finishedAt: "2026-12-24T11:00:05.000Z", docsWritten: 2, docsDeleted: 1, errors: 0, targets: [] }, 3, 1), state: "running", pid: process.pid, heartbeatAt: new Date().toISOString() });
    const read = readStatusSnapshot(file);
    expect(read.kind).toBe("read");
    if (read.kind !== "read") return;
    expect(read.snapshot.lastSync).toEqual({ trigger: "startup", at: "2026-12-24T11:00:05.000Z", docsWritten: 2, docsDeleted: 1, docsUnconfirmed: 0, errors: 0 });
    expect(healthOf(read.snapshot, Date.now())).toEqual({ kind: "running", pid: process.pid });
  });

});
