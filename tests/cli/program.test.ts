import fs from "node:fs";
import path from "node:path";
import { BAD_WEBHOOK_URL_MESSAGE, WILDCARD_URL_MESSAGE } from "../../src/app/webhook";
import { describe, expect, test } from "bun:test";
import { buildProgram, runCli, APP_VERSION, EXIT_FAILURE, EXIT_OK, type CliIO, type CliServices, type LoadedRunner } from "../../src/cli/program";
import { ConfigError, loadConfig, type LoadOptions, type LoadedConfig } from "../../src/config/loader";
import { redactionOf, registerSecret } from "../../src/logging/scrub";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, PROJECT_ROOT, useCleanSecrets, useTempDirs, writeConfig } from "../helpers";

const OUTSIDE = "never-registered-token-0123456789";
type Run = { code: number; out: string; err: string; outLines: string[]; errLines: string[] };

function harness(services?: Partial<CliServices>) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIO = { out: (text) => void out.push(text), err: (text) => void err.push(text) };
  const merged: CliServices = { loadConfig, ...services };
  const run = async (...user: string[]): Promise<Run> => {
    out.length = 0;
    err.length = 0;
    const code = await runCli(["bun", "outline-sync", ...user], io, merged);
    const joinedOut = out.join("");
    const joinedErr = err.join("");
    return { code, out: joinedOut, err: joinedErr, outLines: joinedOut.split("\n"), errLines: joinedErr.split("\n") };
  };
  return { run, out, err, io };
}

const noSecrets = (...texts: string[]) => {
  for (const text of texts) {
    expect(text).not.toContain(FAKE_KEY.slice(2));
    expect(text).not.toContain(FAKE_SECRET.slice(2));
  }
};

describe("runCli", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  const setup = (text = MINIMAL_YAML) => {
    const dir = tmp("cli");
    const file = writeConfig(dir, text);
    const services: CliServices = {
      loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }),
    };
    return { dir, file, services };
  };

  describe("validate", () => {
    test("prints OK and where things will live, and exits 0", async () => {
      const { file, services } = setup();
      const { run } = harness(services);
      const result = await run("validate", "--config", file);
      expect(result.code).toBe(EXIT_OK);
      expect(result.err).toBe("");
      expect(result.outLines[0]).toBe(`Config OK: ${file}`);
      expect(result.outLines.slice(1, 6)).toEqual([
        "  server    127.0.0.1:48127",
        "  outline   https://app.getoutline.com",
        `  sync      ${path.join(path.dirname(file), "docs")} (1 target)`,
        "  database  /Users/tester/Library/Application Support/outlineSync/outline-sync.sqlite",
        "  logs      /Users/tester/Library/Logs/outlineSync/app.log (info, 10m, keep 5)",
      ]);
      noSecrets(result.out, result.err);
    });

    test("pluralises the target count", async () => {
      const { services } = setup(MINIMAL_YAML.replace("targets:\n", "targets:\n    - kind: collection\n      collection: Other\n"));
      const result = await harness(services).run("validate");
      expect(result.code).toBe(EXIT_OK);
      expect(result.out).toContain("(2 targets)");
    });

    test("prints every problem with its line and exits 2", async () => {
      const { services } = setup("server:\n  port: 0\n  webhookSecret: short\n");
      const result = await harness(services).run("validate");
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
      expect(result.errLines[0]).toMatch(/config\.yaml:2:3: server\.port: port must be between 1 and 65535$/);
      expect(result.errLines[1]).toMatch(/config\.yaml:3:3: server\.webhookSecret: webhookSecret must be at least 20 characters$/);
      noSecrets(result.out, result.err);
    });

    test("a missing file is a config problem, not a crash", async () => {
      const { services } = setup();
      const result = await harness(services).run("validate", "--config", path.join(tmp("cli"), "none.yaml"));
      expect(result.code).toBe(2);
      expect(result.err).toContain("config file not found");
    });
  });

  describe("config show", () => {
    test("prints the resolved config as YAML with secrets masked", async () => {
      const { dir, file, services } = setup();
      const result = await harness(services).run("config", "show", "--config", file);
      expect(result.code).toBe(EXIT_OK);
      expect(result.err).toBe("");
      expect(result.outLines[0]).toBe(`# loaded from ${file}`);
      expect(result.out.endsWith("\n")).toBe(true);
      expect(result.outLines.slice(1).filter((line) => /^[a-z]+:$/.test(line))).toEqual(["server:", "outline:", "sync:", "storage:", "log:"]);
      for (const line of [
        "  host: 127.0.0.1",
        "  port: 48127",
        "  signatureMaxAgeMs: 300000",
        "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
        "  baseUrl: https://app.getoutline.com",
        "  apiKey: ${OUTLINE_API_KEY}",
        `  rootDir: ${path.join(dir, "docs")}`,
        "  reconcileIntervalSeconds: 300",
        "  includeTitleHeading: true",
        "  debounceMs: 1500",
        "  sqlitePath: /Users/tester/Library/Application Support/outlineSync/outline-sync.sqlite",
        "  dir: /Users/tester/Library/Logs/outlineSync",
        "  level: info",
        "  maxSize: 10m",
        "  keepFiles: 5",
        "  destination: file",
      ]) {
        expect(result.outLines).toContain(line);
      }
      noSecrets(result.out, result.err);
    });

    test("--json prints the masked resolved config and nothing else", async () => {
      const { dir, file, services } = setup();
      const result = await harness(services).run("config", "show", "--config", file, "--json");
      expect(result.code).toBe(EXIT_OK);
      expect(result.err).toBe("");
      expect(result.out).not.toContain("# loaded from");
      expect(JSON.parse(result.out)).toEqual({
        server: { host: "127.0.0.1", port: 48127, signatureMaxAgeMs: 300_000, webhookSecret: "${OUTLINE_WEBHOOK_SECRET}" },
        outline: { baseUrl: "https://app.getoutline.com", apiKey: "${OUTLINE_API_KEY}" },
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
      noSecrets(result.out, result.err);
    });

    test("a missing config file exits 2 and prints nothing on stdout", async () => {
      const { services } = setup();
      const result = await harness(services).run("config", "show", "--config", path.join(tmp("cli"), "none.yaml"));
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
      expect(result.err).toContain("config file not found");
      noSecrets(result.out, result.err);
    });

    test("masks a secret that was written literally into the file", async () => {
      const text = MINIMAL_YAML.replace("${OUTLINE_API_KEY}", FAKE_KEY).replace("${OUTLINE_WEBHOOK_SECRET}", FAKE_SECRET);
      const { services } = setup(text);
      const yaml = await harness(services).run("config", "show");
      const json = await harness(services).run("config", "show", "--json");
      expect(yaml.out).toContain(`apiKey: <set:ol... len=${FAKE_KEY.length}>`);
      expect(yaml.out).toContain(`webhookSecret: <set:ol... len=${FAKE_SECRET.length}>`);
      noSecrets(yaml.out, yaml.err, json.out, json.err);
    });

    test("a broken config exits 2 and prints nothing on stdout", async () => {
      const { services } = setup("sync:\n  targets: []\n");
      const result = await harness(services).run("config", "show");
      expect(result.code).toBe(2);
      expect(result.out).toBe("");
      expect(result.err).toContain("at least one target is required");
    });

    test("the parent command on its own is a usage error that shows what it offers", async () => {
      const { services } = setup();
      const result = await harness(services).run("config");
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.out).toBe("");
      expect(result.err).toContain("Usage: outline-sync config");
      expect(result.err).toContain("Print the config with secrets masked");
    });
  });

  describe("--config", () => {
    test("is accepted before or after the subcommand", async () => {
      const { file, services } = setup();
      const { run } = harness(services);
      for (const argv of [["--config", file, "validate"], ["validate", "--config", file], ["config", "show", "--config", file], ["--config", file, "config", "show"]]) {
        const result = await run(...argv);
        expect(result.code, argv.join(" ")).toBe(EXIT_OK);
        expect(result.err, argv.join(" ")).toBe("");
      }
    });

    test("selects a config other than the default", async () => {
      const dir = tmp("cli");
      const other = writeConfig(dir, MINIMAL_YAML.replace("collection: Personal", "collection: Other"), "other.yaml");
      writeConfig(dir, "sync:\n  targets: []\n", "config.yaml");
      const services: CliServices = { loadConfig: (options) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) };
      const result = await harness(services).run("validate", "--config", other);
      expect(result.code).toBe(EXIT_OK);
      expect(result.out).toContain(other);
    });

    test("falls back to OUTLINESYNC_CONFIG", async () => {
      const dir = tmp("cli");
      const other = writeConfig(dir, MINIMAL_YAML, "other.yaml");
      const services: CliServices = {
        loadConfig: (options) => loadConfig({ runtime: MAC, cwd: dir, env: { ...ENV_WITH_SECRETS, OUTLINESYNC_CONFIG: "other.yaml" }, ...options }),
      };
      const result = await harness(services).run("validate");
      expect(result.code).toBe(EXIT_OK);
      expect(result.out).toContain(other);
    });
  });

  describe("version and help", () => {
    test("version command, --version and -V print the version and exit 0", async () => {
      const { run } = harness({ loadConfig });
      for (const argv of [["version"], ["--version"], ["-V"]]) {
        const result = await run(...argv);
        expect(result.code, argv.join(" ")).toBe(EXIT_OK);
        expect(result.out, argv.join(" ")).toBe(`${APP_VERSION}\n`);
        expect(result.err, argv.join(" ")).toBe("");
      }
      expect(APP_VERSION).toBe(JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")).version);
    });

    test("--help and -h print the usage on stdout and exit 0", async () => {
      const { run } = harness({ loadConfig });
      for (const argv of [["--help"], ["-h"], ["help"], ["validate", "--help"], ["help", "config", "show"]]) {
        const result = await run(...argv);
        expect(result.code, argv.join(" ")).toBe(EXIT_OK);
        expect(result.out, argv.join(" ")).toContain("Usage:");
        expect(result.err, argv.join(" ")).toBe("");
      }
    });

    test("the help lists exactly the commands that exist", async () => {
      const result = await harness({ loadConfig }).run("--help");
      const listed = result.out.split("Commands:")[1]?.split("\n").filter((line) => line.startsWith("  "));
      expect(listed?.map((line) => line.trim().split(/\s+/)[0])).toEqual(["start", "sync", "reload", "status", "doctor", "validate", "webhook", "menubar", "systemd", "version", "config", "help"]);
    });

    test("the help lists the flags each command accepts", async () => {
      const { run } = harness({ loadConfig });
      const root = await run("--help");
      expect(root.out).toContain("--config <path>");
      expect(root.out).toContain("-V, --version");
      const show = await run("config", "show", "--help");
      expect(show.out).toContain("--json");
      expect(show.out).toContain("Print JSON instead of YAML");
      const validate = await run("validate", "--help");
      expect(validate.out).not.toContain("--json");
      const config = await run("config", "--help");
      expect(config.out).toContain("show [options]");
      const doctor = await run("doctor", "--help");
      expect(doctor.out).toContain("--online");
      expect(doctor.out).toContain("check the webhook and compare the clocks");
      const status = await run("status", "--help");
      expect(status.out).not.toContain("--online");
      expect(status.out).not.toContain("--json");
      const install = await run("menubar", "install", "--help");
      expect(install.out).toContain("--dest <dir>");
      expect(install.out).toContain("without launchd");
      expect(install.out).toContain("--no-daemon");
      const webhook = await run("webhook", "--help");
      expect(webhook.out).toContain("register");
    });
  });

  describe("usage errors", () => {
    const { run } = harness({ loadConfig });

    test("no command prints the usage on stderr and exits 1, without ending the process", async () => {
      const result = await run();
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.out).toBe("");
      expect(result.err).toContain("Usage: outline-sync");
    });

    test("an unknown command exits 1", async () => {
      const result = await run("strt");
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.err).toContain("unknown command 'strt'");
    });

    test("an unknown option exits 1", async () => {
      for (const argv of [["validate", "--nope"], ["--nope"], ["config", "show", "--yaml"]]) {
        const result = await run(...argv);
        expect(result.code, argv.join(" ")).toBe(EXIT_FAILURE);
        expect(result.err, argv.join(" ")).toContain("unknown option");
      }
    });

    test("an option without its value exits 1", async () => {
      const result = await run("--config");
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.err).toContain("--config <path>");
    });

    test("an unexpected argument exits 1", async () => {
      const result = await run("version", "extra");
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.err).toContain("too many arguments");
    });
  });

  describe("failures", () => {
    test("an unexpected error exits 1 with its stack", async () => {
      const services: CliServices = {
        loadConfig: () => {
          throw new TypeError(`boom for ${OUTSIDE}`);
        },
      };
      const result = await harness(services).run("validate");
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.out).toBe("");
      expect(result.errLines[0]).toBe("outline-sync: unexpected error");
      expect(result.err).toContain(`TypeError: boom for ${OUTSIDE}`);
      expect(result.err).toContain("    at ");
    });

    test("a secret that is known to the scrubber is removed from that stack", async () => {
      registerSecret(OUTSIDE);
      const services: CliServices = {
        loadConfig: () => {
          throw new TypeError(`boom for ${OUTSIDE}`);
        },
      };
      const result = await harness(services).run("validate");
      expect(result.err).not.toContain(OUTSIDE.slice(2));
      expect(result.err).toContain(`boom for ${redactionOf(OUTSIDE)}`);
    });

    test("a non-error thrown from a service does not crash the CLI", async () => {
      const services: CliServices = {
        loadConfig: () => {
          throw "just a string";
        },
      };
      const result = await harness(services).run("validate");
      expect(result.code).toBe(EXIT_FAILURE);
      expect(result.err).toContain("Unexpected failure: just a string");
    });

    test("a ConfigError that carries no problems still exits 2", async () => {
      const services: CliServices = {
        loadConfig: () => {
          throw new ConfigError("config.yaml", []);
        },
      };
      const result = await harness(services).run("validate");
      expect(result.code).toBe(2);
      expect(result.err).toBe("");
    });
  });

  describe("buildProgram", () => {
    test("every command reports a usage error through runCli instead of ending the process", async () => {
      const { run } = harness({ loadConfig });
      for (const argv of [[], ["--nope"], ["validate", "--nope"], ["version", "extra"], ["config", "--nope"], ["config", "show", "--nope"], ["status", "--nope"], ["reload", "--nope"], ["doctor", "--nope"], ["webhook"], ["webhook", "register", "--nope"], ["menubar"], ["menubar", "install", "--nope"], ["menubar", "uninstall", "--nope"]]) {
        const result = await run(...argv);
        expect(result.code, argv.join(" ")).toBe(EXIT_FAILURE);
        expect(result.out, argv.join(" ")).toBe("");
        expect(result.err, argv.join(" ")).not.toBe("");
      }
    });

    test("every command writes its help through the given output", () => {
      const seen: string[] = [];
      const io: CliIO = { out: (text) => void seen.push(`out:${text}`), err: (text) => void seen.push(`err:${text}`) };
      const program = buildProgram(io, { loadConfig });
      const commands = [program, ...program.commands, ...program.commands.flatMap((c) => c.commands)];
      for (const command of commands) command.outputHelp();
      expect(seen).toHaveLength(commands.length);
      for (const text of seen) {
        expect(text.startsWith("out:")).toBe(true);
        expect(text).toContain("Usage:");
      }
    });
  });
});

describe("a service that returns a loaded config", () => {
  test("validate and config show both consume the same load", async () => {
    const calls: LoadOptions[] = [];
    const loaded: LoadedConfig = {
      configPath: "/srv/outline/config.yaml",
      envRefs: new Map([["outline.apiKey", "OUTLINE_API_KEY"]]),
      config: {
        server: { host: "127.0.0.1", port: 48127, signatureMaxAgeMs: 300_000, webhookSecret: FAKE_SECRET },
        outline: { baseUrl: "https://outline.example.com", apiKey: FAKE_KEY },
        sync: {
          rootDir: "/srv/docs",
          targets: [{ kind: "collection", collection: "Personal" }],
          reconcileIntervalSeconds: 0,
          includeTitleHeading: false,
          debounceMs: 0,
          deletion: { propagate: false },
          conflict: { mode: "overwrite" },
        },
        storage: { sqlitePath: "/data/outline-sync.sqlite" },
        log: { level: "debug", dir: "/logs", maxSize: "5m", keepFiles: 2, destination: "stdout" },
      },
    };
    const { run } = harness({ loadConfig: (options: LoadOptions) => (calls.push(options), loaded) });
    const validated = await run("--config", "/srv/outline/config.yaml", "validate");
    expect(validated.out).toContain("logs      stdout (debug, 5m, keep 2)");
    const shown = await run("config", "show");
    expect(shown.out).toContain("apiKey: ${OUTLINE_API_KEY}");
    expect(shown.out).toContain(`webhookSecret: <set:ol... len=${FAKE_SECRET.length}>`);
    noSecrets(validated.out, shown.out);
    expect(calls).toEqual([{ configPath: "/srv/outline/config.yaml" }, { configPath: undefined }]);
  });
});

describe("status, doctor, webhook register and menubar through the CLI", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  interface Call {
    readonly command: string;
    readonly configPath: string;
    readonly options: Record<string, unknown>;
  }

  function rig(extra: Partial<CliServices> = {}) {
    const calls: Call[] = [];
    const codes: Record<string, number> = { status: 0, doctor: 0, register: 0, install: 0, uninstall: 0, reload: 0 };
    const note =
      (command: string): LoadedRunner<object> =>
      (loaded, _io, options) =>
        (calls.push({ command, configPath: loaded.configPath, options: { ...options } }), codes[command] ?? 0);
    const services: CliServices = {
      loadConfig,
      status: note("status"),
      reload: note("reload"),
      doctor: note("doctor"),
      registerWebhook: note("register"),
      menubar: (action) => note(action),
      ...extra,
    };
    return { calls, codes, ...(awaited(services)) };
  }

  // The harness of the other describes, bound to a rig.
  function awaited(services: CliServices) {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIO = { out: (text) => void out.push(text), err: (text) => void err.push(text) };
    const run = async (...user: string[]): Promise<{ code: number; out: string; err: string }> => {
      out.length = 0;
      err.length = 0;
      const code = await runCli(["bun", "outline-sync", ...user], io, services);
      return { code, out: out.join(""), err: err.join("") };
    };
    return { run, io };
  }

  test("each command loads the config once and hands it, with its options, to its service; the exit code is the service's", async () => {
    const dir = tmp("wiring");
    const file = writeConfig(dir, MINIMAL_YAML);
    const services: CliServices = { loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) };
    const { calls, codes, run } = rig(services);
    expect((await run("--config", file, "status")).code).toBe(EXIT_OK);
    expect((await run("reload", "--config", file)).code).toBe(EXIT_OK);
    expect((await run("doctor", "--config", file)).code).toBe(EXIT_OK);
    expect((await run("doctor", "--online", "--config", file)).code).toBe(EXIT_OK);
    expect((await run("webhook", "register", "--config", file)).code).toBe(EXIT_OK);
    expect((await run("menubar", "install", "--dest", dir, "--config", file)).code).toBe(EXIT_OK);
    expect((await run("menubar", "uninstall", "--dest", dir, "--config", file)).code).toBe(EXIT_OK);
    expect(calls.map((call) => [call.command, call.options])).toEqual([
      ["status", {}],
      ["reload", {}],
      ["doctor", { online: false }],
      ["doctor", { online: true }],
      ["register", {}],
      ["install", { dest: dir, noDaemon: false }],
      ["uninstall", { dest: dir }],
    ]);
    for (const call of calls) {
      expect(call.configPath).toBe(file);
      expect(call.options).not.toHaveProperty("config");
    }
    expect((await run("menubar", "install", "--no-daemon", "--config", file)).code).toBe(EXIT_OK);
    expect(calls.at(-1)?.options).toEqual({ noDaemon: true });

    codes.status = 1;
    codes.reload = 1;
    codes.doctor = 2;
    codes.register = 1;
    codes.install = 1;
    expect((await run("status", "--config", file)).code).toBe(EXIT_FAILURE);
    expect((await run("reload", "--config", file)).code).toBe(EXIT_FAILURE);
    expect((await run("doctor", "--config", file)).code).toBe(2);
    expect((await run("webhook", "register", "--config", file)).code).toBe(EXIT_FAILURE);
    expect((await run("menubar", "install", "--config", file)).code).toBe(EXIT_FAILURE);
  });

  test("a broken config exits 2 before any of them runs", async () => {
    const dir = tmp("wiring-broken");
    writeConfig(dir, "sync:\n  targets: []\n");
    const { calls, run } = rig({ loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) });
    for (const argv of [["status"], ["doctor"], ["doctor", "--online"], ["webhook", "register"], ["menubar", "install"], ["menubar", "uninstall"]]) {
      const result = await run(...argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.err, argv.join(" ")).toContain("at least one target is required");
    }
    expect(calls).toEqual([]);
  });

  test("on another platform both menubar commands say so and exit 1, without compiling anything", async () => {
    const dir = tmp("wiring-linux");
    writeConfig(dir, MINIMAL_YAML);
    const { run } = rig({ loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }), platform: "linux", menubar: undefined });
    for (const argv of [["menubar", "install"], ["menubar", "uninstall", "--dest", dir]]) {
      const result = await run(...argv);
      expect(result.code, argv.join(" ")).toBe(EXIT_FAILURE);
      expect(result.out, argv.join(" ")).toBe("");
      expect(result.err, argv.join(" ")).toMatch(/^outline-sync: menubar (install|uninstall) is for macOS only\n$/);
    }
  });

  test("systemd install and uninstall reach their seam with the loaded config, and the exit code is the service's", async () => {
    const dir = tmp("wiring-systemd");
    const file = writeConfig(dir, MINIMAL_YAML);
    const calls: Call[] = [];
    const codes: Record<string, number> = {};
    const note =
      (action: "install" | "uninstall"): LoadedRunner<object> =>
      (loaded, _io, options) =>
        (calls.push({ command: action, configPath: loaded.configPath, options: { ...options } }), codes[action] ?? 0);
    const { run } = awaited({ loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }), systemd: note });
    expect((await run("systemd", "install", "--config", file)).code).toBe(EXIT_OK);
    expect((await run("systemd", "uninstall", "--config", file)).code).toBe(EXIT_OK);
    expect(calls.map((call) => [call.command, call.configPath, call.options])).toEqual([
      ["install", file, {}],
      ["uninstall", file, {}],
    ]);
    codes.install = 1;
    codes.uninstall = 2;
    expect((await run("systemd", "install", "--config", file)).code).toBe(EXIT_FAILURE);
    expect((await run("systemd", "uninstall", "--config", file)).code).toBe(2);
  });

  test("status really runs with no store behind it and exits 1; the real status line carries no secret", async () => {
    const dir = tmp("wiring-real");
    const file = writeConfig(dir, `${MINIMAL_YAML}storage:\n  sqlitePath: ./data/state.sqlite\n`);
    const services: CliServices = { loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) };
    const { run } = rig({ ...services, status: undefined });
    const empty = await run("status", "--config", file);
    expect(empty.code).toBe(EXIT_FAILURE);
    expect(empty.out).toBe("");
    expect(empty.err).toContain("nothing to show yet");
    const { StatusFile } = await import("../../src/app/status");
    new StatusFile(path.join(dir, "data", "status.json"), path.join(dir, "docs"), null).update({ state: "stopped", server: `admin:${FAKE_KEY}@127.0.0.1:1` });
    const shown = await run("status", "--config", file);
    expect(shown.code).toBe(EXIT_OK);
    expect(shown.out.split("\n").slice(0, 2)).toEqual(["outline-sync stopped", `  version ${APP_VERSION}`]);
    expect(shown.out).toContain(`  database   ${path.join(dir, "data", "state.sqlite")}`);
    noSecrets(shown.out, shown.err);
  });

  test("the real reload command with no daemon for the config says so and exits 1, taking no lock", async () => {
    const dir = tmp("wiring-reload");
    const file = writeConfig(dir, `${MINIMAL_YAML}storage:\n  sqlitePath: ./data/state.sqlite\n`);
    const services: CliServices = { loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) };
    const { run } = rig({ ...services, reload: undefined });
    const result = await run("reload", "--config", file);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.out).toBe("");
    expect(result.err).toBe('outline-sync: no running daemon for this config; a one-shot "outline-sync sync" picks the file up on its own\n');
    expect(fs.existsSync(path.join(dir, "data"))).toBe(false);
  });

  test("the real reload command with a broken config exits 2 before anything is signalled", async () => {
    const dir = tmp("wiring-reload-broken");
    writeConfig(dir, "sync:\n  targets: []\n");
    const { calls, run } = rig({ loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }), reload: undefined });
    const result = await run("reload");
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err).toContain("at least one target is required");
    expect(calls).toEqual([]);
  });

  test("doctor really runs offline with --config and prints one line per check plus a summary", async () => {
    const dir = tmp("wiring-doctor");
    const file = writeConfig(dir, `${MINIMAL_YAML}storage:\n  sqlitePath: ./data/state.sqlite\nlog:\n  dir: ./logs\n`);
    const { run } = rig({ loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }), doctor: undefined });
    const result = await run("doctor", "--config", file);
    expect(result.code).toBe(EXIT_OK);
    expect(result.err).toBe("");
    const lines = result.out.split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(10);
    expect(lines.slice(0, 8).every((line) => /^(PASS|WARN|FAIL) {1,5}\S/.test(line))).toBe(true);
    expect(lines[8]).toBe("7 passed, 1 warning, 0 failed");
    expect(lines[9]).toBe("Offline checks only. Add --online to check Outline, the webhook and the clock.");
    noSecrets(result.out);
  });

  test("the real commands wrap a failure the app expected in one line on stderr", async () => {
    const dir = tmp("wiring-failure");
    const file = writeConfig(dir, MINIMAL_YAML.replace("server:\n", "server:\n  host: 0.0.0.0\n"));
    const { run } = rig({ loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }), registerWebhook: undefined });
    const result = await run("webhook", "register", "--config", file);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.out).toBe("");
    expect(result.err).toBe(`outline-sync: server.host is "0.0.0.0", which names every interface, not one address Outline can POST to. Set 0.0.0.0 only when this app runs in a container, and give the machine's reachable address (its LAN IP or host name) to "webhook register --url" instead (DOCKER.md). Outside a container, set server.host to this machine's reachable address, such as its LAN IP.\n`);
  });

  test("webhook register --url reaches its service, and a bad address is refused with exit 1 and nothing asked of Outline", async () => {
    const dir = tmp("wiring-url");
    const file = writeConfig(dir, MINIMAL_YAML.replace("server:\n", "server:\n  host: 0.0.0.0\n"));
    const loader = { loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) };
    const wired = rig(loader);
    expect((await wired.run("webhook", "register", "--config", file, "--url", "http://192.168.100.29:48127/webhook")).code).toBe(EXIT_OK);
    expect(wired.calls.map((call) => [call.command, call.options])).toEqual([["register", { url: "http://192.168.100.29:48127/webhook" }]]);

    const real = rig({ ...loader, registerWebhook: undefined });
    for (const url of ["192.168.100.29:48127/webhook", "ftp://192.168.100.29/webhook", "http://user:pass@192.168.100.29/webhook", "https://hooks.example.com/webhook?token=abc", "https://hooks.example.com/webhook#x", "  ", "http://192.168.100.29/web hook", "http://192.168.100.29/webhook/", "http://192.168.100.29:/webhook", "http:192.168.100.29/webhook"]) {
      const result = await real.run("webhook", "register", "--config", file, "--url", url);
      expect(result.code, url).toBe(EXIT_FAILURE);
      expect(result.out, url).toBe("");
      expect(result.err, url).toBe(BAD_WEBHOOK_URL_MESSAGE);
    }
    const wildcard = await real.run("webhook", "register", "--config", file, "--url", "http://0.0.0.0:48127/webhook");
    expect([wildcard.code, wildcard.out, wildcard.err]).toEqual([EXIT_FAILURE, "", WILDCARD_URL_MESSAGE]);
  });
});
