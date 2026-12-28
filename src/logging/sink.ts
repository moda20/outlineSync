import { closeSync, constants, existsSync, fchmodSync, fstatSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "../platform/paths";

export const LOG_FILE_MODE = 0o600;
const LOOSE_MODE_MASK = 0o077;
// A planted link named like the log file must not send the log somewhere else.
const APPEND_FLAGS: string | number =
  process.platform === "win32" ? "a" : constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

function writeFully(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) offset += writeSync(fd, data, offset, data.length - offset);
}

export class RotatingFileSink {
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private fd: number;
  private size: number;
  private closed = false;

  constructor(file: string, maxBytes: number, keep: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes must be a positive whole number");
    if (!Number.isSafeInteger(keep) || keep < 1) throw new RangeError("keep must be a positive whole number");
    this.file = file;
    this.maxBytes = maxBytes;
    this.keep = keep;
    ensurePrivateDir(path.dirname(file));
    this.fd = this.open();
    this.size = fstatSync(this.fd).size;
  }

  write(message: string): boolean {
    if (this.closed) return false;
    const data = Buffer.from(message);
    try {
      if (this.size > 0 && this.size + data.length > this.maxBytes) this.rotate();
      writeFully(this.fd, data);
    } catch {
      return false;
    }
    this.size += data.length;
    return true;
  }

  end(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      closeSync(this.fd);
    } catch {
      return;
    }
  }

  private open(): number {
    const fd = openSync(this.file, APPEND_FLAGS, LOG_FILE_MODE);
    if ((fstatSync(fd).mode & LOOSE_MODE_MASK) !== 0) fchmodSync(fd, LOG_FILE_MODE);
    return fd;
  }

  private rotate(): void {
    try {
      closeSync(this.fd);
      for (let index = this.keep; index >= 1; index--) {
        const from = index === 1 ? this.file : `${this.file}.${index - 1}`;
        const to = `${this.file}.${index}`;
        if (index === this.keep) rmSync(to, { force: true });
        if (existsSync(from)) renameSync(from, to);
      }
      this.fd = this.open();
      this.size = 0;
    } catch (error) {
      // The handle is closed by now, so the sink stops instead of failing on every later line.
      this.closed = true;
      throw error;
    }
  }
}

// A reader that has gone away must not take the whole daemon down with it.
export class StdoutSink {
  private readonly fd: number;

  constructor(fd: number = 1) {
    this.fd = fd;
  }

  write(message: string): boolean {
    try {
      writeFully(this.fd, Buffer.from(message));
      return true;
    } catch {
      return false;
    }
  }
}
