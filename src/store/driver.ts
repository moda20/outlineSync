import { createRequire } from "node:module";
import type { DatabaseSync } from "node:sqlite";

const requireNodeSqlite = createRequire(import.meta.url);

// node:sqlite is loaded on first use instead of imported: the entry checks the runtime floor
// before anything opens a database, and a static import would fail the link step on an old Node
// before that message could be printed.
const nodeSqlite = (): typeof import("node:sqlite") => requireNodeSqlite("node:sqlite") as typeof import("node:sqlite");

export type SqliteValue = null | number | bigint | string | Uint8Array;
export type SqliteRow = Record<string, SqliteValue>;

export interface SqliteRunResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid: number | bigint;
}

export interface SqliteStatement<Row extends object = SqliteRow> {
  get(...parameters: SqliteValue[]): Row | null;
  all(...parameters: SqliteValue[]): Row[];
  run(...parameters: SqliteValue[]): SqliteRunResult;
}

export const ASYNC_WORK_MESSAGE = "the work given to a transaction must be synchronous; an async function leaves the rest of its work unguarded";

export class AsyncTransactionError extends Error {
  constructor() {
    super(ASYNC_WORK_MESSAGE);
    this.name = "AsyncTransactionError";
  }
}

const CLOSED_MESSAGE = "the database is closed";
const BROKEN_MESSAGE = "the database is in an unknown transaction state; it must be closed";

const isAsyncFunction = (work: () => unknown): boolean =>
  work.constructor.name === "AsyncFunction" || Object.prototype.toString.call(work) === "[object AsyncFunction]";

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";

// The store is written against one synchronous SQLite shape. node:sqlite provides it on Node
// 24.15 and later, and Bun 1.4 implements the same module, so one driver serves both runtimes.
// Over node:sqlite itself it adds a cached query(), a transaction() that nests through
// savepoints, and get() answering null for the absent row.
export class SqliteDatabase {
  private handle: DatabaseSync | undefined;
  private readonly statements = new Map<string, SqliteStatement>();
  private depth = 0;
  private broken = false;

  constructor(file: string, options: { readonly?: boolean } = {}) {
    const { DatabaseSync } = nodeSqlite();
    this.handle = new DatabaseSync(file, { readOnly: options.readonly === true });
  }

  query<Row extends object = SqliteRow>(sql: string): SqliteStatement<Row> {
    return (this.statements.get(sql) ?? this.remember(sql)) as SqliteStatement<Row>;
  }

  exec(sql: string): void {
    this.ensureUsable().exec(sql);
  }

  transaction<T>(work: () => T): T {
    if (isAsyncFunction(work)) throw new AsyncTransactionError();
    const nested = this.depth > 0;
    const savepoint = `tx_${this.depth}`;
    this.exec(nested ? `SAVEPOINT ${savepoint}` : "BEGIN");
    this.depth += 1;
    try {
      const result = work();
      if (isThenable(result)) throw new AsyncTransactionError();
      this.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      this.undo(nested, savepoint);
      throw error;
    } finally {
      this.depth -= 1;
    }
  }

  close(): void {
    const db = this.handle;
    this.handle = undefined;
    this.broken = false;
    this.statements.clear();
    db?.close();
  }

  private ensureUsable(): DatabaseSync {
    if (this.handle === undefined) throw new Error(CLOSED_MESSAGE);
    if (this.broken) throw new Error(BROKEN_MESSAGE);
    return this.handle;
  }

  private get connection(): DatabaseSync {
    return this.ensureUsable();
  }

  private remember(sql: string): SqliteStatement {
    const statement = this.connection.prepare(sql);
    const wrapped: SqliteStatement = {
      get: (...parameters: SqliteValue[]) => {
        this.ensureUsable();
        const row = statement.get(...parameters) as SqliteRow | undefined;
        return row === undefined ? null : row;
      },
      all: (...parameters: SqliteValue[]) => {
        this.ensureUsable();
        return statement.all(...parameters) as SqliteRow[];
      },
      run: (...parameters: SqliteValue[]) => {
        this.ensureUsable();
        return statement.run(...parameters);
      },
    };
    this.statements.set(sql, wrapped);
    return wrapped;
  }

  private undo(nested: boolean, savepoint: string): void {
    try {
      this.exec(nested ? `ROLLBACK TO ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : "ROLLBACK");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/no transaction is active/iu.test(message)) {
        // SQLite ended the transaction itself, as a disk error can; the finally of this level
        // brings the depth back to zero and the database stays usable.
        this.depth = 1;
        return;
      }
      // A rollback that fails leaves the connection in an unknown transaction state, so it
      // refuses further work until it is closed. The error that caused the rollback is the one
      // reported; the failed rollback itself shows up as the refusal on the next use.
      this.broken = true;
    }
  }
}
