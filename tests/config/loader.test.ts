import fs from "node:fs";
import path from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import { ConfigError, loadConfig, resolveConfigPath, type LoadOptions, type LoadedConfig } from "../../src/config/loader";
import { scrubText } from "../../src/logging/scrub";
import type { RuntimeEnvironment } from "../../src/platform/paths";
import {
  DOCKER,
  ENV_WITH_SECRETS,
  FAKE_KEY,
  FAKE_SECRET,
  LINUX,
  MAC,
  MINIMAL_YAML,
  PROJECT_ROOT,
  useCleanSecrets,
  useTempDirs,
  writeConfig,
} from "../helpers";

const envOn = (runtime: RuntimeEnvironment, env: Record<string, string>): RuntimeEnvironment => ({ ...runtime, env });
const noLine = { line: undefined, column: undefined };

describe("loadConfig", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  function tryLoad(text: string, options: Partial<LoadOptions>, runtime: RuntimeEnvironment): { file: string; dir: string; loaded: LoadedConfig } {
    const dir = tmp("load");
    const file = writeConfig(dir, text);
    const loaded = loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime, cwd: dir, ...options });
    return { file, dir, loaded };
  }

  const ok = (text: string, options: Partial<LoadOptions> = {}, runtime = MAC): LoadedConfig => tryLoad(text, options, runtime).loaded;

  function failure(text: string, options: Partial<LoadOptions> = {}, runtime = MAC): ConfigError {
    try {
      tryLoad(text, options, runtime);
    } catch (caught) {
      if (caught instanceof ConfigError) return caught;
      throw caught;
    }
    throw new Error("expected the config to be rejected");
  }

  const configOf = (text: string, options: Partial<LoadOptions> = {}, runtime = MAC) => ok(text, options, runtime).config;

  test("loads a valid file and resolves every automatic path", () => {
    const { file, dir, loaded } = tryLoad(MINIMAL_YAML, {}, MAC);
    expect(loaded.configPath).toBe(file);
    expect(loaded.config).toEqual({
      server: { host: "127.0.0.1", port: 48127, signatureMaxAgeMs: 300_000, webhookSecret: FAKE_SECRET },
      outline: { baseUrl: "https://app.getoutline.com", apiKey: FAKE_KEY },
      sync: {
        rootDir: path.join(dir, "docs"),
        targets: [{ kind: "collection", collection: "Personal" }],
        reconcileIntervalSeconds: 300,
        includeTitleHeading: true,
        debounceMs: 1500,
        deletion: { propagate: false },
        conflict: { mode: "overwrite" },
      },
      storage: { sqlitePath: "/Users/tester/Library/Application Support/outlineSync/outline-sync.sqlite" },
      log: { level: "info", dir: "/Users/tester/Library/Logs/outlineSync", maxSize: "10m", keepFiles: 5, destination: "file" },
    });
    expect(loaded.envRefs).toEqual(
      new Map([
        ["server.webhookSecret", "OUTLINE_WEBHOOK_SECRET"],
        ["outline.apiKey", "OUTLINE_API_KEY"],
      ]),
    );
  });

  test("a failed load throws instead of returning a partly valid config", () => {
    expect(() => tryLoad(`${MINIMAL_YAML}log:\n  maxSize: 10x\n`, {}, MAC)).toThrow(ConfigError);
  });

  test("registers both secrets so they are scrubbed from logs", () => {
    configOf(MINIMAL_YAML);
    const scrubbed = scrubText(`key=${FAKE_KEY} secret=${FAKE_SECRET} in a stack trace`);
    expect(scrubbed).not.toContain(FAKE_KEY.slice(2));
    expect(scrubbed).not.toContain(FAKE_SECRET.slice(2));
    expect(scrubbed.split("...[redacted]")).toHaveLength(3);
  });

  test("a failed load registers nothing", () => {
    failure(MINIMAL_YAML.replace("apiKey: ${OUTLINE_API_KEY}", "apiKey: too-short"));
    expect(scrubText(FAKE_SECRET)).toBe(FAKE_SECRET);
  });

  test("a padded literal API key is resolved once and registered in its resolved form", () => {
    const text = MINIMAL_YAML.replace("${OUTLINE_API_KEY}", `  ${FAKE_KEY}  `).replace("${OUTLINE_WEBHOOK_SECRET}", FAKE_SECRET);
    expect(configOf(text).outline.apiKey).toBe(FAKE_KEY);
    expect(scrubText(FAKE_KEY)).not.toContain(FAKE_KEY.slice(2));
  });

  test("an unresolved reference in a free-text field fails although the schema would accept the text", () => {
    const error = failure(MINIMAL_YAML.replace("collection: Personal", "collection: ${OUTLINE_MISSING_NAME}"));
    expect(error.report()).toEqual([
      `${error.configPath}:8:7: sync.targets.0.collection: is \${OUTLINE_MISSING_NAME}, but that environment variable is not set or is empty`,
    ]);
  });

  describe("reading the file", () => {
    const read = (configPath: string, dir: string) => {
      try {
        loadConfig({ configPath, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
      } catch (caught) {
        if (caught instanceof ConfigError) return caught;
        throw caught;
      }
      throw new Error("expected the config to be rejected");
    };

    test("a missing file is reported with the looked-up path", () => {
      const dir = tmp("missing");
      const file = path.join(dir, "nope.yaml");
      const error = read(file, dir);
      expect(error.report()).toEqual([`${file}: config file not found; copy config.example.yaml here or point --config at it`]);
      expect(error.exitCode).toBe(2);
    });

    test("a directory is not a config file", () => {
      const dir = tmp("dir");
      expect(read(dir, dir).problems[0]?.message).toBe("config path is a directory, not a file");
    });

    test.skipIf(process.getuid?.() === 0)("an unreadable file says so", () => {
      const dir = tmp("locked");
      const file = writeConfig(dir, MINIMAL_YAML);
      fs.chmodSync(file, 0o000);
      try {
        expect(read(file, dir).problems[0]?.message).toBe("config file cannot be read (permission denied)");
      } finally {
        fs.chmodSync(file, 0o600);
      }
    });

    test("an empty file is reported as empty", () => {
      for (const text of ["", "\n\n", "# only a comment\n", "---\n"]) {
        expect(failure(text).problems[0]?.message).toBe("the config file is empty; it must contain settings");
      }
    });

    test("null bytes are rejected before parsing", () => {
      expect(failure("server:\n  webhookSecret: a\0b\n").problems[0]?.message).toBe("config file contains null bytes (is it a binary file?)");
    });

    test("a file that is not a mapping is rejected", () => {
      for (const text of ["- server\n- outline\n", "just text\n", "42\n"]) {
        const error = failure(text);
        expect(error.problems).toEqual([{ keyPath: "", message: "the config file must contain a mapping of settings (key: value)", ...noLine }]);
        expect(error.report()).toEqual([`${error.configPath}: the config file must contain a mapping of settings (key: value)`]);
      }
    });
  });

  describe("broken YAML", () => {
    test("a syntax error is reported with its line and column", () => {
      const error = failure("server:\n  port: [1, 2\n  host: x\n");
      expect(error.report()).toEqual([`${error.configPath}:3:3: invalid YAML: the indentation is inconsistent (BAD_INDENT)`]);
    });

    test("tab indentation", () => {
      expect(failure("server:\n\thost: x\n").problems[0]).toEqual({
        keyPath: "",
        line: 2,
        column: 1,
        message: "invalid YAML: tabs are not allowed for indentation (use spaces) (TAB_AS_INDENT)",
      });
    });

    test("a duplicated key is placed on the second occurrence", () => {
      const error = failure(`outline:\n  apiKey: ${FAKE_KEY}\n  apiKey: ${FAKE_SECRET}\n`);
      expect(error.problems).toEqual([{ keyPath: "", message: "invalid YAML: the same key appears twice in one mapping (DUPLICATE_KEY)", line: 3, column: 3 }]);
    });

    test("an unterminated quote", () => {
      expect(failure(`outline:\n  apiKey: "${FAKE_KEY}\n`).problems[0]).toEqual({
        keyPath: "",
        line: 3,
        column: 1,
        message: "invalid YAML: a required character is missing, such as a closing quote, comma or colon (MISSING_CHAR)",
      });
    });

    test("an unknown tag becomes a problem instead of a process warning", () => {
      const emit = spyOn(process, "emitWarning").mockImplementation(() => undefined);
      try {
        const error = failure(`outline:\n  apiKey: !vault ${FAKE_KEY}\n`);
        expect(error.problems).toEqual([
          { keyPath: "", message: "invalid YAML: a tag is not recognised and is not supported here (TAG_RESOLVE_FAILED)", line: 2, column: 11 },
        ]);
        expect(emit).not.toHaveBeenCalled();
      } finally {
        emit.mockRestore();
      }
    });

    test("an alias bomb is cut off quickly", () => {
      let text = 'a: &a ["x","x","x","x","x","x","x","x","x"]\n';
      const chain: Array<[string, string]> = [["b", "a"], ["c", "b"], ["d", "c"], ["e", "d"], ["f", "e"], ["g", "f"], ["h", "g"], ["i", "h"], ["j", "i"]];
      for (const [name, previous] of chain) {
        text += `${name}: &${name} [${Array.from({ length: 9 }, () => `*${previous}`).join(",")}]\n`;
      }
      const started = performance.now();
      const error = failure(text);
      expect(performance.now() - started).toBeLessThan(2000);
      expect(error.problems).toEqual([{ keyPath: "", message: "invalid YAML: aliases multiply content to an excessive degree (RESOURCE_EXHAUSTION)", ...noLine }]);
    });

    test("an alias without an anchor is rejected", () => {
      expect(failure("server: *missing\n").problems[0]?.message).toBe(
        "invalid YAML: an alias refers to an anchor that is not defined earlier in the file (BAD_ALIAS)",
      );
    });

    test("every YAML failure is reported, in file order", () => {
      const lines = failure("a: 1\n  b: 2\nc: [1,\nd: {\n").problems.map((problem) => problem.line);
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(lines).toEqual([...lines].sort((a, b) => (a ?? 0) - (b ?? 0)));
    });

    test("a file with two documents is rejected", () => {
      const error = failure(`${MINIMAL_YAML}---\nserver: x\n`);
      expect(error.problems).toEqual([
        { keyPath: "", message: "invalid YAML: the file holds more than one YAML document (MULTIPLE_DOCS)", line: 9, column: 1 },
      ]);
    });
  });

  describe("problem locations", () => {
    const text = [
      "server:", // 1
      "  host: 127.0.0.1", // 2
      "  port: abc", // 3
      "  webhookSecret: ${OUTLINE_MISSING_SECRET}", // 4
      "  oops: 1", // 5
      "outline:", // 6
      "  apiKey: ${OUTLINE_API_KEY}", // 7
      "  baseUrl: ftp://nope", // 8
      "sync:", // 9
      "  targets:", // 10
      "    - kind: document", // 11
      "      collection: Personal", // 12
      "log:", // 13
      "  maxSize: 10x", // 14
      "",
    ].join("\n");

    test("every problem carries its line and column, in file order", () => {
      const error = failure(text);
      const at = error.configPath;
      expect(error.report()).toEqual([
        `${at}:3:3: server.port: port must be a number from 1 to 65535, written as digits like 48127`,
        `${at}:4:3: server.webhookSecret: is \${OUTLINE_MISSING_SECRET}, but that environment variable is not set or is empty`,
        `${at}:5:3: server: Unrecognized key: "oops"`,
        `${at}:8:3: outline.baseUrl: baseUrl must be an http(s) URL`,
        `${at}:11:7: sync.targets.0.document: document is required when kind is "document" (title, urlId or id)`,
        `${at}:14:3: log.maxSize: maxSize must be a whole number followed by k, m or g, like 10m`,
      ]);
      expect(error.exitCode).toBe(2);
      expect(error.message).toBe(error.report().join("\n"));
      expect(error.name).toBe("ConfigError");
    });

    test("a missing key points at the line of its parent", () => {
      const error = failure("outline:\n  baseUrl: https://x.example\n");
      expect(error.problems.filter((problem) => problem.keyPath === "outline.apiKey")).toEqual([
        { keyPath: "outline.apiKey", message: "apiKey is required (at least 20 characters)", line: 1, column: 1 },
      ]);
    });

    test("a missing section has no line to point at", () => {
      const error = failure("server:\n  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}\nsync:\n  targets:\n    - kind: collection\n      collection: Personal\n");
      expect(error.problems).toEqual([{ keyPath: "outline.apiKey", message: "apiKey is required (at least 20 characters)", ...noLine }]);
      expect(error.report()).toEqual([`${error.configPath}: outline.apiKey: apiKey is required (at least 20 characters)`]);
    });

    test("a stray key points at the stray line", () => {
      const text = [
        "server:",
        "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
        "outline:",
        "  apiKey: ${OUTLINE_API_KEY}",
        "sync:",
        "  targets:",
        "    - kind: collection",
        "      collection: Personal",
        "      document: Agents.md",
        "",
      ].join("\n");
      expect(failure(text).problems).toEqual([
        { keyPath: "sync.targets.0", message: 'a target with kind "collection" must not set document', line: 9, column: 7 },
      ]);
    });

    test("an escape inside a target is placed on the path line", () => {
      const error = failure(MINIMAL_YAML.replace("      collection: Personal\n", "      collection: Personal\n      path: ../../etc\n"));
      expect(error.problems).toEqual([
        { keyPath: "sync.targets.0.path", message: 'path must stay inside rootDir (".." is not allowed)', line: 9, column: 7 },
      ]);
    });

    test("a problem later in the file is still reported when an earlier one exists", () => {
      const text = MINIMAL_YAML.replace("server:\n", "server:\n  oops: 1\n").replace("collection: Personal\n", "collection: Personal\n      path: a\\b\n");
      expect(failure(text).problems.map((problem) => problem.keyPath)).toEqual(["server", "sync.targets.0.path"]);
    });

    test("no error text ever contains text from a broken file", () => {
      const wrong = [
        `outline:\n  apiKey: ${FAKE_KEY}\n  apiKey: ${FAKE_SECRET}\n`,
        `outline:\n  apiKey: ${FAKE_SECRET}\n  baseUrl: [${FAKE_KEY}\n`,
        `server:\n  port: ${FAKE_KEY}\n  webhookSecret: ${FAKE_SECRET.slice(0, 5)}\n`,
        `outline:\n  apiKey: !tag ${FAKE_KEY}\n`,
        `outline:\n  apiKey: ${FAKE_KEY}\nsync:\n  targets: *${FAKE_SECRET}\n`,
        `outline:\n  apiKey: ${FAKE_KEY}\n\tsync: x\n`,
        `outline:\n  apiKey: | ${FAKE_SECRET}\n    text\n`,
        `outline:\n  apiKey: >- ${FAKE_KEY}\n    text\n`,
        `%YAML ${FAKE_SECRET}\n---\noutline:\n  apiKey: ${FAKE_KEY}\n`,
        `outline:\n  apiKey: !<${FAKE_SECRET}> ${FAKE_KEY}\n`,
        `outline:\n  apiKey: "${FAKE_KEY}\\q${FAKE_SECRET}"\n`,
        `outline:\n  apiKey: "${FAKE_KEY}\n  webhookSecret: x\n`,
      ];
      for (const text of wrong) {
        const error = failure(text);
        const everything = error.message + error.stack + JSON.stringify(error.problems) + error.report().join("\n");
        expect(everything).not.toContain(FAKE_KEY.slice(2));
        expect(everything).not.toContain(FAKE_SECRET.slice(2));
        expect(error.report().length).toBeGreaterThan(0);
      }
    });
  });

  describe("names echoed in problems", () => {
    test("a stray key with a short, plain name is named so the typo can be fixed", () => {
      expect(failure(MINIMAL_YAML.replace("server:\n", "server:\n  prot: 3000\n")).problems[0]).toEqual({
        keyPath: "server",
        message: 'Unrecognized key: "prot"',
        line: 2,
        column: 3,
      });
      expect(failure(`${MINIMAL_YAML}zz: 1\n`).problems[0]?.message).toBe('Unrecognized key: "zz"');
      expect(failure(`${MINIMAL_YAML}zz: 1\nyy: 2\n`).problems[0]?.message).toBe('Unrecognized keys: "zz", "yy"');
    });

    test("a stray key that may be a pasted secret is located but never named", () => {
      for (const name of [FAKE_KEY, FAKE_SECRET, `prefix ${FAKE_KEY}`, `${FAKE_KEY}-suffix`, "x".repeat(20), "with space", "tab\tname", ""]) {
        const error = failure(`${MINIMAL_YAML}${JSON.stringify(name)}: 1\n`);
        expect(error.problems[0]?.message, JSON.stringify(name)).toBe("has an entry that does not belong here (its name is too long or unusual to show)");
        expect(error.message + JSON.stringify(error.problems), JSON.stringify(name)).not.toContain(FAKE_KEY.slice(2));
        expect(error.message, JSON.stringify(name)).not.toContain(FAKE_SECRET.slice(2));
      }
      const inside = failure(MINIMAL_YAML.replace("collection: Personal\n", `collection: Personal\n      ${JSON.stringify(FAKE_SECRET)}: 1\n`));
      expect(inside.problems[0]).toMatchObject({ keyPath: "sync.targets.0", line: 9, column: 7 });
      expect(inside.report().join("\n")).not.toContain(FAKE_SECRET.slice(2));
    });

    test("a missing variable is named when its name looks like a variable", () => {
      for (const variable of ["A_LONG_UPPER_CASE_NAME", "MY_KEY", "api_key", "_x9"]) {
        expect(failure(MINIMAL_YAML.replace("${OUTLINE_API_KEY}", `\${${variable}}`)).problems[0]?.message).toBe(
          `is \${${variable}}, but that environment variable is not set or is empty`,
        );
      }
    });

    test("a reference whose name may be a pasted secret is reported without the name", () => {
      const error = failure(MINIMAL_YAML.replace("${OUTLINE_API_KEY}", `\${${FAKE_KEY}}`));
      expect(error.problems[0]?.message).toBe("refers to an environment variable that is not set or is empty (its name is too long or unusual to show)");
      expect(error.message).not.toContain(FAKE_KEY.slice(2));
      expect(error.report().join("\n")).not.toContain("ol_api_");
    });
  });

  describe("config file lookup", () => {
    test("--config wins, then the environment variable, then ./config.yaml", () => {
      const dir = tmp("lookup");
      const at = (name: string) => path.join(dir, name);
      expect(resolveConfigPath(at("flag.yaml"), { OUTLINESYNC_CONFIG: "env.yaml" }, dir)).toBe(at("flag.yaml"));
      expect(resolveConfigPath(undefined, { OUTLINESYNC_CONFIG: "env.yaml" }, dir)).toBe(at("env.yaml"));
      expect(resolveConfigPath("   ", { OUTLINESYNC_CONFIG: "env.yaml" }, dir)).toBe(at("env.yaml"));
      expect(resolveConfigPath(undefined, { OUTLINESYNC_CONFIG: "" }, dir)).toBe(at("config.yaml"));
      expect(resolveConfigPath(undefined, {}, dir)).toBe(at("config.yaml"));
    });

    test("the default file is read from the working directory", () => {
      const dir = tmp("default");
      writeConfig(dir, MINIMAL_YAML);
      expect(loadConfig({ env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir }).configPath).toBe(path.join(dir, "config.yaml"));
    });

    test("OUTLINESYNC_CONFIG selects the file", () => {
      const dir = tmp("envcfg");
      writeConfig(dir, MINIMAL_YAML, "other.yaml");
      const env = { ...ENV_WITH_SECRETS, OUTLINESYNC_CONFIG: "other.yaml" };
      expect(loadConfig({ env, runtime: MAC, cwd: dir }).configPath).toBe(path.join(dir, "other.yaml"));
    });

    test("reads process.env when no source is given", () => {
      const dir = tmp("process");
      const file = writeConfig(dir, MINIMAL_YAML);
      process.env.OUTLINE_API_KEY = FAKE_KEY;
      process.env.OUTLINE_WEBHOOK_SECRET = FAKE_SECRET;
      delete process.env.OUTLINESYNC_CONFIG;
      try {
        expect(loadConfig({ configPath: file, runtime: MAC, cwd: dir }).config.outline.apiKey).toBe(FAKE_KEY);
      } finally {
        delete process.env.OUTLINE_API_KEY;
        delete process.env.OUTLINE_WEBHOOK_SECRET;
      }
    });
  });

  describe("resolved paths", () => {
    const custom = `${MINIMAL_YAML}storage:\n  sqlitePath: ./state/db.sqlite\nlog:\n  dir: ~/my-logs\n`.replace(
      "sync:\n",
      "sync:\n  rootDir: ../notes\n",
    );

    test("relative paths are resolved against the working directory and ~ against the home folder", () => {
      const dir = tmp("paths");
      const file = writeConfig(dir, custom);
      const { config } = loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
      expect(config.sync.rootDir).toBe(path.resolve(dir, "../notes"));
      expect(config.storage.sqlitePath).toBe(path.join(dir, "state", "db.sqlite"));
      expect(config.log.dir).toBe("/Users/tester/my-logs");
    });

    test("an absolute path is kept", () => {
      const text = custom.replace("../notes", "/srv/notes").replace("./state/db.sqlite", "/srv/db.sqlite").replace("~/my-logs", "/srv/logs");
      const config = configOf(text);
      expect(config.sync.rootDir).toBe("/srv/notes");
      expect(config.storage.sqlitePath).toBe("/srv/db.sqlite");
      expect(config.log.dir).toBe("/srv/logs");
    });

    test("Linux uses the XDG folders", () => {
      const config = configOf(MINIMAL_YAML, {}, LINUX);
      expect(config.log.dir).toBe("/home/tester/.local/state/outlineSync/log");
      expect(config.storage.sqlitePath).toBe("/home/tester/.local/share/outlineSync/outline-sync.sqlite");
    });

    test("Linux honours XDG_STATE_HOME and XDG_DATA_HOME only when they are absolute", () => {
      const absolute = envOn(LINUX, { XDG_STATE_HOME: "/var/state", XDG_DATA_HOME: "/var/data" });
      expect(configOf(MINIMAL_YAML, {}, absolute).log.dir).toBe("/var/state/outlineSync/log");
      expect(configOf(MINIMAL_YAML, {}, absolute).storage.sqlitePath).toBe("/var/data/outlineSync/outline-sync.sqlite");

      const relative = envOn(LINUX, { XDG_STATE_HOME: "relative/state", XDG_DATA_HOME: "" });
      expect(configOf(MINIMAL_YAML, {}, relative).log.dir).toBe("/home/tester/.local/state/outlineSync/log");
      expect(configOf(MINIMAL_YAML, {}, relative).storage.sqlitePath).toBe("/home/tester/.local/share/outlineSync/outline-sync.sqlite");
    });

    test("OUTLINESYNC_DATA_DIR and OUTLINESYNC_LOG_DIR override the platform folders", () => {
      const runtime = envOn(MAC, { OUTLINESYNC_DATA_DIR: "/data/here", OUTLINESYNC_LOG_DIR: "/logs/here" });
      const config = configOf(MINIMAL_YAML, {}, runtime);
      expect(config.log.dir).toBe("/logs/here");
      expect(config.storage.sqlitePath).toBe("/data/here/outline-sync.sqlite");
    });

    test("in a container, data and logs use /data and /logs and logs go to stdout unless asked otherwise", () => {
      const config = configOf(MINIMAL_YAML, {}, DOCKER);
      expect(config.log).toEqual({ level: "info", dir: "/logs", maxSize: "10m", keepFiles: 5, destination: "stdout" });
      expect(config.storage.sqlitePath).toBe("/data/outline-sync.sqlite");

      expect(configOf(`${MINIMAL_YAML}log:\n  destination: file\n`, {}, DOCKER).log).toMatchObject({ dir: "/logs", destination: "file" });
      expect(configOf(`${MINIMAL_YAML}log:\n  destination: stdout\n`, {}, MAC).log.destination).toBe("stdout");
    });

    test("OUTLINESYNC_IN_DOCKER=1 alone turns on the container defaults", () => {
      const runtime = envOn(LINUX, { OUTLINESYNC_IN_DOCKER: "1" });
      expect(configOf(MINIMAL_YAML, {}, runtime).log).toMatchObject({ dir: "/logs", destination: "stdout" });
    });
  });

  describe("shipped example", () => {
    const envExample = fs.readFileSync(path.join(PROJECT_ROOT, ".env.example"), "utf8");
    const configExample = fs.readFileSync(path.join(PROJECT_ROOT, "config.example.yaml"), "utf8");

    test("config.example.yaml loads as written and matches the schema defaults", () => {
      const file = path.join(PROJECT_ROOT, "config.example.yaml");
      const loaded = loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: PROJECT_ROOT });
      expect(loaded.config).toEqual({
        server: { host: "127.0.0.1", port: 48127, signatureMaxAgeMs: 300_000, webhookSecret: FAKE_SECRET },
        outline: { baseUrl: "https://outline.example.com", apiKey: FAKE_KEY },
        sync: {
          rootDir: path.join(PROJECT_ROOT, "docs"),
          targets: [
            { kind: "document", collection: "Personal", document: "Agents.md", path: "Personal/Agents.md" },
            { kind: "collection", collection: "Personal" },
          ],
          reconcileIntervalSeconds: 300,
          includeTitleHeading: true,
          debounceMs: 1500,
          deletion: { propagate: false },
          conflict: { mode: "overwrite" },
        },
        storage: { sqlitePath: "/Users/tester/Library/Application Support/outlineSync/outline-sync.sqlite" },
        log: { level: "info", dir: "/Users/tester/Library/Logs/outlineSync", maxSize: "10m", keepFiles: 5, destination: "file" },
      });
      expect(loaded.envRefs).toEqual(
        new Map([
          ["server.webhookSecret", "OUTLINE_WEBHOOK_SECRET"],
          ["outline.apiKey", "OUTLINE_API_KEY"],
        ]),
      );
    });

    test("the example sets every setting the schema accepts", () => {
      const keys = [
        "host",
        "port",
        "webhookSecret",
        "signatureMaxAgeMs",
        "baseUrl",
        "apiKey",
        "rootDir",
        "reconcileIntervalSeconds",
        "includeTitleHeading",
        "debounceMs",
        "targets",
        "deletion",
        "propagate",
        "conflict",
        "mode",
        "sqlitePath",
        "level",
        "dir",
        "maxSize",
        "keepFiles",
        "destination",
      ];
      for (const key of keys) expect(configExample, key).toMatch(new RegExp(`^\\s*${key}:`, "m"));
    });

    test("a baseUrl that comes from a variable is normalised after substitution", () => {
      const dir = tmp("cloud");
      const file = writeConfig(dir, MINIMAL_YAML.replace("outline:\n", "outline:\n  baseUrl: ${OUTLINE_BASE_URL}\n"));
      const loaded = loadConfig({ configPath: file, env: { ...ENV_WITH_SECRETS, OUTLINE_BASE_URL: "https://outline.example.com///" }, runtime: MAC, cwd: dir });
      expect(loaded.config.outline.baseUrl).toBe("https://outline.example.com");
      expect(loaded.envRefs.get("outline.baseUrl")).toBe("OUTLINE_BASE_URL");
    });

    test("a baseUrl with a query string is reported on its line, without the value", () => {
      const dir = tmp("query");
      const file = writeConfig(dir, MINIMAL_YAML.replace("outline:\n", `outline:\n  baseUrl: https://outline.example.com/?key=${FAKE_KEY}\n`));
      const caught = (() => {
        try {
          return loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
        } catch (error) {
          return error;
        }
      })() as ConfigError;
      expect(caught).toBeInstanceOf(ConfigError);
      expect(caught.report()).toEqual([
        `${file}:4:3: outline.baseUrl: baseUrl must not contain "?" or "#": it is the address of the instance only, and the app adds the API path itself`,
      ]);
      expect(caught.message + JSON.stringify(caught.problems)).not.toContain(FAKE_KEY.slice(2));
    });

    test("every variable the example refers to is listed in .env.example, empty", () => {
      const names = [...configExample.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)].map((match) => match[1]);
      expect(new Set(names)).toEqual(new Set(["OUTLINE_API_KEY", "OUTLINE_WEBHOOK_SECRET", "OUTLINE_BASE_URL"]));
      for (const name of names) expect(envExample).toContain(`${name}=`);
      expect(envExample.match(/^[A-Z_]+=.*$/gm)).toEqual(["OUTLINE_API_KEY=", "OUTLINE_WEBHOOK_SECRET=", "OUTLINE_BASE_URL="]);
    });
  });
});
