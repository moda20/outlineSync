import fs from "node:fs";
import path from "node:path";
import { SqliteDatabase as Database } from "../../src/store/driver";
import { describe, expect, test } from "bun:test";
import { MIGRATIONS, MigrationError, migrate, newestVersion, type Migration } from "../../src/store/migrations";
import { useTempDirs } from "../helpers";

const objects = (db: Database) =>
  (db.query("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as Array<{ type: string; name: string }>).map(
    (row) => `${row.type}:${row.name}`,
  );
// Sorted the way sqlite_master lists them.
const OBJECTS_AFTER_V1 = [
  "index:documents_active_path_idx",
  "index:documents_collection_idx",
  "index:webhook_events_received_at_idx",
  "table:documents",
  "table:schema_migrations",
  "table:sync_runs",
  "table:webhook_events",
  "trigger:webhook_events_retention",
];
const OBJECTS_AFTER_V2 = [
  ...OBJECTS_AFTER_V1.slice(0, 6),
  "table:target_bindings",
  ...OBJECTS_AFTER_V1.slice(6),
];

function fresh(file?: string): Database {
  const db = new Database(file ?? ":memory:");
  migrate(db);
  return db;
}

describe("migrate", () => {
  const tmp = useTempDirs();

  test("builds the tables, indexes and trigger of version 1, and the bindings table of version 2", () => {
    expect(MIGRATIONS.map((migration) => migration.version)).toEqual([1, 2]);
    expect(newestVersion()).toBe(2);
    const db = new Database(":memory:");
    try {
      expect(migrate(db)).toBe(2);
      expect(objects(db)).toEqual(OBJECTS_AFTER_V2);
      expect(db.query("SELECT version, applied_at FROM schema_migrations ORDER BY version").all()).toEqual([
        expect.objectContaining({ version: 1 }),
        expect.objectContaining({ version: 2 }),
      ]);
    } finally {
      db.close();
    }
  });

  test("the bindings table holds one row per target, keyed by what the config says", () => {
    const db = fresh();
    try {
      const insert = db.query(
        "INSERT INTO target_bindings (target_key, kind, collection_ref, document_ref, collection_id, document_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      );
      insert.run("document\u0000Personal\u0000Agents.md", "document", "Personal", "Agents.md", "c1", "d1", "2026-12-24T00:00:00.000Z");
      insert.run("collection\u0000Personal\u0000", "collection", "Personal", null, "c1", null, "2026-12-24T00:00:00.000Z");
      expect(db.query("SELECT kind, document_id FROM target_bindings ORDER BY kind").all()).toEqual([
        { kind: "collection", document_id: null },
        { kind: "document", document_id: "d1" },
      ]);
      expect(() =>
        insert.run("document\u0000Personal\u0000Agents.md", "document", "Personal", "Other", "c2", "d2", "2026-12-25T00:00:00.000Z"),
      ).toThrow("UNIQUE constraint failed");
    } finally {
      db.close();
    }
  });

  test("a store from version 1, with documents in it, is brought to version 2 and keeps them", () => {
    const file = path.join(tmp("upgrade"), "store.sqlite");
    const old = new Database(file);
    migrate(old, [MIGRATIONS[0]!]);
    old.query("INSERT INTO documents (id, collection_id, title, local_path, content_hash, revision, last_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      "d1", "c1", "T", "T.md", "hash", 1, "2026-12-24T00:00:00.000Z",
    );
    old.close();

    const db = fresh(file);
    try {
      expect(migrate(db)).toBe(2);
      expect(db.query("SELECT count(*) AS total FROM documents").get()).toEqual({ total: 1 });
      expect(db.query("SELECT count(*) AS total FROM target_bindings").get()).toEqual({ total: 0 });
    } finally {
      db.close();
    }
  });

  test("is idempotent: a second run changes nothing and keeps the data", () => {
    const db = fresh();
    try {
      db.query("INSERT INTO documents (id, collection_id, title, local_path, content_hash, revision, last_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        "d1",
        "c1",
        "T",
        "T.md",
        "hash",
        1,
        "2026-12-24T00:00:00.000Z",
      );
      expect(migrate(db)).toBe(2);
      expect(db.query("SELECT count(*) AS total FROM schema_migrations").get()).toEqual({ total: 2 });
      expect(db.query("SELECT count(*) AS total FROM documents").get()).toEqual({ total: 1 });
    } finally {
      db.close();
    }
  });

  test("records when each migration was applied, as ISO text", () => {
    const db = fresh();
    try {
      for (const version of [1, 2]) {
        const row = db.query("SELECT applied_at FROM schema_migrations WHERE version = ?").get(version) as { applied_at: string };
        expect(row.applied_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      }
    } finally {
      db.close();
    }
  });

  test("a migration that fails halfway leaves no trace and does not advance the version", () => {
    const file = path.join(tmp("migrate"), "store.sqlite");
    const broken: Migration = { version: 3, name: "broken", sql: "CREATE TABLE half (id TEXT); INSERT INTO no_such_table (id) VALUES ('x');" };
    const db = fresh(file);
    try {
      expect(() => migrate(db, [...MIGRATIONS, broken])).toThrow("no such table");
      expect(db.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({ version: 2 });
      expect(objects(db)).not.toContain("table:half");
      expect(db.query("SELECT count(*) AS total FROM documents").get()).toEqual({ total: 0 });

      const fixed: Migration = { version: 3, name: "fixed", sql: "CREATE TABLE half (id TEXT);" };
      expect(migrate(db, [...MIGRATIONS, fixed])).toBe(3);
      expect(objects(db)).toContain("table:half");
      expect(db.query("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }]);
    } finally {
      db.close();
    }
  });

  test("a database from a newer version of the app is refused and left alone", () => {
    const file = path.join(tmp("newer"), "store.sqlite");
    const db = fresh(file);
    try {
      db.query("INSERT INTO schema_migrations (version) VALUES (7)").run();
      expect(() => migrate(db)).toThrow(MigrationError);
      expect(() => migrate(db)).toThrow("schema version 7");
      expect(db.query("SELECT version FROM schema_migrations ORDER BY version").all()).toEqual([{ version: 1 }, { version: 2 }, { version: 7 }]);
      expect(objects(db)).not.toContain("table:half");
    } finally {
      db.close();
    }
  });

  test("a list with a gap or a duplicate number is refused before anything runs", () => {
    const one: Migration = { version: 1, name: "one", sql: "CREATE TABLE one (id TEXT)" };
    const two: Migration = { version: 2, name: "two", sql: "CREATE TABLE two (id TEXT)" };
    const three: Migration = { version: 3, name: "three", sql: "CREATE TABLE three (id TEXT)" };
    for (const list of [[two], [one, one], [one, three]] as Migration[][]) {
      const db = new Database(":memory:");
      try {
        expect(() => migrate(db, list)).toThrow("without gaps");
        expect(objects(db)).toEqual([]);
      } finally {
        db.close();
      }
    }
  });

  test("an empty list creates only the bookkeeping table, at version 0", () => {
    const db = new Database(":memory:");
    try {
      expect(migrate(db, [])).toBe(0);
      expect(objects(db)).toEqual(["table:schema_migrations"]);
    } finally {
      db.close();
    }
  });

  test("the path index is unique only among documents that are not deleted", () => {
    const file = path.join(tmp("index"), "store.sqlite");
    fs.rmSync(file, { force: true });
    const db = fresh(file);
    try {
      const insert = db.query(
        "INSERT INTO documents (id, collection_id, title, local_path, content_hash, revision, deleted_at, last_synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      insert.run("old", "c", "Notes", "Notes.md", "h1", 1, "2026-12-24T09:58:00.000Z", "2026-12-24T09:58:00.000Z");
      insert.run("new", "c", "Notes", "Notes.md", "h2", 1, null, "2026-12-24T10:00:00.000Z");
      insert.run("older", "c", "Notes", "Notes.md", "h0", 1, "2026-12-01T09:58:00.000Z", "2026-12-01T09:58:00.000Z");
      expect(() => insert.run("second", "c", "Notes", "Notes.md", "h3", 1, null, "2026-12-24T10:00:00.000Z")).toThrow("UNIQUE constraint failed");
    } finally {
      db.close();
    }
  });
});
