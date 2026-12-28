import path from "node:path";
import { describe, expect, test } from "bun:test";
import { useTempDirs } from "../helpers";
import { AsyncTransactionError, SqliteDatabase } from "../../src/store/driver";

describe("SqliteDatabase", () => {
  const tmp = useTempDirs();

  test("get() answers null for the absent row, and run() reports what changed", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, n INTEGER)");
    expect(db.query("SELECT count(*) AS total FROM items").get()).toEqual({ total: 0 });
    expect(db.query("INSERT INTO items (id, n) VALUES (?, ?)").run("a", 1)).toEqual({ changes: 1, lastInsertRowid: 1 });
    expect(db.query<{ id: string; n: number }>("SELECT id, n FROM items WHERE id = ?").get("a")).toEqual({ id: "a", n: 1 });
    expect(db.query("SELECT id FROM items WHERE id = ?").get("missing")).toBe(null);
    db.close();
  });

  test("the same sql returns the same cached statement", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    const insert = db.query("INSERT INTO items (id) VALUES (?)");
    expect(db.query("INSERT INTO items (id) VALUES (?)")).toBe(insert);
    insert.run("a");
    expect(db.query("SELECT count(*) AS total FROM items").get()).toEqual({ total: 1 });
    db.close();
  });

  test("statements and queries refuse a closed database", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    const insert = db.query("INSERT INTO items (id) VALUES (?)");
    db.close();
    expect(() => insert.run("a")).toThrow("the database is closed");
    expect(() => db.exec("SELECT 1")).toThrow("the database is closed");
    expect(() => db.query("SELECT 1")).toThrow("the database is closed");
  });

  test("a readonly connection reads but does not write", () => {
    const file = path.join(tmp("readonly"), "data.sqlite");
    const writer = new SqliteDatabase(file);
    writer.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    writer.exec("INSERT INTO items (id) VALUES ('a')");
    writer.close();

    const reader = new SqliteDatabase(file, { readonly: true });
    expect(reader.query<{ id: string }>("SELECT id FROM items").get()).toEqual({ id: "a" });
    expect(() => reader.exec("INSERT INTO items (id) VALUES ('b')")).toThrow();
    reader.close();
  });

  test("transactions nest through savepoints and roll back to the savepoint", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    const insert = db.query("INSERT OR IGNORE INTO items (id) VALUES (?)");
    db.transaction(() => {
      insert.run("outer");
      expect(() =>
        db.transaction(() => {
          insert.run("inner");
          throw new Error("undo the inner");
        }),
      ).toThrow("undo the inner");
      expect(db.query("SELECT count(*) AS total FROM items").get()).toEqual({ total: 1 });
    });
    expect(db.query("SELECT count(*) AS total FROM items").get()).toEqual({ total: 1 });
    db.close();
  });

  test("async work is refused before it runs, and a thenable result after it returns", () => {
    const db = new SqliteDatabase(":memory:");
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    let ran = false;
    expect(() => db.transaction(async () => void (ran = true))).toThrow(AsyncTransactionError);
    expect(ran).toBe(false);
    expect(() => db.transaction(() => ({ then() {} }))).toThrow(AsyncTransactionError);
    db.close();
  });

  test("a failed commit is rolled back and leaves the depth balanced", () => {
    class FailingCommit extends SqliteDatabase {
      private failedOnce = false;
      override exec(sql: string): void {
        if (sql === "COMMIT" && !this.failedOnce) {
          this.failedOnce = true;
          throw new Error("commit refused");
        }
        super.exec(sql);
      }
    }
    const db = new FailingCommit(":memory:");
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    expect(() => db.transaction(() => undefined)).toThrow("commit refused");
    db.exec("INSERT INTO items (id) VALUES ('a')");
    db.transaction(() => db.exec("INSERT INTO items (id) VALUES ('b')"));
    expect(db.query("SELECT count(*) AS total FROM items").get()).toEqual({ total: 2 });
    db.close();
  });

  test("a failed rollback refuses further use instead of failing in confusing ways", () => {
    class FailingRollback extends SqliteDatabase {
      override exec(sql: string): void {
        if (sql.startsWith("ROLLBACK")) throw new Error("rollback refused");
        super.exec(sql);
      }
    }
    const db = new FailingRollback(":memory:");
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    expect(() =>
      db.transaction(() => {
        throw new Error("the work failed");
      }),
    ).toThrow("the work failed");
    expect(() => db.exec("SELECT 1")).toThrow("unknown transaction state");
    db.close();
  });

  test("a rollback that finds no transaction active leaves the database usable", () => {
    class AutoRolledBack extends SqliteDatabase {
      override exec(sql: string): void {
        if (sql === "ROLLBACK") {
          // SQLite ended the transaction itself; the explicit rollback finds nothing left.
          super.exec("ROLLBACK");
          throw new Error("cannot rollback - no transaction is active");
        }
        super.exec(sql);
      }
    }
    const db = new AutoRolledBack(":memory:");
    db.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");
    expect(() =>
      db.transaction(() => {
        throw new Error("the work failed");
      }),
    ).toThrow("the work failed");
    db.exec("INSERT INTO items (id) VALUES ('a')");
    db.transaction(() => db.exec("INSERT INTO items (id) VALUES ('b')"));
    expect(db.query("SELECT count(*) AS total FROM items").get()).toEqual({ total: 2 });
    db.close();
  });
});
