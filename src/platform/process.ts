import { lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { errorCode } from "../sync/files";

// Whether a process with this number exists, whoever owns it. Process 0 means "the whole group"
// to the system, so it is never asked about.
export function isProcessRunning(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

// An installed "outline-sync" command is a symlink to the bundle; a service manager should run the
// file behind it.
export function realEntry(): string {
  const candidate = path.resolve(process.argv[1] ?? "");
  try {
    return lstatSync(candidate).isSymbolicLink() ? realpathSync(candidate) : candidate;
  } catch {
    return candidate;
  }
}
