import { createHash, randomBytes } from "node:crypto";
import { closeSync, type Dirent, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";
import { escapesRoot } from "../config/schema";
import { isProcessRunning } from "../platform/process";
import { LinkedDirectoryError, UnsafePathError } from "./errors";

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
// What a write leaves behind when the process dies between its temporary file and the rename.
const TEMPORARY_FILE = /^\.(\d+)\.[0-9a-f]{12}\.tmp$/u;

type FileState = { readonly kind: "missing" } | { readonly kind: "content"; readonly hash: string } | { readonly kind: "unreadable" };
const MISSING: FileState = { kind: "missing" };
const UNREADABLE: FileState = { kind: "unreadable" };

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? undefined) : undefined;
}

// Where the sync folder really is. The folder itself may be a link, to another disk for instance;
// that is resolved here, once, and every path check starts from the real folder.
export function resolveSyncRoot(rootDir: string): string {
  let existing = path.resolve(rootDir);
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(realpathSync(existing), ...missing);
    } catch (error) {
      // Nothing is there yet: the first write creates the rest of the path.
      if (errorCode(error) !== "ENOENT" && errorCode(error) !== "ENOTDIR") throw error;
    }
    const parent = path.dirname(existing);
    if (parent === existing) return path.resolve(rootDir);
    missing.unshift(path.basename(existing));
    existing = parent;
  }
}

// Both are called again for every write and removal, with the path as it is stored, not as it was computed.
export function fileInside(rootDir: string, relative: string): string {
  const root = path.resolve(rootDir);
  const resolved = resolveWithin(rootDir, relative);
  // A file is never the sync folder itself, which is what "a/.." and "./." come to.
  if (resolved === root) throw new UnsafePathError(relative);
  refuseLinkedFolders(root, resolved, relative);
  return resolved;
}

export function dirInside(rootDir: string, relative: string): string {
  return resolveWithin(rootDir, relative);
}

function resolveWithin(rootDir: string, relative: string): string {
  if (relative.includes("\0") || escapesRoot(rootDir, relative)) throw new UnsafePathError(relative);
  return path.resolve(rootDir, ...relative.split("/"));
}

// A link at a folder on the way to a file sends the write, or the removal, wherever it points. A
// link at the file itself is harmless: the rename replaces it and unlink removes the link alone.
function refuseLinkedFolders(root: string, file: string, relative: string): void {
  let folder = root;
  for (const part of path.relative(root, path.dirname(file)).split(path.sep)) {
    if (part === "") continue;
    folder = path.join(folder, part);
    const entry = lstatSync(folder, { throwIfNoEntry: false });
    // Nothing below a folder that is not there yet can be a link.
    if (entry === undefined) return;
    if (entry.isSymbolicLink()) throw new LinkedDirectoryError(relative, folder);
  }
}

// The links to folders inside the sync root, as paths relative to it. Links are never followed,
// and the root itself may be one.
export function linkedFoldersInside(rootDir: string): string[] {
  const linked: string[] = [];
  const walk = (folder: string, prefix: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        if (linksToFolder(full)) linked.push(relative);
      } else if (entry.isDirectory()) walk(full, relative);
    }
  };
  const root = resolveSyncRoot(rootDir);
  walk(root, "");
  return linked.sort();
}

// A link to a file is left out of the report: the engine replaces such a link and never follows it.
function linksToFolder(link: string): boolean {
  try {
    return !statSync(link).isFile();
  } catch {
    return true;
  }
}

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

// A reader sees the old file or the new one, never a half-written one: the content is written next to
// the target, flushed, and then renamed over it in one step.
export function atomicWrite(file: string, data: string | Uint8Array): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  const temporary = path.join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  let handle: number | undefined;
  try {
    handle = openSync(temporary, "wx", FILE_MODE);
    writeFully(handle, bytes);
    fsyncSync(handle);
    closeSync(handle);
    handle = undefined;
    renameSync(temporary, file);
  } catch (error) {
    if (handle !== undefined) closeSync(handle);
    try {
      unlinkSync(temporary);
    } catch {
      // nothing was created, or it is already gone
    }
    throw error;
  }
  syncDirectory(dir);
}

export function inspectFile(file: string): FileState {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (entry === undefined) return MISSING;
  if (!entry.isFile() && !entry.isSymbolicLink()) return UNREADABLE;
  try {
    return { kind: "content", hash: sha256(readFileSync(file)) };
  } catch {
    return UNREADABLE;
  }
}

export function removeFile(file: string): void {
  try {
    unlinkSync(file);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

export function renameEntry(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

// Only an empty folder goes, so a file of the user's own keeps its folder. Failing to remove it
// costs nothing, so the reason is not carried any further.
export function removeDirIfEmpty(dir: string): boolean {
  try {
    rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

// Only the copy that holds the lock calls this, before it writes anything. The temporary file of a
// process that is still running is left alone. A link is neither followed nor removed.
export function removeStaleTemporaryFiles(rootDir: string): number {
  let removed = 0;
  const walk = (folder: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const match = TEMPORARY_FILE.exec(entry.name);
      if (entry.isDirectory()) walk(path.join(folder, entry.name));
      else if (entry.isFile() && match !== null && !isProcessRunning(Number(match[1]))) {
        try {
          unlinkSync(path.join(folder, entry.name));
          removed += 1;
        } catch {
          // gone already, or not ours to remove
        }
      }
    }
  };
  walk(path.resolve(rootDir));
  return removed;
}

function writeFully(handle: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) offset += writeSync(handle, data, offset, data.length - offset);
}

function syncDirectory(dir: string): void {
  let handle: number | undefined;
  try {
    handle = openSync(dir, "r");
    fsyncSync(handle);
  } catch {
    // not supported by every file system; the rename itself is already complete
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}
