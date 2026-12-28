import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { LOG_FILE_MODE, RotatingFileSink, StdoutSink } from "../../src/logging/sink";
import { PRIVATE_DIR_MODE } from "../../src/platform/paths";
import { useTempDirs } from "../helpers";

const line = (n: number) => `${String(n).padStart(49, "0")}\n`;
const LINE_BYTES = Buffer.byteLength(line(1));
const numbers = (text: string) =>
  text
    .split("\n")
    .filter((part) => part !== "")
    .map(Number);
const mode = (target: string) => fs.statSync(target).mode & 0o777;

describe("RotatingFileSink", () => {
  const tmp = useTempDirs();

  test("a line is on disk as soon as write() returns", () => {
    const file = path.join(tmp("sink"), "app.log");
    const sink = new RotatingFileSink(file, 1024, 3);
    sink.write("first\n");
    expect(fs.readFileSync(file, "utf8")).toBe("first\n");
    sink.write("second\n");
    expect(fs.readFileSync(file, "utf8")).toBe("first\nsecond\n");
  });

  test("creates the folder private and the file readable by its owner only", () => {
    const dir = path.join(tmp("sink"), "nested", "logs");
    const file = path.join(dir, "app.log");
    new RotatingFileSink(file, 1024, 3).write("x\n");
    expect(mode(dir)).toBe(PRIVATE_DIR_MODE);
    expect(mode(file)).toBe(LOG_FILE_MODE);
    expect(mode(path.dirname(dir))).toBe(PRIVATE_DIR_MODE);
  });

  test("tightens a log file that already existed with wider permissions", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, "old\n", { mode: 0o644 });
    fs.chmodSync(file, 0o666);
    new RotatingFileSink(file, 1024, 3).write("new\n");
    expect(mode(file)).toBe(LOG_FILE_MODE);
    expect(fs.readFileSync(file, "utf8")).toBe("old\nnew\n");
  });

  test("a rotated file is private too", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    const sink = new RotatingFileSink(file, LINE_BYTES * 2, 2);
    sink.write(line(1));
    sink.write(line(2));
    sink.write(line(3));
    expect(mode(file)).toBe(LOG_FILE_MODE);
    expect(mode(`${file}.1`)).toBe(LOG_FILE_MODE);
  });

  test("rotates when the next line would exceed the size limit", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    const sink = new RotatingFileSink(file, LINE_BYTES * 3, 5);
    for (let n = 1; n <= 3; n++) sink.write(line(n));
    expect(fs.readdirSync(dir)).toEqual(["app.log"]);
    sink.write(line(4));
    expect(numbers(fs.readFileSync(`${file}.1`, "utf8"))).toEqual([1, 2, 3]);
    expect(numbers(fs.readFileSync(file, "utf8"))).toEqual([4]);
  });

  test("never lets a file grow past the limit by more than one line", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    const maxBytes = LINE_BYTES * 3;
    const sink = new RotatingFileSink(file, maxBytes, 2);
    for (let n = 1; n <= 200; n++) sink.write(line(n));
    for (const name of fs.readdirSync(dir)) {
      const size = fs.statSync(path.join(dir, name)).size;
      expect(size).toBeLessThanOrEqual(maxBytes);
      expect(size).toBeGreaterThan(0);
    }
  });

  test("keeps the newest files in order and deletes the oldest", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    const sink = new RotatingFileSink(file, LINE_BYTES * 3, 2);
    for (let n = 1; n <= 51; n++) sink.write(line(n));
    expect(fs.readdirSync(dir).sort()).toEqual(["app.log", "app.log.1", "app.log.2"]);
    expect(numbers(fs.readFileSync(file, "utf8"))).toEqual([49, 50, 51]);
    expect(numbers(fs.readFileSync(`${file}.1`, "utf8"))).toEqual([46, 47, 48]);
    expect(numbers(fs.readFileSync(`${file}.2`, "utf8"))).toEqual([43, 44, 45]);
    const everything = fs.readdirSync(dir).flatMap((name) => numbers(fs.readFileSync(path.join(dir, name), "utf8")));
    expect(everything).toHaveLength(9);
    expect(Math.min(...everything)).toBe(43);
  });

  test("a keep count of one leaves a single rotated file", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    const sink = new RotatingFileSink(file, LINE_BYTES * 3, 1);
    for (let n = 1; n <= 20; n++) sink.write(line(n));
    expect(fs.readdirSync(dir).sort()).toEqual(["app.log", "app.log.1"]);
  });

  test("a line larger than the whole limit is written whole", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    const sink = new RotatingFileSink(file, 10, 2);
    const big = `${"y".repeat(500)}\n`;
    sink.write(big);
    expect(fs.readFileSync(file, "utf8")).toBe(big);
    sink.write(big);
    expect(fs.readFileSync(file, "utf8")).toBe(big);
    expect(fs.readFileSync(`${file}.1`, "utf8")).toBe(big);
  });

  test("picks up the size of a file that is already there", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    fs.writeFileSync(file, line(1) + line(2));
    const sink = new RotatingFileSink(file, LINE_BYTES * 3, 2);
    sink.write(line(3));
    expect(fs.readdirSync(dir)).toEqual(["app.log"]);
    sink.write(line(4));
    expect(numbers(fs.readFileSync(file, "utf8"))).toEqual([4]);
  });

  test("end() closes the file and later writes are dropped, not written", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    const sink = new RotatingFileSink(file, 1024, 2);
    sink.write("before\n");
    sink.end();
    sink.end();
    expect(sink.write("after\n")).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe("before\n");
  });

  test("rejects a size or keep count that makes no sense", () => {
    const file = path.join(tmp("sink"), "app.log");
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new RotatingFileSink(file, bad, 2)).toThrow(RangeError);
      expect(() => new RotatingFileSink(file, 1024, bad)).toThrow(RangeError);
    }
    expect(fs.existsSync(file)).toBe(false);
  });

  test("reports a folder that cannot be created", () => {
    const parent = path.join(tmp("sink"), "file-not-dir");
    fs.writeFileSync(parent, "occupied");
    expect(() => new RotatingFileSink(path.join(parent, "app.log"), 1024, 2)).toThrow();
  });
});

describe("StdoutSink", () => {
  const tmp = useTempDirs();

  test("writes to the file descriptor it was given", () => {
    const target = path.join(tmp("stdout"), "captured.log");
    const fd = fs.openSync(target, "w");
    const sink = new StdoutSink(fd);
    expect(sink.write("one\ntwo\n")).toBe(true);
    expect(fs.readFileSync(target, "utf8")).toBe("one\ntwo\n");
    fs.closeSync(fd);
  });

  test("a closed reader is not an error", () => {
    const target = path.join(tmp("stdout"), "captured.log");
    const fd = fs.openSync(target, "w");
    fs.closeSync(fd);
    expect(new StdoutSink(fd).write("nobody is listening\n")).toBe(false);
  });
});
