import { readFileSync } from "node:fs";
import { z } from "zod";
import { isProcessRunning } from "../platform/process";

// How often the app says it is alive (HEARTBEAT_INTERVAL_MS in status.ts), and after which
// silence it counts as hung. The menu bar helper judges the same age.
export const HEARTBEAT_STALE_AFTER_MS = 60_000;

const text = z.string().optional().catch(undefined);
const count = z.number().int().nonnegative().optional().catch(undefined);
const nullableText = z
  .string()
  .nullable()
  .optional()
  .catch(undefined);

// A lenient read of status.json: a file from an older version, or one with a value of the wrong
// type, still yields what it can. Unknown fields are ignored.
export const StatusSnapshotSchema = z.object({
  app: text,
  version: text,
  state: z.enum(["starting", "running", "stopped"]).optional().catch(undefined),
  pid: count,
  startedAt: nullableText,
  heartbeatAt: nullableText,
  lastSyncAt: nullableText,
  lastSync: z
    .object({
      trigger: text,
      at: text,
      docsWritten: count,
      docsDeleted: count,
      docsUnconfirmed: count,
      errors: count,
    })
    .nullable()
    .optional()
    .catch(undefined),
  docs: count,
  collections: count,
  syncRoot: text,
  server: nullableText,
  logFile: nullableText,
  configFile: nullableText,
  configSha: nullableText,
  configLoadedAt: nullableText,
  // A file from before the flag existed says nothing; undefined counts as false.
  restartPending: z.boolean().optional().catch(undefined),
});

export type StatusSnapshot = z.output<typeof StatusSnapshotSchema>;

export type SnapshotRead =
  | { readonly kind: "read"; readonly snapshot: StatusSnapshot }
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" };

export function readStatusSnapshot(file: string): SnapshotRead {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { kind: "missing" };
  }
  try {
    return { kind: "read", snapshot: StatusSnapshotSchema.parse(JSON.parse(raw)) };
  } catch {
    return { kind: "unreadable" };
  }
}

export function moment(value: string | null | undefined): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export function describeAge(from: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - from) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds} s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} m ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

export function describeSpan(from: number, to: number): string {
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} h ${minutes % 60} m` : `${Math.floor(hours / 24)} d`;
}

export type Health =
  | { readonly kind: "running" | "starting"; readonly pid: number }
  | { readonly kind: "stopped" }
  | { readonly kind: "error"; readonly reason: "gone" | "stale" | "no-pid"; readonly pid: number | undefined }
  | { readonly kind: "unknown" };

// What the status file claims, checked against the system: a process that says it runs must be
// alive, and one that runs must have reported recently.
export function healthOf(snapshot: StatusSnapshot | undefined, now: number, alive: (pid: number) => boolean = isProcessRunning): Health {
  if (snapshot === undefined) return { kind: "unknown" };
  if (snapshot.state === "stopped") return { kind: "stopped" };
  if (snapshot.pid === undefined) return { kind: "error", reason: "no-pid", pid: undefined };
  if (!alive(snapshot.pid)) return { kind: "error", reason: "gone", pid: snapshot.pid };
  if (snapshot.state === "starting") return { kind: "starting", pid: snapshot.pid };
  const heartbeat = moment(snapshot.heartbeatAt);
  if (heartbeat === undefined) return { kind: "running", pid: snapshot.pid };
  if (now - heartbeat > HEARTBEAT_STALE_AFTER_MS) return { kind: "error", reason: "stale", pid: snapshot.pid };
  return { kind: "running", pid: snapshot.pid };
}

export function describeHealth(health: Health): string {
  switch (health.kind) {
    case "running":
      return "running";
    case "starting":
      return "starting";
    case "stopped":
      return "stopped";
    case "error":
      return "error";
    case "unknown":
      return "unknown";
  }
}
