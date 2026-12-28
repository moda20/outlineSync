import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { EXIT_FAILURE, EXIT_OK, runCli, type CliIO, type CliServices } from "../src/cli/program";
import { ConfigError, loadConfig, type LoadOptions } from "../src/config/loader";
import { maskConfig } from "../src/config/mask";
import { createLogger } from "../src/logging/logger";
import { redactionOf, registerSecret, scrub } from "../src/logging/scrub";
import { RotatingFileSink } from "../src/logging/sink";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, useCleanSecrets, useTempDirs, writeConfig } from "./helpers";

const line = (n: number) => `${String(n).padStart(49, "0")}\n`;
const LINE_BYTES = Buffer.byteLength(line(1));
const numbers = (text: string) =>
  text
    .split("\n")
    .filter((part) => part !== "")
    .map(Number);
const mode = (target: string) => fs.statSync(target).mode & 0o777;
const keyBody = FAKE_KEY.slice(2);
const secretBody = FAKE_SECRET.slice(2);

async function run(services: CliServices, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = { out: (text) => void out.push(text), err: (text) => void err.push(text) };
  const code = await runCli(["bun", "outline-sync", ...args], io, services);
  return { code, out: out.join(""), err: err.join("") };
}

describe("a secret that ended up under a setting that is not a secret", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  const setup = (text: string) => {
    const dir = tmp("secrets");
    const file = writeConfig(dir, text);
    const services: CliServices = { loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) };
    return { file, services };
  };

  test("config show and validate never print it, whether it came from a variable or was pasted in", async () => {
    const { file, services } = setup(
      [
        "server:\n",
        "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}\n",
        "  host: ${OUTLINE_WEBHOOK_SECRET}\n",
        "outline:\n",
        "  apiKey: ${OUTLINE_API_KEY}\n",
        "sync:\n",
        "  rootDir: ${OUTLINE_API_KEY}\n",
        "  targets:\n",
        "    - kind: collection\n",
        `      collection: ${FAKE_KEY}\n`,
      ].join(""),
    );
    for (const args of [["config", "show"], ["config", "show", "--json"], ["validate"]]) {
      const result = await run(services, ...args, "--config", file);
      expect(result.code).toBe(EXIT_OK);
      expect(result.out).not.toContain(keyBody);
      expect(result.out).not.toContain(secretBody);
      expect(result.err).toBe("");
    }
  });

  test("the usual redaction stands in its place", async () => {
    const { file, services } = setup(MINIMAL_YAML.replace("server:\n", "server:\n  host: ${OUTLINE_WEBHOOK_SECRET}\n"));
    const shown = await run(services, "validate", "--config", file);
    expect(shown.out).toContain(`  server    ${redactionOf(FAKE_SECRET)}:48127`);
    const loaded = services.loadConfig({ configPath: file });
    expect(JSON.stringify(maskConfig(loaded.config, loaded.envRefs))).toContain(redactionOf(FAKE_SECRET));
  });

  test("a password inside baseUrl is treated as a secret too", async () => {
    const passwords: Array<[string, string]> = [
      ["https://admin:hunter2-password@outline.example.com", "hunter2-password"],
      ["https://admin:p%40ss-word-longer@outline.example.com", "p%40ss-word-longer"],
    ];
    for (const [baseUrl, password] of passwords) {
      const { file, services } = setup(MINIMAL_YAML.replace("outline:\n", `outline:\n  baseUrl: ${baseUrl}\n`));
      const result = await run(services, "config", "show", "--config", file);
      expect(result.code).toBe(EXIT_OK);
      expect(result.out).not.toContain(password);
      expect(result.out).not.toContain(decodeURIComponent(password));
      expect(services.loadConfig({ configPath: file }).config.outline.baseUrl).toBe(baseUrl);
    }
  });
});

describe("config files that used to get past the loader", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  const load = (text: string) => {
    const dir = tmp("loader");
    const file = writeConfig(dir, text);
    try {
      return loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
    } catch (caught) {
      if (caught instanceof ConfigError) return caught;
      throw caught;
    }
  };

  test("a value that contains itself through an alias is reported, not a crash", () => {
    for (const text of ["&a\n- *a\n", "a: &x\n  b: *x\n", "log:\n  level: info\n  dir: &x\n    b: *x\n"]) {
      const caught = load(text);
      expect(caught).toBeInstanceOf(ConfigError);
      expect((caught as ConfigError).exitCode).toBe(2);
      expect((caught as ConfigError).message).toContain("an alias makes a value contain itself");
    }
  });

  test("a %YAML 1.1 directive is rejected instead of quietly changing what values mean", () => {
    const caught = load(`%YAML 1.1\n---\n${MINIMAL_YAML}`) as ConfigError;
    expect(caught).toBeInstanceOf(ConfigError);
    expect(caught.report()).toEqual([expect.stringContaining(":1:1: invalid YAML: the %YAML directive must declare version 1.2 (BAD_DIRECTIVE)")]);
    expect(load(`%YAML 1.2\n---\n${MINIMAL_YAML}`)).not.toBeInstanceOf(ConfigError);
  });

  test("on and 1:20 stay ordinary text, so the schema turns them down", () => {
    const caught = load(`${MINIMAL_YAML.replace("sync:\n", "sync:\n  deletion:\n    propagate: on\n")}`) as ConfigError;
    expect(caught.message).toContain("propagate must be true or false");
    const port = load(MINIMAL_YAML.replace("server:\n", "server:\n  port: 1:20\n")) as ConfigError;
    expect(port.message).toContain("port must be a number from 1 to 65535");
  });
});

describe("a value a command throws that is not an error", () => {
  useCleanSecrets();

  test("is scrubbed before it reaches stderr", async () => {
    registerSecret(FAKE_KEY);
    for (const thrown of [FAKE_KEY, { toString: () => `object ${FAKE_KEY}` }]) {
      const result = await run({ loadConfig: () => { throw thrown; } }, "validate");
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.err).not.toContain(keyBody);
      expect(result.err).toContain("unexpected error");
    }
  });
});

describe("byte arrays in the log", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  test("a byte array that holds a secret is replaced by a marker", () => {
    registerSecret(FAKE_KEY);
    const bytes = Array.from(Buffer.from(`token=${FAKE_KEY}`));
    const holders: unknown[] = [
      Buffer.from(`token=${FAKE_KEY}`),
      new TextEncoder().encode(`token=${FAKE_KEY}`),
      Uint16Array.from(`token=${FAKE_KEY}`.split("").map((char) => char.charCodeAt(0))),
      bytes,
      { type: "Buffer", data: bytes },
      [1, [bytes]],
    ];
    for (const holder of holders) {
      const scrubbed = scrub(holder);
      expect(JSON.stringify(scrubbed)).not.toContain(String(bytes[2]));
      expect(JSON.stringify(scrubbed)).toContain("[redacted]");
    }
    expect(scrub(Buffer.from(`token=${FAKE_KEY}`))).toBe("[redacted]");
    expect(scrub({ type: "Buffer", data: bytes })).toEqual({ type: "Buffer", data: "[redacted]" });
  });

  test("a byte array without a secret keeps its JSON form", () => {
    registerSecret(FAKE_KEY);
    const buffer = Buffer.from("plain text");
    expect(scrub(buffer)).toEqual(JSON.parse(JSON.stringify(buffer)));
    expect(scrub([1, 2, 3])).toEqual([1, 2, 3]);
    expect(scrub([`token=${FAKE_KEY}`, 7])).toEqual([`token=${redactionOf(FAKE_KEY)}`, 7]);
  });

  test("does not reach the log file through the logger either", () => {
    const dir = tmp("bytes");
    registerSecret(FAKE_KEY);
    const log = createLogger({ level: "info", dir, maxSize: "1m", keepFiles: 1, destination: "file" });
    log.info({ body: Buffer.from(FAKE_KEY) }, "raw body");
    log.info({ body: new TextEncoder().encode(FAKE_KEY) }, "raw body");
    const text = fs.readFileSync(path.join(dir, "app.log"), "utf8");
    // The key as a list of byte numbers, which is how a Buffer is written when it is not recognised.
    expect(text).not.toContain([...FAKE_KEY].map((character) => character.charCodeAt(0)).join(","));
    expect(text.match(/"body":"\[redacted\]"/g)).toHaveLength(2);
  });
});

describe("RotatingFileSink under hostile conditions", () => {
  const tmp = useTempDirs();

  test("a link planted as the log file is refused and its target is left alone", () => {
    const dir = tmp("sink");
    const target = path.join(dir, "target.txt");
    fs.writeFileSync(target, "untouched\n", { mode: 0o644 });
    fs.chmodSync(target, 0o644);
    fs.symlinkSync(target, path.join(dir, "app.log"));
    expect(() => new RotatingFileSink(path.join(dir, "app.log"), 1024, 2)).toThrow();
    expect(fs.readFileSync(target, "utf8")).toBe("untouched\n");
    expect(mode(target)).toBe(0o644);
  });

  test("a rotation that fails stops the sink quietly instead of failing on every later line", () => {
    const dir = tmp("sink");
    const file = path.join(dir, "app.log");
    fs.mkdirSync(`${file}.1`);
    fs.writeFileSync(path.join(dir, "app.log.1", "keep"), "x");
    const sink = new RotatingFileSink(file, LINE_BYTES * 2, 1);
    expect(sink.write(line(1))).toBe(true);
    expect(sink.write(line(2))).toBe(true);
    expect(sink.write(line(3))).toBe(false);
    expect(sink.write(line(4))).toBe(false);
    expect(() => sink.end()).not.toThrow();
    expect(numbers(fs.readFileSync(file, "utf8"))).toEqual([1, 2]);
  });

  test("a handle that is gone makes write() return false and keeps end() silent", () => {
    const dir = tmp("sink");
    const sink = new RotatingFileSink(path.join(dir, "app.log"), 1024, 2);
    fs.closeSync((sink as unknown as { fd: number }).fd);
    expect(sink.write("nobody can read this\n")).toBe(false);
    expect(() => sink.end()).not.toThrow();
  });
});
