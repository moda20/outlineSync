import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "../platform/paths";
import { isProcessRunning } from "../platform/process";
import { errorCode } from "../sync/files";

const LOCK_FILE_NAME = "outline-sync.lock";
const ATTEMPTS = 4;
const LOCK_MODE = 0o600;

export class AlreadyRunningError extends Error {
  readonly pid: number | undefined;

  constructor(pid: number | undefined, file: string) {
    super(
      pid === undefined
        ? `another copy of this app holds ${file}, but its process number cannot be read; remove that file if no copy is running`
        : `another copy of this app is already running (process ${pid}); stop it first, or remove ${file} if that process is not outlineSync`,
    );
    this.name = "AlreadyRunningError";
    this.pid = pid;
  }
}

export class LockError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LockError";
  }
}

export interface InstanceLock {
  readonly path: string;
  release(): void;
}

export function lockPathFor(sqlitePath: string): string {
  return path.join(path.dirname(sqlitePath), LOCK_FILE_NAME);
}

// The lock is a complete file, linked into place in one step, so no reader ever sees it half
// written. A lock whose process is gone is claimed by moving it aside, which only one starter
// can do: the others find nothing to move and start over against the winner's lock. A claim
// answers for what it moves: the path is re-read against the process number the caller judged
// stale, what the move finds is compared with that number again, and a lock that no longer
// matches it, or that names a live process, is linked back by a link that only takes an empty
// path, so a restore never overwrites whoever owns the path by then; a displaced record that
// finds the path taken yields to it.
export function acquireLock(file: string): InstanceLock {
  ensurePrivateDir(path.dirname(file));
  let last: string | undefined;
  let linked = false;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const outcome = link(file);
    if (outcome === "acquired") {
      linked = true;
      // Read back: a starter that claimed a stale lock at the same instant may have moved this one aside.
      if (readPid(file) === process.pid) return { path: file, release: () => release(file) };
      last = "EEXIST";
      continue;
    }
    if (outcome !== "held") {
      last = outcome;
      break;
    }
    if (lstatSync(file, { throwIfNoEntry: false })?.isDirectory() === true) {
      last = "EEXIST";
      break;
    }
    const pid = readPid(file);
    // The lock this process linked a moment ago, which another starter moved aside and put back
    // before the read-back: it is this process's own, not a second copy of it.
    if (pid === process.pid && linked) return { path: file, release: () => release(file) };
    if (pid !== undefined && isProcessRunning(pid)) throw new AlreadyRunningError(pid, file);
    if (pid === undefined && lstatSync(file, { throwIfNoEntry: false }) === undefined) {
      // Gone between the two reads, a cheap early-out: the next attempt links whatever the
      // starter that freed the path leaves behind.
      last = "gone";
      continue;
    }
    const claimed = claimStaleLock(file, pid);
    if (claimed instanceof AlreadyRunningError) throw claimed;
    if (claimed === "claimed") attempt--; // a claim that freed the path spends no attempt
    last = claimed;
  }
  throw new LockError(`cannot create the lock file ${file}${last === undefined ? "" : ` (${last})`}`);
}

function link(file: string): "acquired" | "held" | string {
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  let handle: number | undefined;
  try {
    handle = openSync(temporary, "wx", LOCK_MODE);
    writeSync(handle, `${process.pid}\n`);
    fsyncSync(handle);
    closeSync(handle);
    handle = undefined;
    linkSync(temporary, file);
    return "acquired";
  } catch (error) {
    const code = errorCode(error);
    return code === "EEXIST" ? "held" : (code ?? "unknown error");
  } finally {
    if (handle !== undefined) closeSync(handle);
    try {
      unlinkSync(temporary);
    } catch {
      // it was never created, or it is already gone
    }
  }
}

// The takeover step. The path is re-read against the process number the caller judged stale:
// one that already changed, or has nothing left to move, ends the claim before it starts. What
// the move finds is settled by settleMoved. Called without a number, the claim judges nothing
// and moves nothing that names a process.
export function claimStaleLock(file: string, stalePid: number | undefined): "claimed" | "gone" | "retry" | string | AlreadyRunningError {
  // The aside name is settled before the last look, so nothing but the comparison stands between
  // the look and the move.
  const aside = `${file}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  const current = readPid(file);
  if (current !== stalePid) return current === undefined ? "gone" : "retry";
  try {
    renameSync(file, aside);
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" ? "gone" : (code ?? "unknown error");
  }
  return settleMoved(aside, file, readPid(aside), stalePid);
}

// The judgement on what a claim moved: a record that names a live process, or that differs from
// the number the caller judged stale, was never stale evidence, and goes back by a link that
// only takes an empty path. A record that cannot go back stays aside rather than vanish when it
// names a live process, and a dead one is removed with the failure named. The record that
// matches the evidence and is dead is the claim's own: removed, and the path is free.
export function settleMoved(aside: string, file: string, moved: number | undefined, judged: number | undefined): "claimed" | "retry" | string | AlreadyRunningError {
  if (moved !== undefined && isProcessRunning(moved)) {
    const back = putBack(aside, file);
    if (back === "occupied") return "retry";
    if (back !== "restored") return back;
    return new AlreadyRunningError(moved, file);
  }
  if (judged !== undefined && moved !== judged) {
    const back = putBack(aside, file);
    if (back === "occupied") return "retry";
    if (back !== "restored") {
      remove(aside);
      return back;
    }
    return "retry";
  }
  remove(aside);
  return "claimed";
}

// A moved lock goes back the way locks arrive, by a link that only takes an empty path. When the
// path has an owner by then, the moved record is the leftover, and goes.
function putBack(aside: string, file: string): "restored" | "occupied" | string {
  try {
    linkSync(aside, file);
  } catch (error) {
    const code = errorCode(error);
    if (code !== "EEXIST") return code ?? "unknown error";
    // The lock at the path supersedes the moved record, so the record is the leftover now.
    remove(aside);
    return "occupied";
  }
  try {
    unlinkSync(aside);
  } catch {
    // it is already gone: the record lives at the path
  }
  return "restored";
}

function release(file: string): void {
  // Only our own lock is removed; a copy that took a stale one over keeps its own.
  if (readPid(file) !== process.pid) return;
  remove(file);
}

function remove(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // a folder in its place, or gone already: the next attempt reports it
  }
}

function readPid(file: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  const pid = Number(text.trim());
  // Process 0 means "every process in the group" to the system, so it is never a lock holder.
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}
