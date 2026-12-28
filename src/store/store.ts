import { chmodSync, closeSync, constants as fsConstants, lstatSync, openSync } from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "../platform/paths";
import { ASYNC_WORK_MESSAGE, AsyncTransactionError, SqliteDatabase, type SqliteStatement } from "./driver";
import { MIGRATIONS, migrate, MigrationError, type Migration } from "./migrations";

export const MEMORY_PATH = ":memory:";

const DB_FILE_MODE = 0o600;
// A link planted at the database path must not send the database, or the mode change, somewhere else.
const CREATE_FLAGS: string | number =
  process.platform === "win32" ? "a" : fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW;
const LOOSE_MODE_MASK = 0o077;
const BUSY_TIMEOUT_MS = 5000;
const PRAGMAS = ["journal_mode = WAL", "synchronous = NORMAL", `busy_timeout = ${BUSY_TIMEOUT_MS}`, "foreign_keys = ON"];
const DOCUMENT_COLUMNS =
  "id, collection_id, url_id, title, local_path, content_hash, revision, updated_at, deleted_at, last_synced_at";
// Shared with the reader, which looks into a store without changing it.
export const SYNC_RUN_COLUMNS = 'id, started_at, finished_at, "trigger", docs_written, docs_deleted, errors';
const CLOSED_MESSAGE = "the store is closed";

export class StoreError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StoreError";
  }
}

export interface DocumentRecord {
  readonly id: string;
  readonly collectionId: string;
  readonly urlId: string | null;
  readonly title: string;
  readonly localPath: string;
  readonly contentHash: string;
  readonly revision: number;
  readonly updatedAt: string | null;
  readonly deletedAt: string | null;
  readonly lastSyncedAt: string;
}

export interface EventRecord {
  readonly id: string;
  readonly event: string;
  readonly documentId: string | null;
  readonly collectionId: string | null;
  readonly receivedAt: string;
  readonly outcome: string | null;
  readonly error: string | null;
}

export interface SyncRunStats {
  readonly docsWritten: number;
  readonly docsDeleted: number;
  readonly errors: number;
}

export interface SyncRunRecord extends SyncRunStats {
  readonly id: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly trigger: string;
}

export interface EventCounts {
  readonly pending: number;
  readonly byOutcome: Readonly<Record<string, number>>;
}

export interface DocCounts {
  readonly total: number;
  readonly active: number;
  readonly deleted: number;
}

// What a target of the config was resolved to: the ids behind its references.
export interface TargetBinding {
  readonly key: string;
  readonly kind: "document" | "collection";
  readonly collectionRef: string;
  readonly documentRef: string | null;
  readonly collectionId: string;
  readonly documentId: string | null;
  readonly updatedAt: string;
}

export type TargetBindings = Pick<Store, "targetBinding" | "bindTarget">;

export interface StoreOptions {
  readonly migrations?: readonly Migration[] | undefined;
}

interface DocumentRow {
  readonly id: string;
  readonly collection_id: string;
  readonly url_id: string | null;
  readonly title: string;
  readonly local_path: string;
  readonly content_hash: string;
  readonly revision: number;
  readonly updated_at: string | null;
  readonly deleted_at: string | null;
  readonly last_synced_at: string;
}

export interface SyncRunRow {
  readonly id: number;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly trigger: string;
  readonly docs_written: number;
  readonly docs_deleted: number;
  readonly errors: number;
}

interface OutcomeRow {
  readonly outcome: string | null;
  readonly total: number;
}

interface BindingRow {
  readonly target_key: string;
  readonly kind: "document" | "collection";
  readonly collection_ref: string;
  readonly document_ref: string | null;
  readonly collection_id: string;
  readonly document_id: string | null;
  readonly updated_at: string;
}

interface CountRow {
  readonly total: number;
  readonly active: number;
  readonly deleted: number;
}

interface Statements {
  readonly insertDelivery: SqliteStatement;
  readonly upsertEvent: SqliteStatement;
  readonly insertDocument: SqliteStatement;
  readonly selectDocument: SqliteStatement<DocumentRow>;
  readonly selectActiveDocument: SqliteStatement<DocumentRow>;
  readonly selectPathOwner: SqliteStatement<{ id: string }>;
  readonly listAllDocuments: SqliteStatement<DocumentRow>;
  readonly listCollectionDocuments: SqliteStatement<DocumentRow>;
  readonly softDeleteDocument: SqliteStatement;
  readonly deleteDocument: SqliteStatement;
  readonly insertSyncRun: SqliteStatement;
  readonly finishSyncRun: SqliteStatement;
  readonly selectLatestSyncRun: SqliteStatement<SyncRunRow>;
  readonly countEventsByOutcome: SqliteStatement<OutcomeRow>;
  readonly countAllDocuments: SqliteStatement<CountRow>;
  readonly countCollectionDocuments: SqliteStatement<CountRow>;
  readonly selectTargetBinding: SqliteStatement<BindingRow>;
  readonly upsertTargetBinding: SqliteStatement;
}

export class Store {
  private readonly file: string | undefined;
  private readonly prepared: Statements;
  private handle: SqliteDatabase | undefined;
  readonly schemaVersion: number;

  constructor(file: string = MEMORY_PATH, options: StoreOptions = {}) {
    this.file = file === MEMORY_PATH ? undefined : file;
    if (this.file !== undefined) ensurePrivateFile(this.file);
    this.handle = openDatabase(file);
    try {
      for (const pragma of PRAGMAS) this.connection.query(`PRAGMA ${pragma}`).get();
      this.schemaVersion = migrate(this.connection, options.migrations ?? MIGRATIONS);
      this.prepared = prepare(this.connection);
    } catch (error) {
      try {
        this.close();
      } catch {
        // a file that is no store cannot be checked-pointed either; the handle is closed all the same
      }
      // SQLite's own wording names a state of the file, such as "file is not a database", never its content.
      if (error instanceof StoreError || error instanceof MigrationError) throw error;
      throw new StoreError(`cannot open the database at ${file} (${error instanceof Error ? error.message : String(error)})`, { cause: error });
    }
  }

  get path(): string {
    return this.file ?? MEMORY_PATH;
  }

  recordDelivery(id: string): boolean {
    return this.statements.insertDelivery.run(id, new Date().toISOString()).changes === 1;
  }

  recordEvent(event: EventRecord): void {
    this.statements.upsertEvent.run(event.id, event.event, event.documentId, event.collectionId, event.receivedAt, event.outcome, event.error);
  }

  upsertDocument(document: DocumentRecord): void {
    const owner = this.statements.selectPathOwner.get(document.localPath, document.id);
    if (owner !== null && document.deletedAt === null) {
      throw new StoreError(`the file ${document.localPath} already belongs to document ${owner.id}`);
    }
    this.statements.insertDocument.run(
      document.id,
      document.collectionId,
      document.urlId,
      document.title,
      document.localPath,
      document.contentHash,
      document.revision,
      document.updatedAt,
      document.deletedAt,
      document.lastSyncedAt,
    );
  }

  getDocument(id: string): DocumentRecord | undefined {
    const row = this.statements.selectDocument.get(id);
    return row === null ? undefined : toDocument(row);
  }

  getDocumentByPath(localPath: string): DocumentRecord | undefined {
    const row = this.statements.selectActiveDocument.get(localPath);
    return row === null ? undefined : toDocument(row);
  }

  listDocuments(collectionId?: string): DocumentRecord[] {
    const rows = collectionId === undefined ? this.statements.listAllDocuments.all() : this.statements.listCollectionDocuments.all(collectionId);
    return rows.map(toDocument);
  }

  markDeleted(id: string, at: string): boolean {
    return this.statements.softDeleteDocument.run(at, id).changes === 1;
  }

  deleteDocument(id: string): boolean {
    return this.statements.deleteDocument.run(id).changes === 1;
  }

  beginSyncRun(trigger: string): number {
    if (trigger.trim() === "") throw new TypeError('a sync run needs a trigger, such as "webhook" or "reconcile"');
    return Number(this.statements.insertSyncRun.run(new Date().toISOString(), trigger).lastInsertRowid);
  }

  finishSyncRun(id: number, stats: SyncRunStats): void {
    const changed = this.statements.finishSyncRun.run(new Date().toISOString(), stats.docsWritten, stats.docsDeleted, stats.errors, id).changes;
    if (changed !== 1) throw new StoreError(`there is no sync run with id ${id}`);
  }

  latestSyncRun(): SyncRunRecord | undefined {
    const row = this.statements.selectLatestSyncRun.get();
    return row === null ? undefined : toSyncRun(row);
  }

  eventCounts(): EventCounts {
    const rows = this.statements.countEventsByOutcome.all();
    return {
      pending: rows.filter((row) => row.outcome === null).reduce((sum, row) => sum + row.total, 0),
      byOutcome: Object.fromEntries(
        rows.filter((row): row is { outcome: string; total: number } => row.outcome !== null).map((row) => [row.outcome, row.total]),
      ),
    };
  }

  docCounts(collectionId?: string): DocCounts {
    const row = collectionId === undefined ? this.statements.countAllDocuments.get() : this.statements.countCollectionDocuments.get(collectionId);
    if (row === null) throw new StoreError("the document count query returned no row");
    return { total: row.total, active: row.active, deleted: row.deleted };
  }

  targetBinding(key: string): TargetBinding | undefined {
    const row = this.statements.selectTargetBinding.get(key);
    return row === null ? undefined : toBinding(row);
  }

  bindTarget(binding: Omit<TargetBinding, "updatedAt">): void {
    this.statements.upsertTargetBinding.run(
      binding.key,
      binding.kind,
      binding.collectionRef,
      binding.documentRef,
      binding.collectionId,
      binding.documentId,
      new Date().toISOString(),
    );
  }

  transaction<T>(work: () => T): T {
    if (work.constructor.name === "AsyncFunction") throw new StoreError(ASYNC_WORK_MESSAGE);
    try {
      return this.connection.transaction(work);
    } catch (error) {
      if (error instanceof AsyncTransactionError) throw new StoreError(ASYNC_WORK_MESSAGE, { cause: error });
      throw error;
    }
  }

  close(): void {
    const db = this.handle;
    if (db === undefined) return;
    this.handle = undefined;
    try {
      if (this.file !== undefined) {
        db.query("PRAGMA wal_checkpoint(TRUNCATE)").get();
      }
    } finally {
      db.close();
    }
  }

  private get connection(): SqliteDatabase {
    if (this.handle === undefined) throw new StoreError(CLOSED_MESSAGE);
    return this.handle;
  }

  private get statements(): Statements {
    if (this.handle === undefined) throw new StoreError(CLOSED_MESSAGE);
    return this.prepared;
  }
}

function openDatabase(file: string): SqliteDatabase {
  try {
    return new SqliteDatabase(file);
  } catch (error) {
    throw new StoreError(`cannot open the database at ${file}`, { cause: error });
  }
}

// SQLite gives the WAL files the permissions of the database file, so the mode is fixed before opening.
// lstat does not follow a link, so a link is seen for what it is instead of for its target.
function ensurePrivateFile(file: string): void {
  try {
    ensurePrivateDir(path.dirname(file));
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) throw new StoreError(`the database file at ${file} is a symbolic link, which is not allowed`);
    if (existing === undefined || existing.isFile()) {
      if (existing === undefined) closeSync(openSync(file, CREATE_FLAGS, DB_FILE_MODE));
      if ((lstatSync(file).mode & LOOSE_MODE_MASK) !== 0) chmodSync(file, DB_FILE_MODE);
    }
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw new StoreError(`cannot create the database file at ${file}`, { cause: error });
  }
}

function prepare(db: SqliteDatabase): Statements {
  return {
    insertDelivery: db.query("INSERT OR IGNORE INTO webhook_events (id, received_at) VALUES (?, ?)"),
    upsertEvent: db.query(`
      INSERT INTO webhook_events (id, event, document_id, collection_id, received_at, outcome, error)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        event = excluded.event,
        document_id = excluded.document_id,
        collection_id = excluded.collection_id,
        received_at = webhook_events.received_at,
        outcome = excluded.outcome,
        error = excluded.error
    `),
    insertDocument: db.query(`
      INSERT INTO documents (${DOCUMENT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET
        collection_id = excluded.collection_id,
        url_id = excluded.url_id,
        title = excluded.title,
        local_path = excluded.local_path,
        content_hash = excluded.content_hash,
        revision = excluded.revision,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at,
        last_synced_at = excluded.last_synced_at
    `),
    selectDocument: db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE id = ?`),
    selectActiveDocument: db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE local_path = ? AND deleted_at IS NULL`),
    selectPathOwner: db.query<{ id: string }>(`SELECT id FROM documents WHERE local_path = ? AND deleted_at IS NULL AND id <> ?`),
    listAllDocuments: db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents ORDER BY local_path, id`),
    listCollectionDocuments: db.query<DocumentRow>(`SELECT ${DOCUMENT_COLUMNS} FROM documents WHERE collection_id = ? ORDER BY local_path, id`),
    softDeleteDocument: db.query("UPDATE documents SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL"),
    deleteDocument: db.query("DELETE FROM documents WHERE id = ?"),
    insertSyncRun: db.query('INSERT INTO sync_runs (started_at, "trigger") VALUES (?, ?)'),
    finishSyncRun: db.query("UPDATE sync_runs SET finished_at = ?, docs_written = ?, docs_deleted = ?, errors = ? WHERE id = ?"),
    selectLatestSyncRun: db.query<SyncRunRow>(`SELECT ${SYNC_RUN_COLUMNS} FROM sync_runs ORDER BY id DESC LIMIT 1`),
    countEventsByOutcome: db.query<OutcomeRow>("SELECT outcome, count(*) AS total FROM webhook_events GROUP BY outcome"),
    countAllDocuments: db.query<CountRow>(
      "SELECT count(*) AS total, coalesce(sum(deleted_at IS NULL), 0) AS active, coalesce(sum(deleted_at IS NOT NULL), 0) AS deleted FROM documents",
    ),
    countCollectionDocuments: db.query<CountRow>(
      "SELECT count(*) AS total, coalesce(sum(deleted_at IS NULL), 0) AS active, coalesce(sum(deleted_at IS NOT NULL), 0) AS deleted FROM documents WHERE collection_id = ?",
    ),
    selectTargetBinding: db.query<BindingRow>(
      "SELECT target_key, kind, collection_ref, document_ref, collection_id, document_id, updated_at FROM target_bindings WHERE target_key = ?",
    ),
    upsertTargetBinding: db.query(`
      INSERT INTO target_bindings (target_key, kind, collection_ref, document_ref, collection_id, document_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (target_key) DO UPDATE SET
        kind = excluded.kind,
        collection_ref = excluded.collection_ref,
        document_ref = excluded.document_ref,
        collection_id = excluded.collection_id,
        document_id = excluded.document_id,
        updated_at = excluded.updated_at
    `),
  };
}

function toBinding(row: BindingRow): TargetBinding {
  return {
    key: row.target_key,
    kind: row.kind,
    collectionRef: row.collection_ref,
    documentRef: row.document_ref,
    collectionId: row.collection_id,
    documentId: row.document_id,
    updatedAt: row.updated_at,
  };
}

export function toSyncRun(row: SyncRunRow): SyncRunRecord {
  return {
    id: row.id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    trigger: row.trigger,
    docsWritten: row.docs_written,
    docsDeleted: row.docs_deleted,
    errors: row.errors,
  };
}

function toDocument(row: DocumentRow): DocumentRecord {
  return {
    id: row.id,
    collectionId: row.collection_id,
    urlId: row.url_id,
    title: row.title,
    localPath: row.local_path,
    contentHash: row.content_hash,
    revision: row.revision,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
    lastSyncedAt: row.last_synced_at,
  };
}
