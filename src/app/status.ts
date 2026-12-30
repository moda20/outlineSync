import path from "node:path";
import { scrubText } from "../logging/scrub";
import { atomicWrite } from "../sync/files";
import type { RunReport } from "../sync/report";
import { APP_VERSION } from "../version";

export const STATUS_FILE_NAME = "status.json";
export const SAFE_CONFIG_FILE_NAME = "config.safe.json";
// How often a running app says it is alive, for a helper that watches the status file.
export const HEARTBEAT_INTERVAL_MS = 15_000;

type StatusState = "starting" | "running" | "stopped";

export interface LastSync {
  readonly trigger: string;
  readonly at: string;
  readonly docsWritten: number;
  readonly docsDeleted: number;
  // Documents Outline did not confirm as gone, so their files were kept.
  readonly docsUnconfirmed: number;
  readonly errors: number;
}

export interface Status {
  readonly app: string;
  readonly version: string;
  state: StatusState;
  pid: number;
  startedAt: string | null;
  // Written at a steady beat while the app runs, so that a helper can tell a live process from one that hung.
  heartbeatAt: string | null;
  lastSyncAt: string | null;
  lastSync: LastSync | null;
  docs: number;
  collections: number;
  readonly syncRoot: string;
  server: string | null;
  // Where the log is written; null when it goes to standard output.
  readonly logFile: string | null;
  // The config file the app applied, and which version of it: a helper compares the sha with the
  // file on disk to say whether the running app is behind it. Null when it knows none.
  configFile: string | null;
  configSha: string | null;
  configLoadedAt: string | null;
  // True after a reload that left restart-only fields unapplied: the file's sha alone no longer
  // says the running app and the file agree, so a helper must not call the config current.
  restartPending: boolean;
}

// The status file lives next to the database, which is the platform's data folder unless the config says otherwise.
export function statusPathFor(sqlitePath: string): string {
  return path.join(path.dirname(sqlitePath), STATUS_FILE_NAME);
}

// The masked config for a menu bar helper lives next to it.
export function safeConfigPathFor(sqlitePath: string): string {
  return path.join(path.dirname(sqlitePath), SAFE_CONFIG_FILE_NAME);
}

// What a helper may show of the config: what `config show --json` prints, and never a secret.
export function writeSafeConfig(path: string, masked: Record<string, unknown>): void {
  atomicWrite(path, `${scrubText(JSON.stringify(masked, null, 2))}\n`);
}

// What a menu bar helper may read: where things are and how the last sync went. Never a secret, a
// document title or the address of the Outline instance.
export class StatusFile {
  readonly path: string;
  private current: Status;

  constructor(path: string, syncRoot: string, logFile: string | null) {
    this.path = path;
    this.current = {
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
      syncRoot,
      server: null,
      logFile,
      configFile: null,
      configSha: null,
      configLoadedAt: null,
      restartPending: false,
    };
  }

  update(patch: Partial<Omit<Status, "app" | "version" | "syncRoot" | "logFile">>): void {
    this.current = { ...this.current, ...patch };
    atomicWrite(this.path, `${scrubText(JSON.stringify(this.current, null, 2))}\n`);
  }

  get value(): Status {
    return this.current;
  }
}

export function syncFinished(report: RunReport, docs: number, collections: number): Partial<Status> {
  return {
    lastSyncAt: report.finishedAt,
    lastSync: {
      trigger: report.trigger,
      at: report.finishedAt,
      docsWritten: report.docsWritten,
      docsDeleted: report.docsDeleted,
      docsUnconfirmed: report.targets.reduce((sum, target) => sum + target.unconfirmed, 0),
      errors: report.errors,
    },
    docs,
    collections,
  };
}
