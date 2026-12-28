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
