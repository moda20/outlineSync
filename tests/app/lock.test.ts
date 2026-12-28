import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { acquireLock, AlreadyRunningError, claimStaleLock, LockError, lockPathFor, settleMoved } from "../../src/app/lock";
import { STATUS_FILE_NAME, statusPathFor } from "../../src/app/status";
import { PROJECT_ROOT, useTempDirs } from "../helpers";

const RACERS = 8;

// Reads a child's output one line at a time, as soon as each line is written; the reader stays
// with the stream, so a later line can be read the same way.
function lineReader(stream: ReadableStream<Uint8Array>): () => Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  return async (): Promise<string> => {
    while (!pending.includes("\n")) {
      const { value, done } = await reader.read();
      if (done === true) break;
      pending += decoder.decode(value);
    }
    const [line = "", ...rest] = pending.split("\n");
    pending = rest.join("\n");
    return line;
  };
}

// The error a second copy gets, thrown synchronously by acquireLock.
function refusal(file: string): unknown {
  try {
    const lock = acquireLock(file);
    lock.release();
    return undefined;
  } catch (error) {
    return error;
  }
}

// A process number the system cannot hand out, so it can never be reused while the test runs.
function unusedProcessId(): number {
  for (let pid = 2_147_483_646; pid > 2_147_483_646 - 100; pid--) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return pid;
    }
  }
  throw new Error("no unused process number found for the lock tests");
}

describe("acquireLock", () => {
  const tmp = useTempDirs();

  test("the first copy holds the lock, with its process number in it; a second copy is refused and told which one", async () => {
    const file = lockPathFor(path.join(tmp("lock"), "data", "state.sqlite"));
    const lock = acquireLock(file);
    try {
      expect(fs.readFileSync(file, "utf8")).toBe(`${process.pid}\n`);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(path.dirname(file))).toEqual(["outline-sync.lock"]);
      const refused = refusal(file);
      expect(refused).toBeInstanceOf(AlreadyRunningError);
      expect(refused).toMatchObject({ pid: process.pid });
      expect((refused as AlreadyRunningError).message).toBe(
        `another copy of this app is already running (process ${process.pid}); stop it first, or remove ${file} if that process is not outlineSync`,
      );
      expect(fs.readFileSync(file, "utf8")).toBe(`${process.pid}\n`);
    } finally {
      lock.release();
    }
    expect(fs.existsSync(file)).toBe(false);
    expect(acquireLock(file).path).toBe(file);
    fs.rmSync(file);
  });

  test("a lock left behind by a process that is gone is taken over", () => {
    const file = lockPathFor(path.join(tmp("stale"), "state.sqlite"));
    const dead = unusedProcessId();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${dead}\n`);
    const lock = acquireLock(file);
    expect(fs.readFileSync(file, "utf8")).toBe(`${process.pid}\n`);
    lock.release();
  });

  test("a lock file that names no process is taken over: process 0 would mean every process", () => {
    const file = lockPathFor(path.join(tmp("zero"), "state.sqlite"));
    for (const content of ["0\n", "-1\n", "not a number", "", "2147483648\n", "1.5"]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      const lock = acquireLock(file);
      expect(fs.readFileSync(file, "utf8")).toBe(`${process.pid}\n`);
      lock.release();
    }
  });

  test("a folder in place of the lock file is reported, and left alone", () => {
    const file = lockPathFor(path.join(tmp("folder"), "state.sqlite"));
    fs.mkdirSync(file, { recursive: true });
    const caught = refusal(file);
    expect(caught).toBeInstanceOf(LockError);
    expect((caught as LockError).message).toBe(`cannot create the lock file ${file} (EEXIST)`);
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  test("release removes the lock only while it is still this process's", () => {
    const file = lockPathFor(path.join(tmp("release"), "state.sqlite"));
    const lock = acquireLock(file);
    fs.writeFileSync(file, "4242\n");
    lock.release();
    expect(fs.readFileSync(file, "utf8")).toBe("4242\n");
    fs.rmSync(file);
  });

  test("the lock and the status file live next to the database", () => {
    expect(lockPathFor("/srv/data/state.sqlite")).toBe("/srv/data/outline-sync.lock");
    expect(statusPathFor("/srv/data/state.sqlite")).toBe(path.join("/srv/data", STATUS_FILE_NAME));
  });

  test("eight starters that find the same stale lock at the same moment: exactly one holds it in the end, and nothing is left behind", async () => {
    const dir = tmp("race");
    const file = lockPathFor(path.join(dir, "data", "state.sqlite"));
    const dead = unusedProcessId();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${dead}\n`);
    const start = path.join(dir, "start");
    const release = path.join(dir, "release");
    const children = Array.from({ length: RACERS }, () =>
      Bun.spawn(["bun", path.join(PROJECT_ROOT, "tests", "fixtures", "lock-race.ts"), file, start, release], {
        cwd: PROJECT_ROOT,
        env: { PATH: process.env.PATH ?? "", HOME: dir },
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const nextLine = children.map((child) => lineReader(child.stdout));
    let ready: string[] = [];
    let lines: string[] = [];
    let exits: number[] = [];
    let stderrText = "";
    const detail = (): string => `stdout: ${[...ready, ...lines].join(" | ")}; stderr: ${stderrText}`;
    try {
      // Every starter prints "ready <pid>" immediately before it starts polling for the start
      // file, so this waits until all of them are in the race — no fixed sleep to guess.
      ready = await Promise.all(nextLine.map((read) => read()));
      fs.writeFileSync(start, "go");
      lines = await Promise.all(nextLine.map((read) => read()));
    } finally {
      fs.writeFileSync(release, "stop");
      exits = await Promise.all(children.map((child) => child.exited));
      stderrText = (await Promise.all(children.map((child) => new Response(child.stderr).text()))).join("");
    }

    for (const [index, code] of exits.entries()) expect(code, `child ${index} exited ${code}; ${detail()}`).toBe(0);
    for (const [index, line] of ready.entries()) expect(line, `child ${index} never became ready; ${detail()}`).toMatch(/^ready \d+$/u);
    const acquired = lines.filter((line) => line.startsWith("acquired"));
    expect(acquired, detail()).toHaveLength(1);
    // A refusal may honestly name a holder that was displaced before its own read-back, so only
    // the count is invariant; the message's shape is locked by the unit tests.
    expect(lines.filter((line) => line.startsWith("refused")), detail()).toHaveLength(RACERS - 1);
    expect(fs.existsSync(file), detail()).toBe(false);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
  }, 30_000);

  test("the takeover step moves a stale lock aside and removes it, and finds nothing to move when another starter was first", async () => {
    const dir = tmp("claim");
    const file = path.join(dir, "outline-sync.lock");
    const dead = unusedProcessId();
    fs.writeFileSync(file, `${dead}\n`);
    // Without the number it judged stale, a claim will not touch a lock that names a process.
    expect(claimStaleLock(file, undefined)).toBe("retry");
    expect(fs.existsSync(file)).toBe(true);
    expect(claimStaleLock(file, dead)).toBe("claimed");
    expect(fs.existsSync(file)).toBe(false);
    expect(claimStaleLock(file, dead)).toBe("gone");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("the takeover step gives back a live lock it moved by mistake, and never removes it", async () => {
    const dir = tmp("live");
    const file = path.join(dir, "outline-sync.lock");
    // A lock that names a live process, moved on evidence that said otherwise: the one testing.
    fs.writeFileSync(file, `${process.pid}\n`);
    const verdict = claimStaleLock(file, process.pid);
    expect(verdict).toBeInstanceOf(AlreadyRunningError);
    expect((verdict as AlreadyRunningError).pid).toBe(process.pid);
    expect(fs.readFileSync(file, "utf8")).toBe(`${process.pid}\n`);
    expect(fs.readdirSync(dir)).toEqual(["outline-sync.lock"]);
  });

  test("a displaced record that names a live process goes back, and is never removed", () => {
    const dir = tmp("settle-live");
    const file = path.join(dir, "outline-sync.lock");
    const aside = `${file}.stale.test`;
    fs.writeFileSync(aside, `${process.pid}\n`);
    expect(settleMoved(aside, file, process.pid, unusedProcessId())).toBeInstanceOf(AlreadyRunningError);
    expect(fs.readFileSync(file, "utf8")).toBe(`${process.pid}\n`);
    expect(fs.readdirSync(dir)).toEqual(["outline-sync.lock"]);
  });

  test("a displaced record yields to a lock already at the path, and does not overwrite it", () => {
    const dir = tmp("settle-yields");
    const file = path.join(dir, "outline-sync.lock");
    const aside = `${file}.stale.test`;
    fs.writeFileSync(aside, `${process.pid}\n`);
    fs.writeFileSync(file, "4242\n");
    expect(settleMoved(aside, file, process.pid, unusedProcessId())).toBe("retry");
    expect(fs.readFileSync(file, "utf8")).toBe("4242\n");
    expect(fs.readdirSync(dir)).toEqual(["outline-sync.lock"]);
  });
});
