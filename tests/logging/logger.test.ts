import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { Logger } from "pino";
import { loadConfig } from "../../src/config/loader";
import { createLogger, logFilePath } from "../../src/logging/logger";
import { redactionOf, registerSecret } from "../../src/logging/scrub";
import {
  ENV_WITH_SECRETS,
  FAKE_KEY,
  FAKE_SECRET,
  MAC,
  MINIMAL_YAML,
  PROJECT_ROOT,
  readLogLines,
  useCleanSecrets,
  useTempDirs,
  writeConfig,
} from "../helpers";

const OUTSIDE = "never-registered-token-0123456789";
type Options = Partial<Parameters<typeof createLogger>[0]>;

const linesOf = (text: string) => text.split("\n").filter((part) => part !== "");
const idsIn = (file: string) =>
  linesOf(fs.readFileSync(file, "utf8")).map((part) => (JSON.parse(part) as { i: number }).i);

describe("createLogger", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  function logger(options: Options = {}): { dir: string; log: Logger } {
    const dir = tmp("logger");
    return { dir, log: createLogger({ level: "info", dir, maxSize: "1m", keepFiles: 5, destination: "file", ...options }) };
  }

  const raw = (dir: string) => fs.readFileSync(logFilePath(dir), "utf8");

  test("writes one JSON object per line to <dir>/app.log", () => {
    const { dir, log } = logger();
    log.info("started");
    log.warn({ port: 48127 }, "listening");
    const lines = linesOf(raw(dir));
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ level: 30, msg: "started" });
    expect(typeof (JSON.parse(lines[0] ?? "{}") as { time: unknown }).time).toBe("number");
    expect(JSON.parse(lines[1] ?? "{}")).toMatchObject({ level: 40, msg: "listening", port: 48127 });
  });

  test("honours the level: nothing below it is written", () => {
    const { dir, log } = logger({ level: "warn" });
    log.trace("t");
    log.debug("d");
    log.info("i");
    log.warn("w");
    log.error("e");
    log.fatal("f");
    expect(readLogLines(dir).map((entry) => entry.msg)).toEqual(["w", "e", "f"]);
  });

  test("throws when the size is not a size", () => {
    expect(() => logger({ maxSize: "10x" })).toThrow(RangeError);
  });

  test("rotates with the configured size and keep count", () => {
    const { dir, log } = logger({ maxSize: "1k", keepFiles: 2 });
    for (let i = 0; i < 120; i++) log.info({ i, pad: "x".repeat(60) }, "line");
    const files = fs.readdirSync(dir).filter((name) => name.startsWith("app.log")).sort();
    expect(files).toEqual(["app.log", "app.log.1", "app.log.2"]);
    for (const name of files) expect(fs.statSync(path.join(dir, name)).size).toBeLessThanOrEqual(1024);
  });

  test("a destination of stdout writes nothing to disk", () => {
    const { dir, log } = logger({ destination: "stdout" });
    log.info("to stdout");
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  test("a logger built from a loaded config lands in the resolved folder at the configured level", () => {
    const dir = tmp("from-config");
    const file = writeConfig(dir, `${MINIMAL_YAML}log:\n  dir: ./my-logs\n  level: error\n`);
    const loaded = loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
    const log = createLogger(loaded.config.log);
    log.info("dropped");
    log.error("kept");
    expect(log.level).toBe("error");
    expect(readLogLines(path.join(dir, "my-logs")).map((entry) => entry.msg)).toEqual(["kept"]);
  });

  describe("redaction", () => {
    test("scrubs a registered secret in every shape that key-based redaction misses", () => {
      registerSecret(FAKE_KEY);
      registerSecret(FAKE_SECRET);
      const { dir, log } = logger();
      log.info({ deep: { deeper: { note: FAKE_KEY } } }, "nested");
      log.info(`outline rejected token ${FAKE_KEY}`);
      const error = new Error(`upstream failed for ${FAKE_SECRET}`);
      error.cause = new Error(`because ${FAKE_KEY}`);
      log.error({ err: error }, "call failed");
      log.info({ items: [{ note: `see ${FAKE_SECRET}` }] }, "array");
      log.info("format %s and %s", FAKE_KEY, FAKE_SECRET);
      log.child({ requestId: `req-${FAKE_KEY}` }).info("child binding under an unlisted key");
      log.child({ apiKey: FAKE_KEY }).info("child binding under a listed key");

      const text = raw(dir);
      expect(linesOf(text)).toHaveLength(7);
      expect(text).not.toContain(FAKE_KEY.slice(2));
      expect(text).not.toContain(FAKE_SECRET.slice(2));
      expect(text).not.toContain("PROBEKEY");
      expect(text).not.toContain("PROBESECRET");
      expect(text).toContain("...[redacted]");
      for (const entry of readLogLines(dir)) expect(Object.keys(entry)).toContain("msg");
    });

    test("redacts by key name a secret that was never registered", () => {
      const { dir, log } = logger();
      const request = { token: OUTSIDE, nested: { password: OUTSIDE }, apiKey: OUTSIDE, headers: { authorization: `Bearer ${OUTSIDE}` } };
      log.info(request, "request");
      const text = raw(dir);
      expect(text).not.toContain(OUTSIDE);
      expect(text).toContain("[Redacted]");
    });

    test("keeps the standard shape of a logged error", () => {
      registerSecret(FAKE_SECRET);
      const { dir, log } = logger();
      const error = new TypeError(`cannot read ${FAKE_SECRET}`);
      Object.assign(error, { code: "E_OUTLINE", statusCode: 401 });
      error.cause = new Error(`root ${FAKE_SECRET}`);
      log.error({ err: error }, "failed");
      const entry = readLogLines(dir)[0] as { err: Record<string, unknown> };
      const marked = redactionOf(FAKE_SECRET);
      expect(entry.err).toMatchObject({ type: "TypeError", name: "TypeError", code: "E_OUTLINE", statusCode: 401 });
      expect(String(entry.err.message)).toBe(`cannot read ${marked}: root ${marked}`);
      expect(String(entry.err.stack)).toContain(`caused by: Error: root ${marked}`);
      expect(entry.err.cause).toBeUndefined();
      expect(JSON.stringify(entry)).not.toContain(FAKE_SECRET.slice(2));
    });

    test("survives a circular object", () => {
      const value: Record<string, unknown> = { name: "loop" };
      value.self = value;
      const { dir, log } = logger();
      log.info(value, "circular");
      expect(readLogLines(dir)[0]).toMatchObject({ name: "loop", self: "[Circular]", msg: "circular" });
    });

    test("a child logger inherits the scrubbing", () => {
      registerSecret(FAKE_KEY);
      const { dir, log } = logger();
      log.child({ component: "webhook" }).info({ note: FAKE_KEY }, "child");
      expect(raw(dir)).not.toContain(FAKE_KEY.slice(2));
    });

    test("a logger fed with the loaded config object leaves no secret on disk", () => {
      const dir = tmp("cfg");
      const file = writeConfig(dir, `${MINIMAL_YAML}log:\n  dir: ./logs\n`);
      const loaded = loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
      const log = createLogger(loaded.config.log);
      log.info({ config: loaded.config }, "configuration loaded");
      log.error({ err: new Error(`failed with ${loaded.config.server.webhookSecret}`) }, "boom");
      expect(loaded.config.log.dir).toBe(path.join(dir, "logs"));
      const text = raw(loaded.config.log.dir);
      expect(linesOf(text)).toHaveLength(2);
      expect(text).not.toContain(FAKE_KEY.slice(2));
      expect(text).not.toContain(FAKE_SECRET.slice(2));
    });
  });
});

describe("createLogger under an immediate exit", () => {
  const tmp = useTempDirs();
  const burst = path.join(PROJECT_ROOT, "tests", "fixtures", "burst.ts");
  const COUNT = 5000;

  function run(args: string[]) {
    return Bun.spawn(["bun", burst, ...args], { cwd: tmp("burst"), env: { PATH: process.env.PATH }, stdout: "pipe", stderr: "pipe" });
  }

  test("file: every line written just before process.exit is on disk", async () => {
    const dir = path.join(tmp("burst"), "logs");
    const proc = run(["file", dir, String(COUNT)]);
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    const ids = idsIn(logFilePath(dir));
    expect(ids).toHaveLength(COUNT);
    expect(ids.every((id, index) => id === index)).toBe(true);
  });

  test("file: rotation loses nothing, and retention keeps a contiguous run of the newest lines", async () => {
    const dir = path.join(tmp("burst"), "logs");
    const total = COUNT * 8;
    const code = await run(["file", dir, String(total)]).exited;
    expect(code).toBe(0);
    const files = fs.readdirSync(dir).sort();
    expect(files).toEqual(["app.log", "app.log.1", "app.log.2", "app.log.3"]);
    const limit = 1024 * 1024;
    for (const name of files) expect(fs.statSync(path.join(dir, name)).size).toBeLessThanOrEqual(limit);
    for (const name of files.slice(1)) {
      const size = fs.statSync(path.join(dir, name)).size;
      expect(limit - size, `${name} must be filled to within one line before rotating`).toBeLessThan(1024);
    }
    const ids = files.flatMap((name) => idsIn(path.join(dir, name))).sort((a, b) => a - b);
    const oldest = ids[0] ?? Number.NaN;
    const newest = ids[ids.length - 1];
    expect(newest).toBe(total - 1);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id, index) => id - oldest === index)).toBe(true);
  }, 30000);

  test("stdout: every line written just before process.exit reaches the pipe", async () => {
    const proc = run(["stdout", "unused", String(COUNT)]);
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect(code).toBe(0);
    const lines = linesOf(out);
    expect(lines).toHaveLength(COUNT);
    expect(lines.every((part, index) => (JSON.parse(part) as { i: number }).i === index)).toBe(true);
  });
});
