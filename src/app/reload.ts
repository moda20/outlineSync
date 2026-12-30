import fs from "node:fs";
import type { LoadedConfig } from "../config/loader";
import { errorCode, sha256 } from "../sync/files";
import { healthOf, readStatusSnapshot } from "./health";
import { statusPathFor } from "./status";
import type { CommandOutput } from "./run";

// How often the command looks at the status file while it waits for the daemon to answer.
export const RELOAD_POLL_MS = 250;
// How long the daemon has to confirm the reload before the command gives up on it. A reload can
// spend the engine drain's 8 s grace before it even answers, so the wait holds headroom beyond
// that worst case.
export const RELOAD_WAIT_MS = 15_000;

const NO_DAEMON = 'outline-sync: no running daemon for this config; a one-shot "outline-sync sync" picks the file up on its own\n';

export interface ReloadOptions {
  // How the daemon is signalled; replaced by tests. The default is the real process signal.
  readonly signal?: ((pid: number, signal: NodeJS.Signals) => void) | undefined;
}

// Tells a running daemon to re-read the config file it was started from, and waits for it to say
// which config it now runs. It never takes the daemon's lock: it only reads what the daemon writes.
export async function runReload(loaded: LoadedConfig, io: CommandOutput, options: ReloadOptions = {}): Promise<number> {
  const { config, configPath } = loaded;
  const statusFile = statusPathFor(config.storage.sqlitePath);
  const read = readStatusSnapshot(statusFile);
  const snapshot = read.kind === "read" ? read.snapshot : undefined;
  const health = healthOf(snapshot, Date.now());
  if (health.kind !== "running" && health.kind !== "starting") {
    io.err(NO_DAEMON);
    return 1;
  }
  const pid = health.pid;
  // A daemon from before the config fingerprint existed names neither field. It has no SIGHUP
  // handler, so signalling it would kill it by the signal's default disposition.
  if (snapshot?.configFile === undefined && snapshot?.configSha === undefined) {
    io.err("outline-sync: the running daemon is from an older version and cannot reload; restart it instead\n");
    return 1;
  }
  // A second file over the same database: signalling would make the daemon re-read its own file
  // and answer about that one, so the command refuses instead.
  const configFile = snapshot?.configFile ?? null;
  if (configFile !== null && configFile !== configPath) {
    io.err(`outline-sync: the daemon runs the config from ${configFile}, not ${configPath}; reload that file, or restart the daemon with this one\n`);
    return 1;
  }
  let fileSha: string;
  try {
    fileSha = sha256(fs.readFileSync(configPath));
  } catch {
    io.err(`outline-sync: the config file ${configPath} could not be read\n`);
    return 1;
  }
  // A matching sha alone is not current: a hybrid reload left restart-only fields unapplied, and
  // another reload can finish the job, so the signal is sent anyway.
  if (snapshot?.configSha === fileSha && snapshot?.restartPending !== true) {
    io.out("already current; the daemon runs this config\n");
    return 0;
  }
  const loadedAtBefore = snapshot?.configLoadedAt ?? null;
  const signal = options.signal ?? ((target: number, name: NodeJS.Signals) => process.kill(target, name));
  try {
    signal(pid, "SIGHUP");
  } catch (error) {
    return refused(io, error, pid);
  }
  const deadline = Date.now() + RELOAD_WAIT_MS;
  for (;;) {
    await delay(RELOAD_POLL_MS);
    const current = readStatusSnapshot(statusFile);
    if (current.kind === "read") {
      if (current.snapshot.configSha === fileSha && current.snapshot.restartPending !== true) {
        io.out(`reloaded; the daemon now runs the config from ${configPath}\n`);
        return 0;
      }
      if (current.snapshot.configLoadedAt !== loadedAtBefore) {
        io.out("reloaded; some fields need a restart — the daemon's log lists them\n");
        return 0;
      }
    }
    if (Date.now() >= deadline) break;
  }
  io.err(`outline-sync: the daemon did not confirm the reload within ${RELOAD_WAIT_MS / 1000} s; its log may say why ("outline-sync status" shows the log path)\n`);
  return 1;
}

function refused(io: CommandOutput, error: unknown, pid: number): number {
  const code = errorCode(error);
  if (code === "EPERM") {
    io.err(`outline-sync: the daemon runs as another user; send SIGHUP to process ${pid} yourself\n`);
    return 1;
  }
  if (code === "ESRCH") {
    io.err("outline-sync: the daemon stopped while the reload was sent\n");
    return 1;
  }
  throw error;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
