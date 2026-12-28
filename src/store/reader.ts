import { existsSync } from "node:fs";
import { SqliteDatabase } from "./driver";
import { StoreError } from "./store";

const BUSY_TIMEOUT_MS = 5000;
const CLOSED_MESSAGE = "the reader is closed";

export interface CollectionCount {
  readonly collectionId: string;
  readonly active: number;
  readonly deleted: number;
}

export interface RecentEvent {
  readonly receivedAt: string | null;
  readonly event: string | null;
  readonly outcome: string | null;
}

// Opens a store to look inside it. Nothing is migrated; the busy timeout and the closing
// checkpoint are its only writes, so it opens also while the app holds the store: the
// write-ahead log lets readers and the writer work side by side.
export class StoreReader {
  readonly file: string;
  private handle: SqliteDatabase | undefined;

  constructor(file: string) {
    this.file = file;
    if (!existsSync(file)) throw new StoreError(`there is no database at ${file}`);
    try {
      this.handle = new SqliteDatabase(file);
      this.handle.query(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`).get();
    } catch (error) {
      throw new StoreError(`cannot open the database at ${file}`, { cause: error });
    }
  }

  // The schema version the database is at, or undefined when it holds no schema: an empty file, or not a store of this app.
  schemaVersion(): number | undefined {
    try {
      const row = this.connection.query<{ version: number | null }>("SELECT max(version) AS version FROM schema_migrations").get();
      return row?.version ?? 0;
    } catch {
      return undefined;
    }
  }

  documentsByCollection(): CollectionCount[] {
    const rows = this.read(
      () =>
        this.connection
          .query<{ collection_id: string; active: number; deleted: number }>(
            "SELECT collection_id, count(*) AS total, coalesce(sum(deleted_at IS NULL), 0) AS active, coalesce(sum(deleted_at IS NOT NULL), 0) AS deleted FROM documents GROUP BY collection_id ORDER BY collection_id",
          )
          .all(),
    );
    return rows.map((row) => ({ collectionId: row.collection_id, active: row.active, deleted: row.deleted }));
  }

  recentEvents(limit: number): RecentEvent[] {
    const rows = this.read(
      () =>
        this.connection
          .query<{ received_at: string | null; event: string | null; outcome: string | null }>(
            "SELECT received_at, event, outcome FROM webhook_events ORDER BY received_at DESC, rowid DESC LIMIT ?",
          )
          .all(limit),
    );
    return rows.map((row) => ({ receivedAt: row.received_at, event: row.event, outcome: row.outcome }));
  }

  // The collection of each target of the config, by the reference the config uses for it. Throws on a store from before schema version 2.
  collectionRefs(): ReadonlyMap<string, string> {
    const refs = new Map<string, string>();
    const rows = this.read(
      () => this.connection.query<{ collection_id: string; collection_ref: string }>("SELECT collection_id, collection_ref FROM target_bindings ORDER BY updated_at").all(),
    );
    for (const row of rows) refs.set(row.collection_id, row.collection_ref);
    return refs;
  }

  // A file that is not a readable store fails on the first read, not on opening: the answer is a
  // StoreError, so no caller shows a stack trace for it.
  private read<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (error instanceof StoreError) throw error;
      const wrapped = new StoreError(`cannot read the database at ${this.file} (${error instanceof Error ? error.message : String(error)})`, { cause: error });
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== undefined) Object.assign(wrapped, { code });
      throw wrapped;
    }
  }

  close(): void {
    const db = this.handle;
    this.handle = undefined;
    if (db === undefined) return;
    try {
      // The same housekeeping the app does, so a look leaves no write-ahead file behind.
      db.query("PRAGMA wal_checkpoint(PASSIVE)").get();
    } catch {
      // another connection is busy, and its own close does the housekeeping
    } finally {
      db.close();
    }
  }

  private get connection(): SqliteDatabase {
    if (this.handle === undefined) throw new StoreError(CLOSED_MESSAGE);
    return this.handle;
  }
}
