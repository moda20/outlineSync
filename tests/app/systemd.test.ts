import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { defaultUnitTemplate, installSystemd, systemdUnit, type SystemdEnvironment, type SystemdServices, type UnitValues } from "../../src/app/systemd";
import { loadDotEnv } from "../../src/config/dotenv";
import { loadConfig, type LoadedConfig } from "../../src/config/loader";
import { resolveSyncRoot } from "../../src/sync/files";
import { ENV_WITH_SECRETS, LINUX, MINIMAL_YAML, PROJECT_ROOT, useTempDirs, writeConfig } from "../helpers";

const INTERPRETER = "/usr/bin/node";
const ENTRY = "/home/tester/outlineSync/dist/index.js";
const tmp = useTempDirs();

// systemd-analyze exists wherever systemd runs (Linux boxes, the CI runner); a Mac has none, so
// the check skips there instead of failing. Found the way a shell finds a program.
const ANALYZE = (process.env.PATH ?? "")
  .split(path.delimiter)
  .filter((dir) => dir !== "")
  .map((dir) => path.join(dir, "systemd-analyze"))
  .find((file) => fs.existsSync(file));

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) }, out: () => out.join(""), err: () => err.join("") };
}

// A config whose folders all live inside the temp dir, so the unit's paths can be checked on disk.
function fixture(dir: string, extra = "") {
  const file = writeConfig(dir, `${MINIMAL_YAML}storage:\n  sqlitePath: ./data/state.sqlite\n${extra}`);
  return loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: { ...LINUX, home: dir }, cwd: dir });
}

// The values install derives from a config, so the rendered unit matches what install writes.
function valuesOf(loaded: LoadedConfig, stateDirectory: boolean): UnitValues {
  return {
    interpreter: INTERPRETER,
    entry: ENTRY,
    configPath: loaded.configPath,
    workingDirectory: path.dirname(loaded.configPath),
    syncRoot: resolveSyncRoot(loaded.config.sync.rootDir),
    databaseDir: path.dirname(loaded.config.storage.sqlitePath),
    logDir: loaded.config.log.dir,
    stateDirectory,
  };
}

// Linux with systemd as the init system and systemctl present: enough for install to reach its
// path checks. The interpreter and the entry are injected, so nothing here depends on the host's Node.
const BOOTED: SystemdEnvironment = {
  platform: "linux",
  home: "/home/tester",
  uid: 1000,
  exists: (file) => file === "/run/systemd/system" || fs.existsSync(file),
  which: () => "/usr/bin/systemctl",
  interpreter: INTERPRETER,
  entry: ENTRY,
};

// The expected unit as one text, with only the lines that change from one config to the next.
function expectedUnit(dir: string, configPath: string, readWritePaths: string, stateDirectory: boolean): string {
  return [
    "[Unit]",
    "Description=outlineSync: keeps local markdown files in step with Outline",
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `WorkingDirectory=${dir}`,
    `EnvironmentFile=-${dir}/.env`,
    `ExecStart=${INTERPRETER} ${ENTRY} start --config ${configPath}`,
    "Restart=on-failure",
    "RestartSec=5",
    "TimeoutStopSec=20",
    "KillSignal=SIGTERM",
    "NoNewPrivileges=yes",
    "",
    "ProtectSystem=strict",
    `ReadWritePaths=${readWritePaths}`,
    ...(stateDirectory ? ["StateDirectory=outlineSync"] : []),
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

describe("the unit the service runs", () => {
  test("the template is found in the repository layout", () => {
    expect(fs.existsSync(defaultUnitTemplate)).toBe(true);
  });

  test("substitutes the machine's paths into the shipped template: the default, a custom log folder, and the env file beside config.yaml", () => {
    const template = fs.readFileSync(defaultUnitTemplate, "utf8");
    const defaultDir = tmp("unit-default");
    const loaded = fixture(defaultDir);
    const text = systemdUnit(template, valuesOf(loaded, true));
    expect(text).toBe(
      expectedUnit(defaultDir, loaded.configPath, `${resolveSyncRoot(loaded.config.sync.rootDir)} ${path.dirname(loaded.config.storage.sqlitePath)}`, true),
    );
    expect(text).not.toContain("#");

    // A log folder of the config's own is listed by hand and StateDirectory is dropped.
    const customDir = tmp("unit-custom");
    const custom = fixture(customDir, "log:\n  dir: ./logs\n");
    const customText = systemdUnit(template, valuesOf(custom, false));
    expect(customText).toBe(
      expectedUnit(
        customDir,
        custom.configPath,
        `${resolveSyncRoot(custom.config.sync.rootDir)} ${path.dirname(custom.config.storage.sqlitePath)} ${custom.config.log.dir}`,
        false,
      ),
    );
    expect(customText).not.toContain("StateDirectory");

    // The environment file the unit points at is the one the app reads beside config.yaml.
    const envDir = tmp("unit-env");
    const envLoaded = fixture(envDir);
    const workingDirectory = path.dirname(envLoaded.configPath);
    const envFile = path.join(workingDirectory, ".env");
    fs.writeFileSync(envFile, "OUTLINE_BASE_URL=https://outline.example.com\n");
    const envText = systemdUnit(template, valuesOf(envLoaded, true));
    // The "-" keeps the file optional for systemd; the path itself is the app's own .env.
    expect(envText.split("\n").find((line) => line.startsWith("EnvironmentFile="))).toBe(`EnvironmentFile=-${envFile}`);

    // loadDotEnv reads <working folder>/.env, and the unit's WorkingDirectory is that folder:
    // one file for the service and a foreground run, not a second XDG path.
    const env: Record<string, string | undefined> = {};
    loadDotEnv(env, workingDirectory);
    expect(env.OUTLINE_BASE_URL).toBe("https://outline.example.com");
  });

  test.skipIf(ANALYZE === undefined)("is accepted by systemd's own parser wherever systemd-analyze is installed", () => {
    const sandbox = tmp("analyze");
    // A config folder like the installer's: every path the unit names exists on disk.
    writeConfig(sandbox, `${MINIMAL_YAML}storage:\n  sqlitePath: ./app-data/state.sqlite\nlog:\n  dir: ./logs\n`);
    for (const folder of ["docs", "app-data", "logs"]) fs.mkdirSync(path.join(sandbox, folder), { recursive: true });

    // The entry is an ExecStart argument and only needs to exist; the interpreter, the first
    // token, is the binary systemd-analyze checks, and the running Bun is always there.
    const entry = fs.existsSync(path.join(PROJECT_ROOT, "dist", "index.js")) ? path.join(PROJECT_ROOT, "dist", "index.js") : import.meta.path;
    const text = systemdUnit(fs.readFileSync(defaultUnitTemplate, "utf8"), {
      interpreter: process.execPath,
      entry,
      configPath: path.join(sandbox, "config.yaml"),
      workingDirectory: sandbox,
      syncRoot: path.join(sandbox, "docs"),
      databaseDir: path.join(sandbox, "app-data"),
      logDir: path.join(sandbox, "logs"),
      stateDirectory: false,
    });
    expect(text).toContain(`EnvironmentFile=-${path.join(sandbox, ".env")}\n`);

    const unit = path.join(sandbox, "outlineSync.service");
    fs.writeFileSync(unit, text);
    const checked = Bun.spawnSync(["systemd-analyze", "verify", "--recursive-errors=no", unit]);
    const said = `${checked.stdout.toString()}${checked.stderr.toString()}`;
    expect(checked.exitCode, `systemd-analyze verify said:\n${said}`).toBe(0);
  });
});

describe("systemd install", () => {
  test("is for Linux only, with the menubar hint on a Mac", () => {
    const dir = tmp("platform");
    const loaded = fixture(dir);
    const run: SystemdServices["run"] = () => ({ code: 0, stdout: "", stderr: "" });

    const mac = capture();
    expect(installSystemd(loaded, mac.io, {}, { environment: { ...BOOTED, platform: "darwin" }, run })).toBe(1);
    expect(mac.err()).toBe('outline-sync: systemd install is for Linux only; use "outline-sync menubar install" instead\n');

    const windows = capture();
    expect(installSystemd(loaded, windows.io, {}, { environment: { ...BOOTED, platform: "win32" }, run })).toBe(1);
    expect(windows.err()).toBe("outline-sync: systemd install is for Linux only\n");
  });

  test("a path with a space is refused instead of written into the unit", () => {
    const dir = tmp("spaces");
    const file = writeConfig(dir, `${MINIMAL_YAML.replace("sync:\n", "sync:\n  rootDir: ./my docs\n")}storage:\n  sqlitePath: ./data/state.sqlite\n`);
    const loaded = loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: { ...LINUX, home: dir }, cwd: dir });
    const out = capture();
    const run: SystemdServices["run"] = () => ({ code: 0, stdout: "", stderr: "" });
    expect(installSystemd(loaded, out.io, {}, { environment: { ...BOOTED, home: dir }, run })).toBe(1);
    expect(out.err()).toBe(
      `outline-sync: the path ${resolveSyncRoot(path.join(dir, "my docs"))} contains a space, which the unit file cannot hold in its directives; move it to a path without spaces\n`,
    );
    expect(fs.existsSync(path.join(dir, ".config"))).toBe(false);
  });
});
