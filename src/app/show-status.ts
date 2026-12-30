import fs from "node:fs";
import type { LoadedConfig } from "../config/loader";
import { logTarget } from "../logging/logger";
import { scrubText } from "../logging/scrub";
import { sha256 } from "../sync/files";
import { StoreReader, type RecentEvent } from "../store/reader";
import { StoreError } from "../store/store";
import type { CommandOutput } from "./run";
import { statusPathFor } from "./status";
import { describeAge, describeHealth, describeSpan, healthOf, moment, readStatusSnapshot, type Health, type StatusSnapshot } from "./health";

const EVENT_ROWS = 10;

export interface StatusOptions {
  readonly now?: () => number;
  readonly alive?: (pid: number) => boolean;
  readonly openReader?: (file: string) => Reader;
}

// What the status command needs from the store.
export interface Reader {
  schemaVersion(): number | undefined;
  documentsByCollection(): { readonly collectionId: string; readonly active: number; readonly deleted: number }[];
  recentEvents(limit: number): RecentEvent[];
  collectionRefs(): ReadonlyMap<string, string>;
  close(): void;
}

const openReader = (file: string): Reader => new StoreReader(file);
const NO_DATABASE = "there is no database";

// What became of the store: opened; not there; or there but not readable, with the reason.
type StoreView = { readonly kind: "open"; readonly reader: Reader } | { readonly kind: "none" } | { readonly kind: "unreadable"; readonly reason: string };

// Reads what the app left behind and prints it. Nothing is asked from Outline and nothing is
// written, so it is safe while the app runs.
export function runStatus(loaded: LoadedConfig, io: CommandOutput, options: StatusOptions = {}): number {
  const { config } = loaded;
  const open = options.openReader ?? openReader;
  const now = (options.now ?? Date.now)();
  const statusFile = statusPathFor(config.storage.sqlitePath);
  const read = readStatusSnapshot(statusFile);
  const snapshot = read.kind === "read" ? read.snapshot : undefined;
  let store: StoreView = { kind: "none" };
  try {
    try {
      store = { kind: "open", reader: open(config.storage.sqlitePath) };
    } catch (error) {
      // A file that is there but is no store of this app is reported as a note, with what the status file still says.
      if (!(error instanceof StoreError && error.message.startsWith(NO_DATABASE))) store = { kind: "unreadable", reason: reasonOf(error) };
    }
    if (store.kind === "none" && read.kind === "missing") {
      io.err(`outline-sync: nothing to show yet: there is no status file at ${statusFile} and no database at ${config.storage.sqlitePath}; run "outline-sync sync" or "start" first\n`);
      return 1;
    }
    let text: string;
    try {
      text = render(loaded, read, snapshot, store, now, options.alive);
    } catch (error) {
      if (store.kind !== "open" || !(error instanceof StoreError)) throw error;
      store = { kind: "unreadable", reason: reasonOf(error) };
      text = render(loaded, read, snapshot, store, now, options.alive);
    }
    io.out(`${text}\n`);
    return store.kind === "unreadable" ? 1 : 0;
  } finally {
    if (store.kind === "open") store.reader.close();
  }
}

// SQLite's own words are kept where there are any: they name a state of the file, never its content.
function reasonOf(error: unknown): string {
  const failure = error instanceof Error ? error : undefined;
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  const message = failure?.message ?? String(error);
  return cause instanceof Error && cause.message !== "" && !message.includes(cause.message) ? `${message} (${cause.message})` : message;
}

function render(loaded: LoadedConfig, read: ReturnType<typeof readStatusSnapshot>, snapshot: StatusSnapshot | undefined, store: StoreView, now: number, alive: ((pid: number) => boolean) | undefined): string {
  const { config } = loaded;
  const health = healthOf(snapshot, now, alive);
  const lines = [`outline-sync ${describeHealth(health)}`];
  const head: string[] = [];
  if (snapshot?.version !== undefined) head.push(`version ${snapshot.version}`);
  if (health.kind === "running" || health.kind === "starting") {
    head.push(`process ${health.pid}`);
    const started = moment(snapshot?.startedAt);
    if (started !== undefined) head.push(`up ${describeSpan(started, now)}`);
  }
  if (health.kind === "error") {
    head.push(
      health.pid === undefined
        ? "the status file names no process"
        : health.reason === "gone"
          ? `process ${health.pid} is gone, so it crashed or was killed`
          : `process ${health.pid} is alive but last reported ${describeAge(moment(snapshot?.heartbeatAt) ?? now, now)}; it may be hung`,
    );
  }
  if (head.length > 0) lines.push(`  ${head.join(", ")}`);
  lines.push(...body(snapshot, store, now, config.sync.rootDir, configLine(health, snapshot, loaded.configPath)));
  lines.push(...paths(config.storage.sqlitePath, logTarget(config.log)));
  if (read.kind === "unreadable") lines.push("  note       the status file could not be read; the lines above come from the database");
  if (read.kind === "missing") lines.push("  note       there is no status file yet; the lines above come from the database");
  if (store.kind === "none" && read.kind === "read") lines.push(`  note       there is no database at ${config.storage.sqlitePath} yet, so no documents or webhooks are tracked`);
  if (store.kind === "unreadable") lines.push(`  note       ${store.reason}; run "outline-sync doctor" for details`);
  return scrubText(lines.join("\n"));
}

// Whether the running app still runs the config this command was pointed at. Nothing can be said
// for an app that is not running, and a status file from before the fingerprint existed says
// nothing either, so the line is left out there. A reload that left restart-only fields unapplied
// keeps the file from counting as current even when its sha matches: the daemon runs parts of a
// newer config until the next reload or a restart.
function configLine(health: Health, snapshot: StatusSnapshot | undefined, configPath: string): string | undefined {
  if (health.kind !== "running" && health.kind !== "starting") return `  config     ${configPath}`;
  const applied = snapshot?.configSha ?? undefined;
  const configFile = snapshot?.configFile ?? undefined;
  if (configFile === undefined || applied === undefined) return undefined;
  if (configFile !== configPath) return `  config     the daemon runs ${configFile}, not ${configPath}`;
  let sha: string | undefined;
  try {
    sha = sha256(fs.readFileSync(configPath));
  } catch {
    return `  config     ${configPath} could not be read`;
  }
  return sha === applied && snapshot?.restartPending !== true
    ? `  config     current (${configPath})`
    : `  config     changed since the daemon fully applied it — run "outline-sync reload"; fields that cannot apply live need a restart`;
}

function body(snapshot: StatusSnapshot | undefined, store: StoreView, now: number, syncRoot: string, config: string | undefined): string[] {
  const lines: string[] = [];
  const heartbeat = moment(snapshot?.heartbeatAt);
  if (healthLine(snapshot) && heartbeat !== undefined) lines.push(`  heartbeat  ${describeAge(heartbeat, now)}`);
  const last = snapshot?.lastSync;
  if (last?.at !== undefined) {
    const at = moment(last.at);
    const counts = [
      `${last.docsWritten ?? 0} written`,
      `${last.docsDeleted ?? 0} deleted`,
      `${last.docsUnconfirmed ?? 0} unconfirmed`,
      `${last.errors ?? 0} errors`,
    ].join(", ");
    lines.push(`  last sync  ${last.at}${at === undefined ? "" : ` (${describeAge(at, now)})`}, by ${last.trigger ?? "unknown"}: ${counts}`);
  } else lines.push("  last sync  none recorded");
  if (store.kind !== "open") {
    // Nothing is known about the documents of a store that is not there or not readable.
    if (store.kind === "none") lines.push("  documents  0 tracked in 0 collections", "  webhooks   last 0 deliveries");
    lines.push(`  sync root  ${syncRoot}`);
    if (config !== undefined) lines.push(config);
    return lines;
  }
  const reader = store.reader;
  const rows = reader.documentsByCollection();
  const refs = collectionNames(reader);
  const tracked = rows.reduce((sum, row) => sum + row.active, 0);
  lines.push(`  documents  ${tracked} tracked in ${rows.length} collection${rows.length === 1 ? "" : "s"}`);
  for (const row of rows) lines.push(`    ${nameOf(refs, row.collectionId)}  ${row.active} active${row.deleted > 0 ? `, ${row.deleted} deleted` : ""}`);
  const events = reader.recentEvents(EVENT_ROWS);
  lines.push(`  webhooks   last ${events.length} deliver${events.length === 1 ? "y" : "ies"}`);
  for (const event of events) {
    lines.push(`    ${event.receivedAt ?? "-"}  ${event.event ?? "-"}  ${event.outcome ?? "pending"}`);
  }
  lines.push(`  sync root  ${syncRoot}`);
  if (config !== undefined) lines.push(config);
  return lines;
}

function healthLine(snapshot: StatusSnapshot | undefined): boolean {
  return snapshot !== undefined && snapshot.state !== "stopped";
}

function collectionNames(reader: Reader | undefined): ReadonlyMap<string, string> {
  if (reader === undefined) return new Map();
  try {
    return reader.collectionRefs();
  } catch {
    // a store from before schema version 2 keeps no names
    return new Map();
  }
}

function nameOf(refs: ReadonlyMap<string, string>, id: string): string {
  return refs.get(id) ?? id;
}

function paths(sqlitePath: string, logFile: string | null): string[] {
  return [`  database   ${sqlitePath}`, `  log        ${logFile ?? "standard output"}`];
}
