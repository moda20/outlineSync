import type { SqliteDatabase } from "./driver";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MigrationError";
  }
}

const MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )
`;

// "trigger" is an SQL keyword, so the column is quoted wherever it is used.
// The path index is partial: a soft-deleted document keeps its path as a record of what was
// there, and must not block a new document from taking the same file name.
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "documents, webhook events and sync runs",
    sql: `
      CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        collection_id TEXT NOT NULL,
        url_id TEXT,
        title TEXT NOT NULL,
        local_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        revision INTEGER NOT NULL,
        updated_at TEXT,
        deleted_at TEXT,
        last_synced_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX documents_active_path_idx ON documents (local_path) WHERE deleted_at IS NULL;
      CREATE INDEX documents_collection_idx ON documents (collection_id);

      CREATE TABLE webhook_events (
        id TEXT PRIMARY KEY,
        event TEXT,
        document_id TEXT,
        collection_id TEXT,
        received_at TEXT,
        outcome TEXT,
        error TEXT
      );
      CREATE INDEX webhook_events_received_at_idx ON webhook_events (received_at);
      -- Deliveries older than 30 days are removed when a new row arrives, so the table stays bounded.
      CREATE TRIGGER webhook_events_retention
      AFTER INSERT ON webhook_events
      BEGIN
        DELETE FROM webhook_events
        WHERE received_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 days');
      END;

      CREATE TABLE sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        "trigger" TEXT NOT NULL,
        docs_written INTEGER NOT NULL DEFAULT 0,
        docs_deleted INTEGER NOT NULL DEFAULT 0,
        errors INTEGER NOT NULL DEFAULT 0
      );
    `,
  },
  {
    version: 2,
    name: "resolved targets",
    // One row per target of the config, keyed by what the config says, so a target named by a
    // title keeps its document after a rename and a restart.
    sql: `
      CREATE TABLE target_bindings (
        target_key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        collection_ref TEXT NOT NULL,
        document_ref TEXT,
        collection_id TEXT NOT NULL,
        document_id TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
];

// Each migration runs in its own transaction, so a failure leaves no half-built table behind
// and the version number stays where it was.
export function migrate(db: SqliteDatabase, migrations: readonly Migration[] = MIGRATIONS): number {
  for (const [index, migration] of migrations.entries()) {
    if (migration.version !== index + 1) throw new MigrationError("migrations must be numbered 1, 2, 3 ... without gaps");
  }
  db.exec(MIGRATIONS_TABLE);
  const current = appliedVersion(db);
  const newest = newestVersion(migrations);
  if (current > newest) {
    throw new MigrationError(`the database is at schema version ${current}, but this version of the app only knows versions up to ${newest}`);
  }
  for (const { version, sql } of migrations) {
    if (version <= current) continue;
    db.transaction(() => {
      db.exec(sql);
      db.query("INSERT INTO schema_migrations (version) VALUES (?)").run(version);
    });
  }
  return appliedVersion(db);
}

export function newestVersion(migrations: readonly Migration[] = MIGRATIONS): number {
  return migrations.at(-1)?.version ?? 0;
}

function appliedVersion(db: SqliteDatabase): number {
  const row = db.query<{ version: number | null }>("SELECT max(version) AS version FROM schema_migrations").get();
  return row?.version ?? 0;
}
