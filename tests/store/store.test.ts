import fs from "node:fs";
import path from "node:path";
import { AsyncTransactionError, SqliteDatabase as Database } from "../../src/store/driver";
import { beforeEach, describe, expect, test } from "bun:test";
import { MIGRATIONS, MigrationError, type Migration } from "../../src/store/migrations";
import { MEMORY_PATH, Store, StoreError, type DocumentRecord, type EventRecord } from "../../src/store/store";
import { useTempDirs } from "../helpers";

const mode = (target: string) => fs.statSync(target).mode & 0o777;
const sidecars = (file: string) => fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith(`${path.basename(file)}-`));

const T0 = "2026-12-24T10:00:00.000Z";
const T1 = "2026-12-24T10:00:01.000Z";
const STATS_ZERO = { docsWritten: 0, docsDeleted: 0, errors: 0 };

function document(overrides: Partial<DocumentRecord> = {}): DocumentRecord {
  return {
    id: "doc-1",
    collectionId: "col-1",
    urlId: "hDYep1TPAM",
    title: "Onboarding guide",
    localPath: "Personal/Onboarding guide.md",
    contentHash: "sha256-aaa",
    revision: 12,
    updatedAt: T1,
    deletedAt: null,
    lastSyncedAt: T0,
    ...overrides,
  };
}

const event = (overrides: Partial<EventRecord> = {}): EventRecord => ({
  id: "delivery-1",
  event: "documents.update",
  documentId: "doc-1",
  collectionId: "col-1",
  receivedAt: T0,
  outcome: "written",
  error: null,
  ...overrides,
});

describe("Store: opening", () => {
  const tmp = useTempDirs();

  test("an in-memory store is the default and needs no file", () => {
    const store = new Store();
    expect(store.path).toBe(MEMORY_PATH);
    expect(store.schemaVersion).toBe(2);
    store.upsertDocument(document());
    expect(store.getDocument("doc-1")).toEqual(document());
    store.close();
  });

  test("creates the database folder with private permissions when it is missing", () => {
    const file = path.join(tmp("dirs"), "a", "b", "store.sqlite");
    const store = new Store(file);
    expect(store.path).toBe(file);
    expect(mode(path.dirname(file))).toBe(0o700);
    expect(mode(path.dirname(path.dirname(file)))).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    store.close();
  });

  test("a database file that was readable by others is tightened to the owner only", () => {
    const file = path.join(tmp("mode"), "store.sqlite");
    fs.writeFileSync(file, "", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    new Store(file).close();
    expect(mode(file)).toBe(0o600);
  });

  test.skipIf(process.platform === "win32")("a symbolic link planted at the database path is refused, and its target is left alone", () => {
    const dir = tmp("planted-link");
    const victim = path.join(dir, "elsewhere.txt");
    fs.writeFileSync(victim, "", { mode: 0o644 });
    fs.chmodSync(victim, 0o644);
    const link = path.join(dir, "store.sqlite");
    fs.symlinkSync(victim, link);

    expect(() => new Store(link)).toThrow(StoreError);
    expect(() => new Store(link)).toThrow(`the database file at ${link} is a symbolic link, which is not allowed`);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(victim, "utf8")).toBe("");
    expect(mode(victim)).toBe(0o644);
    expect(fs.readdirSync(dir).sort()).toEqual(["elsewhere.txt", "store.sqlite"]);
  });

  test.skipIf(process.platform === "win32")("a dangling symbolic link at the database path creates no file elsewhere", () => {
    const dir = tmp("dangling-link");
    const link = path.join(dir, "store.sqlite");
    fs.symlinkSync(path.join(dir, "created-elsewhere.sqlite"), link);

    expect(() => new Store(link)).toThrow(StoreError);
    expect(fs.readdirSync(dir)).toEqual(["store.sqlite"]);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  test("a folder given as the database path is refused without having its permissions changed", () => {
    const dir = tmp("folder-as-database");
    fs.chmodSync(dir, 0o755);
    expect(() => new Store(dir)).toThrow(`cannot open the database at ${dir}`);
    expect(mode(dir)).toBe(0o755);
  });

  test("a path that cannot hold a database is reported with its path and the cause", () => {
    const dir = tmp("not-a-file");
    const failure = (() => {
      try {
        new Store(dir);
      } catch (error) {
        return error;
      }
      return undefined;
    })() as StoreError;
    expect(failure).toBeInstanceOf(StoreError);
    expect(failure.name).toBe("StoreError");
    expect(failure.message).toBe(`cannot open the database at ${dir}`);
    expect(failure.cause).toBeInstanceOf(Error);
  });

  test.skipIf(process.getuid?.() === 0)("a folder that cannot be written into is reported the same way", () => {
    const dir = tmp("locked");
    fs.chmodSync(dir, 0o500);
    try {
      const file = path.join(dir, "store.sqlite");
      expect(() => new Store(file)).toThrow(StoreError);
      expect(() => new Store(file)).toThrow(`cannot create the database file at ${file}`);
    } finally {
      fs.chmodSync(dir, 0o700);
    }
  });

  test("a database from a newer version of the app is refused", () => {
    const file = path.join(tmp("newer"), "store.sqlite");
    new Store(file).close();
    const raw = new Database(file);
    raw.query("INSERT INTO schema_migrations (version) VALUES (99)").run();
    raw.close();
    expect(() => new Store(file)).toThrow(MigrationError);
    expect(() => new Store(file)).toThrow("schema version 99");
  });

  test("a failed migration leaves a file that opens cleanly next time", () => {
    const file = path.join(tmp("failed"), "store.sqlite");
    const broken: Migration = { version: 3, name: "broken", sql: "CREATE TABLE half (id TEXT); INSERT INTO nope (id) VALUES (1);" };
    expect(() => new Store(file, { migrations: [...MIGRATIONS, broken] })).toThrow("no such table");
    const store = new Store(file);
    expect(store.schemaVersion).toBe(2);
    expect(store.docCounts()).toEqual({ total: 0, active: 0, deleted: 0 });
    store.close();
  });

  test("migrations can be injected; without them there are no tables to prepare", () => {
    expect(() => new Store(MEMORY_PATH, { migrations: [] })).toThrow("no such table: webhook_events");
  });
});

describe("Store: persistence and closing", () => {
  const tmp = useTempDirs();

  test("everything written is there after reopening, and no WAL sidecar is left behind", () => {
    const file = path.join(tmp("persist"), "store.sqlite");
    const store = new Store(file);
    for (let index = 0; index < 500; index++) store.recordDelivery(`delivery-${index}`);
    store.upsertDocument(document({ id: "keep", title: "Kept" }));
    store.beginSyncRun("reconcile");
    expect(sidecars(file).sort()).toEqual(["store.sqlite-shm", "store.sqlite-wal"]);
    store.close();
    expect(sidecars(file)).toEqual([]);

    const reopened = new Store(file);
    expect(reopened.eventCounts().pending).toBe(500);
    expect(reopened.getDocument("keep")?.title).toBe("Kept");
    expect(reopened.latestSyncRun()?.trigger).toBe("reconcile");
    reopened.close();
    expect(sidecars(file)).toEqual([]);
  });

  test("a store that was only opened leaves no sidecar either", () => {
    const file = path.join(tmp("quiet"), "store.sqlite");
    new Store(file).close();
    expect(sidecars(file)).toEqual([]);
  });

  test("close is idempotent", () => {
    const store = new Store(MEMORY_PATH);
    store.close();
    expect(() => store.close()).not.toThrow();
  });

  test("a closed store refuses every operation with a StoreError", () => {
    const store = new Store(MEMORY_PATH);
    store.recordDelivery("delivery-1");
    store.close();
    const calls: Array<[string, () => unknown]> = [
      ["recordDelivery", () => store.recordDelivery("delivery-2")],
      ["recordEvent", () => store.recordEvent(event())],
      ["upsertDocument", () => store.upsertDocument(document())],
      ["getDocument", () => store.getDocument("doc-1")],
      ["getDocumentByPath", () => store.getDocumentByPath("a.md")],
      ["listDocuments", () => store.listDocuments()],
      ["markDeleted", () => store.markDeleted("doc-1", T1)],
      ["deleteDocument", () => store.deleteDocument("doc-1")],
      ["beginSyncRun", () => store.beginSyncRun("webhook")],
      ["finishSyncRun", () => store.finishSyncRun(1, STATS_ZERO)],
      ["latestSyncRun", () => store.latestSyncRun()],
      ["eventCounts", () => store.eventCounts()],
      ["docCounts", () => store.docCounts()],
      ["transaction", () => store.transaction(() => 1)],
    ];
    for (const [name, call] of calls) {
      let caught: unknown;
      try {
        call();
      } catch (error) {
        caught = error;
      }
      expect(caught, name).toBeInstanceOf(StoreError);
      expect((caught as StoreError).message, name).toBe("the store is closed");
    }
    expect(store.path).toBe(MEMORY_PATH);
    expect(store.schemaVersion).toBe(2);
  });
});

describe("Store: deliveries and events", () => {
  const tmp = useTempDirs();
  let store: Store;
  beforeEach(() => {
    store = new Store(MEMORY_PATH);
  });

  test("recordDelivery is true only the first time a delivery id arrives", () => {
    expect(store.recordDelivery("delivery-a")).toBe(true);
    expect(store.recordDelivery("delivery-a")).toBe(false);
    expect(store.recordDelivery("delivery-a")).toBe(false);
    expect(store.recordDelivery("delivery-b")).toBe(true);
    expect(store.recordDelivery("delivery-a")).toBe(false);
  });

  test("a delivery that only arrived counts as pending until its outcome is recorded", () => {
    store.recordDelivery("delivery-a");
    store.recordDelivery("delivery-b");
    expect(store.eventCounts()).toEqual({ pending: 2, byOutcome: {} });
    store.recordEvent(event({ id: "delivery-a", outcome: "written" }));
    expect(store.eventCounts()).toEqual({ pending: 1, byOutcome: { written: 1 } });
    store.recordEvent(event({ id: "delivery-b", outcome: "failed", error: "disk full" }));
    expect(store.eventCounts()).toEqual({ pending: 0, byOutcome: { written: 1, failed: 1 } });
  });

  test("recording an event again replaces its record", () => {
    store.recordEvent(event({ id: "delivery-a", outcome: "written" }));
    store.recordEvent(event({ id: "delivery-b", outcome: "written" }));
    store.recordEvent(event({ id: "delivery-a", outcome: "failed", error: "EACCES" }));
    expect(store.eventCounts()).toEqual({ pending: 0, byOutcome: { written: 1, failed: 1 } });
    store.recordEvent(event({ id: "delivery-b", outcome: null, error: null }));
    expect(store.eventCounts()).toEqual({ pending: 1, byOutcome: { failed: 1 } });
  });

  test("an event may be recorded without having called recordDelivery first", () => {
    store.recordEvent(event({ id: "delivery-z", outcome: "ignored" }));
    expect(store.recordDelivery("delivery-z")).toBe(false);
    expect(store.eventCounts()).toEqual({ pending: 0, byOutcome: { ignored: 1 } });
  });

  test("an outcome named like an object prototype member is counted as an ordinary key", () => {
    store.recordEvent(event({ id: "delivery-a", outcome: "__proto__" }));
    store.recordEvent(event({ id: "delivery-b", outcome: "constructor" }));
    const counts = store.eventCounts();
    expect(Object.keys(counts.byOutcome).sort()).toEqual(["__proto__", "constructor"]);
    expect(counts.byOutcome["__proto__"]).toBe(1);
    expect(counts.byOutcome["constructor"]).toBe(1);
    expect(Object.getPrototypeOf(counts.byOutcome)).toBe(Object.prototype);
    expect(JSON.stringify(counts)).toEqual('{"pending":0,"byOutcome":{"__proto__":1,"constructor":1}}');
  });

  test("empty store counts are all zero", () => {
    expect(store.eventCounts()).toEqual({ pending: 0, byOutcome: {} });
    expect(store.docCounts()).toEqual({ total: 0, active: 0, deleted: 0 });
    expect(store.listDocuments()).toEqual([]);
    expect(store.latestSyncRun()).toBeUndefined();
  });

  test("events older than 30 days are dropped on the next insert, younger ones stay", () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    store.recordEvent(event({ id: "recent", receivedAt: daysAgo(29), outcome: "written" }));
    store.recordEvent(event({ id: "old", receivedAt: daysAgo(31), outcome: "written" }));
    expect(store.eventCounts()).toEqual({ pending: 0, byOutcome: { written: 1 } });
    expect(store.recordDelivery("delivery-now")).toBe(true);
    expect(store.eventCounts().pending).toBe(1);
  });

  test("recording the outcome of a delivery keeps the time it arrived, so a late outcome does not move it", () => {
    const file = path.join(tmp("arrival"), "store.sqlite");
    const store = new Store(file);
    const before = Date.now();
    store.recordDelivery("delivery-late");
    Bun.sleepSync(5);
    const later = new Date(Date.now() + 60_000).toISOString();
    store.recordEvent(event({ id: "delivery-late", receivedAt: later, outcome: "written" }));
    store.close();
    const raw = new Database(file);
    const receivedAt = Date.parse((raw.query("SELECT received_at FROM webhook_events WHERE id = ?").get("delivery-late") as { received_at: string }).received_at);
    raw.close();
    expect(receivedAt).toBeGreaterThanOrEqual(before);
    expect(receivedAt).toBeLessThan(Date.parse(later));
  });

});

describe("Store: documents", () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(MEMORY_PATH);
  });

  test("a document round-trips with every field, including nulls", () => {
    const full = document({ urlId: null, updatedAt: null });
    store.upsertDocument(full);
    expect(store.getDocument("doc-1")).toEqual(full);
    expect(store.getDocument("nope")).toBeUndefined();
  });

  test("upserting the same id replaces every field", () => {
    store.upsertDocument(document());
    const changed = document({ revision: 13, title: "Renamed", localPath: "Personal/Renamed.md", contentHash: "sha256-bbb", lastSyncedAt: T1 });
    store.upsertDocument(changed);
    expect(store.getDocument("doc-1")).toEqual(changed);
    expect(store.docCounts().total).toBe(1);
  });

  test("upserting with deletedAt set clears it again when the record comes back to life", () => {
    store.upsertDocument(document({ deletedAt: T0 }));
    store.upsertDocument(document());
    expect(store.getDocument("doc-1")?.deletedAt).toBeNull();
  });

  test("getDocumentByPath finds the document that owns a file", () => {
    store.upsertDocument(document());
    expect(store.getDocumentByPath("Personal/Onboarding guide.md")?.id).toBe("doc-1");
    expect(store.getDocumentByPath("Personal/Missing.md")).toBeUndefined();
  });

  test("a second live document cannot take a file that is already owned", () => {
    store.upsertDocument(document());
    let caught: unknown;
    try {
      store.upsertDocument(document({ id: "doc-2", title: "Other" }));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(StoreError);
    expect((caught as StoreError).message).toBe("the file Personal/Onboarding guide.md already belongs to document doc-1");
    expect(store.getDocument("doc-2")).toBeUndefined();
    store.upsertDocument(document({ id: "doc-2", localPath: "Personal/Other.md" }));
    expect(store.docCounts().active).toBe(2);
  });

  test("a deleted document keeps its path as a record but no longer owns the file", () => {
    store.upsertDocument(document({ id: "doc-1", localPath: "Notes.md" }));
    expect(store.markDeleted("doc-1", T1)).toBe(true);
    expect(store.getDocument("doc-1")?.deletedAt).toBe(T1);
    expect(store.getDocument("doc-1")?.localPath).toBe("Notes.md");
    expect(store.getDocumentByPath("Notes.md")).toBeUndefined();

    store.upsertDocument(document({ id: "doc-2", localPath: "Notes.md", title: "Notes again" }));
    expect(store.getDocumentByPath("Notes.md")?.id).toBe("doc-2");
    expect(store.docCounts()).toEqual({ total: 2, active: 1, deleted: 1 });
  });

  test("a deleted record can be written again without claiming its old path", () => {
    store.upsertDocument(document({ id: "doc-1", localPath: "Notes.md", deletedAt: T0 }));
    store.upsertDocument(document({ id: "doc-2", localPath: "Notes.md" }));
    store.upsertDocument(document({ id: "doc-1", localPath: "Notes.md", deletedAt: T0, title: "Old copy" }));
    expect(store.getDocument("doc-1")?.title).toBe("Old copy");
    expect(store.getDocumentByPath("Notes.md")?.id).toBe("doc-2");
  });

  test("markDeleted reports whether anything changed", () => {
    store.upsertDocument(document());
    expect(store.markDeleted("doc-1", T1)).toBe(true);
    expect(store.markDeleted("doc-1", T0)).toBe(false);
    expect(store.getDocument("doc-1")?.deletedAt).toBe(T1);
    expect(store.markDeleted("never-seen", T1)).toBe(false);
  });

  test("deleteDocument removes the record for good and reports whether it existed", () => {
    store.upsertDocument(document());
    store.markDeleted("doc-1", T1);
    expect(store.deleteDocument("doc-1")).toBe(true);
    expect(store.deleteDocument("doc-1")).toBe(false);
    expect(store.getDocument("doc-1")).toBeUndefined();
    expect(store.docCounts().total).toBe(0);
    store.upsertDocument(document());
    expect(store.docCounts().active).toBe(1);
  });

  test("listDocuments returns everything ordered by path, or one collection", () => {
    const rows = [
      document({ id: "doc-c", collectionId: "col-1", localPath: "C.md" }),
      document({ id: "doc-a", collectionId: "col-1", localPath: "A.md" }),
      document({ id: "doc-b", collectionId: "col-2", localPath: "B.md" }),
    ];
    for (const row of rows) store.upsertDocument(row);
    expect(store.listDocuments().map((item) => item.id)).toEqual(["doc-a", "doc-b", "doc-c"]);
    expect(store.listDocuments("col-1").map((item) => item.id)).toEqual(["doc-a", "doc-c"]);
    expect(store.listDocuments("col-2").map((item) => item.id)).toEqual(["doc-b"]);
    expect(store.listDocuments("col-9")).toEqual([]);
  });

  test("listDocuments includes deleted records so the engine can see what was there", () => {
    store.upsertDocument(document({ id: "doc-a", localPath: "A.md" }));
    store.upsertDocument(document({ id: "doc-b", localPath: "B.md" }));
    store.markDeleted("doc-a", T1);
    expect(store.listDocuments().map((item) => [item.id, item.deletedAt])).toEqual([
      ["doc-a", T1],
      ["doc-b", null],
    ]);
  });

  test("docCounts splits live and deleted, in total or for one collection", () => {
    store.upsertDocument(document({ id: "doc-a", collectionId: "col-1", localPath: "A.md" }));
    store.upsertDocument(document({ id: "doc-b", collectionId: "col-1", localPath: "B.md" }));
    store.upsertDocument(document({ id: "doc-c", collectionId: "col-2", localPath: "C.md" }));
    store.markDeleted("doc-a", T1);
    expect(store.docCounts()).toEqual({ total: 3, active: 2, deleted: 1 });
    expect(store.docCounts("col-1")).toEqual({ total: 2, active: 1, deleted: 1 });
    expect(store.docCounts("col-2")).toEqual({ total: 1, active: 1, deleted: 0 });
    expect(store.docCounts("col-9")).toEqual({ total: 0, active: 0, deleted: 0 });
  });
});

describe("Store: sync runs", () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(MEMORY_PATH);
  });

  test("there is no run until one begins", () => {
    expect(store.latestSyncRun()).toBeUndefined();
  });

  test("a run starts open with zero counts and finishes with its numbers", () => {
    const id = store.beginSyncRun("reconcile");
    expect(id).toBe(1);
    expect(store.latestSyncRun()).toEqual({ id: 1, startedAt: expect.any(String), finishedAt: null, trigger: "reconcile", ...STATS_ZERO });
    store.finishSyncRun(id, { docsWritten: 4, docsDeleted: 1, errors: 0 });
    expect(store.latestSyncRun()).toEqual({
      id: 1,
      startedAt: expect.any(String),
      finishedAt: expect.any(String),
      trigger: "reconcile",
      docsWritten: 4,
      docsDeleted: 1,
      errors: 0,
    });
  });

  test("timestamps are ISO text and the run finishes no earlier than it started", () => {
    const id = store.beginSyncRun("webhook");
    store.finishSyncRun(id, STATS_ZERO);
    const run = store.latestSyncRun();
    expect(run?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(run?.finishedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(run?.startedAt ?? ""));
  });

  test("the trigger is stored although it shares its name with an SQL keyword", () => {
    for (const trigger of ["webhook", "reconcile", "manual", "start-up", "TRIGGER", "it's a test"]) {
      const id = store.beginSyncRun(trigger);
      expect(store.latestSyncRun()).toMatchObject({ id, trigger });
    }
  });

  test("the latest run is the one with the highest id", () => {
    store.beginSyncRun("reconcile");
    const second = store.beginSyncRun("webhook");
    expect(second).toBe(2);
    expect(store.latestSyncRun()).toMatchObject({ id: 2, trigger: "webhook", finishedAt: null });
    store.finishSyncRun(second, { docsWritten: 1, docsDeleted: 0, errors: 2 });
    expect(store.latestSyncRun()?.errors).toBe(2);
  });

  test("finishing an unknown run is an error, and so is starting one without a trigger", () => {
    expect(() => store.finishSyncRun(999, STATS_ZERO)).toThrow(StoreError);
    expect(() => store.finishSyncRun(999, STATS_ZERO)).toThrow("there is no sync run with id 999");
    for (const trigger of ["", "   "]) {
      expect(() => store.beginSyncRun(trigger)).toThrow(TypeError);
    }
    expect(store.latestSyncRun()).toBeUndefined();
  });
});

describe("Store: transactions", () => {
  let store: Store;
  beforeEach(() => {
    store = new Store(MEMORY_PATH);
  });

  test("returns the value of the work and keeps its writes", () => {
    const id = store.transaction(() => {
      store.recordDelivery("tx-1");
      return store.beginSyncRun("manual");
    });
    expect(id).toBe(1);
    expect(store.recordDelivery("tx-1")).toBe(false);
    expect(store.latestSyncRun()?.id).toBe(1);
  });

  test("rolls back everything when the work throws", () => {
    expect(() =>
      store.transaction(() => {
        store.recordDelivery("tx-2");
        store.upsertDocument(document({ id: "tx-doc", localPath: "Tx.md" }));
        store.beginSyncRun("manual");
        throw new Error("abort");
      }),
    ).toThrow("abort");
    expect(store.recordDelivery("tx-2")).toBe(true);
    expect(store.getDocument("tx-doc")).toBeUndefined();
    expect(store.latestSyncRun()).toBeUndefined();
  });

  test("refuses async work, whose writes after the first await would run outside the transaction", async () => {
    let ran = false;
    expect(() =>
      store.transaction(async () => {
        await Promise.resolve();
        ran = true;
        store.recordDelivery("tx-late");
      }),
    ).toThrow(StoreError);
    expect(() => store.transaction(async () => undefined)).toThrow("must be synchronous");
    let refused: unknown;
    try {
      store.transaction(() => Promise.resolve(1));
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(StoreError);
    expect((refused as StoreError).cause).toBeInstanceOf(AsyncTransactionError);
    expect(() => store.transaction(() => ({ then() {} }))).toThrow("must be synchronous");
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(ran).toBe(false);
    expect(store.eventCounts().pending).toBe(0);
    // Nothing was left open: the store still writes, inside a transaction or not.
    expect(store.transaction(() => store.recordDelivery("tx-after"))).toBe(true);
  });

  test("a failed write inside a transaction leaves the store usable afterwards", () => {
    store.upsertDocument(document({ id: "owner", localPath: "Owned.md" }));
    expect(() =>
      store.transaction(() => {
        store.recordDelivery("tx-3");
        store.upsertDocument(document({ id: "clash", localPath: "Owned.md" }));
      }),
    ).toThrow(StoreError);
    expect(store.recordDelivery("tx-3")).toBe(true);
    store.upsertDocument(document({ id: "after", localPath: "After.md" }));
    expect(store.getDocument("after")).toBeDefined();
  });

  test("a store can move a file from one document to another atomically", () => {
    store.upsertDocument(document({ id: "doc-a", localPath: "A.md" }));
    store.upsertDocument(document({ id: "doc-b", localPath: "B.md" }));
    expect(() =>
      store.transaction(() => {
        store.upsertDocument(document({ id: "doc-a", localPath: "A.md.tmp" }));
        store.upsertDocument(document({ id: "doc-b", localPath: "A.md" }));
        store.upsertDocument(document({ id: "doc-a", localPath: "B.md.tmp" }));
        store.upsertDocument(document({ id: "doc-a", localPath: "B.md" }));
      }),
    ).not.toThrow();
    expect(store.getDocumentByPath("A.md")?.id).toBe("doc-b");
    expect(store.getDocumentByPath("B.md")?.id).toBe("doc-a");
    expect(store.listDocuments().map((item) => [item.id, item.localPath])).toEqual([
      ["doc-b", "A.md"],
      ["doc-a", "B.md"],
    ]);
  });

  test("transactions nest", () => {
    store.transaction(() => {
      store.recordDelivery("tx-outer");
      store.transaction(() => store.recordDelivery("tx-inner"));
      expect(store.recordDelivery("tx-inner")).toBe(false);
    });
    expect(store.recordDelivery("tx-outer")).toBe(false);
  });
});
