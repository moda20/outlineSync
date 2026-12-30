import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LoadedConfig } from "../config/loader";
import { logTarget } from "../logging/logger";
import { scrubText } from "../logging/scrub";
import { logDir } from "../platform/paths";
import { realEntry } from "../platform/process";
import { atomicWrite, resolveSyncRoot } from "../sync/files";
import { healthOf, readStatusSnapshot } from "./health";
import { lastLine, type ProcessRunner } from "./menubar";
import type { CommandOutput } from "./run";
import { statusPathFor } from "./status";

export const UNIT_FILE_NAME = "outlineSync.service";
// sd_booted() answers the same way: the directory exists only while systemd runs as the init system.
const BOOTED_DIR = "/run/systemd/system";

export interface SystemdEnvironment {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly uid: number;
  readonly exists: (path: string) => boolean;
  readonly which: (program: string) => string | undefined;
  readonly interpreter: string;
  readonly entry: string;
}

export interface SystemdServices {
  readonly environment: SystemdEnvironment;
  readonly run: ProcessRunner;
  // Where the unit template is; a test may point at a copy.
  readonly sourceFile?: string | undefined;
}

// None yet; the shape matches the menubar commands, so one can be added without new wiring.
export interface SystemdCommandOptions {}

// The template sits in deploy/ in a checkout and beside the bundle in every packaged layout.
const TEMPLATE_CANDIDATES = [path.join(import.meta.dirname, "..", "..", "deploy", "systemd", "outlineSync.service.example"), path.join(import.meta.dirname, "systemd", "outlineSync.service.example")];

export const defaultUnitTemplate = TEMPLATE_CANDIDATES.find((file) => existsSync(file)) ?? TEMPLATE_CANDIDATES[0] ?? "";

export function defaultSystemdEnvironment(): SystemdEnvironment {
  return { platform: process.platform, home: os.homedir(), uid: process.getuid?.() ?? 0, exists: existsSync, which: scanPath, interpreter: process.execPath, entry: realEntry() };
}

// A program is found the way a shell finds one: the first folder on PATH that holds it.
function scanPath(program: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (dir === "") continue;
    const candidate = path.join(dir, program);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

export function systemdUnitPath(environment: SystemdEnvironment): string {
  return path.join(environment.home, ".config", "systemd", "user", UNIT_FILE_NAME);
}

export interface UnitValues {
  readonly interpreter: string;
  readonly entry: string;
  readonly configPath: string;
  readonly workingDirectory: string;
  readonly syncRoot: string;
  readonly databaseDir: string;
  // The folder the log is written to; null when the log goes to standard output.
  readonly logDir: string | null;
  // StateDirectory= manages the platform's own state folder, which covers the log only when that is where the log lives.
  readonly stateDirectory: boolean;
}

// The shipped template with this machine's paths in it. INI has no escaping, so a path holding a
// space cannot be written into these directives; the caller refuses one before writing the unit.
// The config file is named on the command line, or the service would run whichever config sits
// beside its WorkingDirectory. The environment file is the .env in that same folder: the app
// reads it from its working directory itself, so systemd points at the one file, with the
// leading "-" keeping it optional.
export function systemdUnit(template: string, values: UnitValues): string {
  const lines: string[] = [];
  for (const line of directiveLines(template)) {
    if (line.startsWith("StateDirectory=") && !values.stateDirectory) continue;
    if (line.startsWith("WorkingDirectory=")) lines.push(`WorkingDirectory=${values.workingDirectory}`);
    else if (line.startsWith("EnvironmentFile=")) lines.push(`EnvironmentFile=-${path.join(values.workingDirectory, ".env")}`);
    else if (line.startsWith("ExecStart=")) lines.push(`ExecStart=${values.interpreter} ${values.entry} start --config ${values.configPath}`);
    else if (line.startsWith("ReadWritePaths=")) lines.push(writablePaths(values));
    else lines.push(line);
  }
  return `${lines.join("\n")}\n`;
}

// Every folder the app writes to must be listed, or ProtectSystem=strict makes the writes fail.
function writablePaths(values: UnitValues): string {
  const writable = [values.syncRoot, values.databaseDir];
  if (values.logDir !== null && !values.stateDirectory) writable.push(values.logDir);
  return `ReadWritePaths=${writable.join(" ")}`;
}

// Comment lines and the blank runs they leave behind are dropped, so the unit holds directives only.
function directiveLines(template: string): string[] {
  const lines: string[] = [];
  for (const raw of template.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim().startsWith("#")) continue;
    if (line === "" && (lines.length === 0 || lines.at(-1) === "")) continue;
    lines.push(line);
  }
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export function installSystemd(loaded: LoadedConfig, io: CommandOutput, _options: SystemdCommandOptions, services: SystemdServices): number {
  const { environment, run } = services;
  if (environment.platform !== "linux") return linuxOnly(io, "install", environment.platform);
  if (environment.which("systemctl") === undefined) {
    io.err(
      "outline-sync: this machine has no systemctl, so it does not run systemd (Alpine, Devuan, Void Linux and similar use other init systems). Run \"outline-sync start\" in the foreground instead, or use your init system's own service tools\n",
    );
    return 1;
  }
  if (!environment.exists(BOOTED_DIR)) {
    io.err(
      "outline-sync: systemd is installed, but it is not the init system of this machine: plain containers and WSL without \"[boot] systemd=true\" in /etc/wsl.conf behave this way. Enable systemd there, or run \"outline-sync start\" in the foreground\n",
    );
    return 1;
  }
  const template = services.sourceFile ?? defaultUnitTemplate;
  if (!environment.exists(template)) {
    io.err("outline-sync: the systemd unit template could not be found next to the app\n");
    return 1;
  }
  let source: string;
  try {
    source = readFileSync(template, "utf8");
  } catch (error) {
    return cannot(io, `cannot read the systemd unit template at ${template}`, error);
  }

  const values = unitValuesOf(loaded, environment);
  const inUnit = [values.interpreter, values.entry, values.configPath, values.workingDirectory, values.syncRoot, values.databaseDir];
  if (values.logDir !== null) inUnit.push(values.logDir);
  const withSpace = inUnit.find((candidate) => candidate.includes(" "));
  if (withSpace !== undefined) {
    io.err(`outline-sync: the path ${withSpace} contains a space, which the unit file cannot hold in its directives; move it to a path without spaces\n`);
    return 1;
  }

  const unit = systemdUnitPath(environment);
  try {
    mkdirSync(path.dirname(unit), { recursive: true, mode: 0o755 });
    atomicWrite(unit, systemdUnit(source, values));
  } catch (error) {
    return cannot(io, `cannot write the systemd unit file to ${unit}`, error);
  }

  const statusFile = statusPathFor(loaded.config.storage.sqlitePath);
  const snapshot = readStatusSnapshot(statusFile);
  const health = healthOf(snapshot.kind === "read" ? snapshot.snapshot : undefined, Date.now());
  // A daemon the service itself started is simply restarted by the swap below; only one started
  // by hand in a terminal is "taken over", and it keeps the port until it stops.
  const shown = run(["systemctl", "--user", "show", "-p", "MainPID", UNIT_FILE_NAME]);
  const mainPid = Number.parseInt(shown.stdout.trim().split("=").at(-1) ?? "", 10);
  const takeover =
    (health.kind === "running" || health.kind === "starting") && !(mainPid > 0)
      ? `  daemon    already running in the foreground (process ${health.pid}); the service takes over when it stops`
      : undefined;

  const wasActive = run(["systemctl", "--user", "is-active", UNIT_FILE_NAME]).code === 0;
  const reloaded = run(["systemctl", "--user", "daemon-reload"]);
  if (reloaded.code !== 0) {
    io.err(
      `outline-sync: the systemd user manager could not be reached from this shell (it needs a real login session). Log in again over ssh, or run: sudo systemctl --user -M ${userName(environment)}@.host status ${UNIT_FILE_NAME}\n`,
    );
    return 1;
  }
  const started = wasActive ? run(["systemctl", "--user", "restart", UNIT_FILE_NAME]) : run(["systemctl", "--user", "enable", "--now", UNIT_FILE_NAME]);
  if (started.code !== 0) {
    io.err(`outline-sync: the service could not be started: ${lastLine(started.stderr) || `exit ${started.code}`}; the unit file stays at ${unit}\n`);
    return 1;
  }
  const linger = run(["loginctl", "enable-linger"]);
  const lines = [
    "systemd service installed",
    `  unit      ${unit}`,
    `  service   ${wasActive ? "restarted" : "enabled and started"}`,
    `  status    systemctl --user status ${UNIT_FILE_NAME}`,
    `  journal   journalctl --user -u ${UNIT_FILE_NAME}`,
    `  app log   ${logTarget(loaded.config.log) ?? "stdout"}`,
    linger.code === 0
      ? "  linger    enabled (the service keeps running after logout)"
      : `  linger    not enabled without sudo; run: sudo loginctl enable-linger ${userName(environment)}`,
  ];
  if (takeover !== undefined) lines.push(takeover);
  lines.push("");
  io.out(lines.map(scrubText).join("\n"));
  return 0;
}

// What the unit needs from the config: the folder it runs in, the folders it writes to and where
// the log goes. A log outside the platform's state folder is listed by hand and StateDirectory is
// dropped, since it would manage the wrong folder.
function unitValuesOf(loaded: LoadedConfig, environment: SystemdEnvironment): UnitValues {
  const logFolder = loaded.config.log.destination === "stdout" ? null : loaded.config.log.dir;
  return {
    interpreter: environment.interpreter,
    entry: environment.entry,
    configPath: loaded.configPath,
    workingDirectory: path.dirname(loaded.configPath),
    syncRoot: resolveSyncRoot(loaded.config.sync.rootDir),
    databaseDir: path.dirname(loaded.config.storage.sqlitePath),
    logDir: logFolder,
    stateDirectory: logFolder !== null && logFolder === platformStateLogDir(environment),
  };
}

// The state folder systemd's StateDirectory= manages for a user service on this machine.
function platformStateLogDir(environment: SystemdEnvironment): string {
  return logDir({ platform: environment.platform, home: environment.home, env: {}, inContainer: false });
}

function userName(environment: SystemdEnvironment): string {
  return path.basename(environment.home);
}

export function uninstallSystemd(_loaded: LoadedConfig, io: CommandOutput, _options: SystemdCommandOptions, services: SystemdServices): number {
  const { environment, run } = services;
  if (environment.platform !== "linux") return linuxOnly(io, "uninstall", environment.platform);
  const unit = systemdUnitPath(environment);
  // A disable that finds no service is not an error here; one that cannot reach the user manager
  // leaves the service running, so the unit file stays for a later uninstall to try again.
  const disabled = run(["systemctl", "--user", "disable", "--now", UNIT_FILE_NAME]);
  if (disabled.code !== 0) {
    io.err(
      `outline-sync: the systemd user manager could not be reached from this shell (it needs a real login session). Log in again over ssh, or run: sudo systemctl --user -M ${userName(environment)}@.host status ${UNIT_FILE_NAME}\n`,
    );
    return 1;
  }
  const removed: string[] = [];
  if (existsSync(unit)) {
    try {
      unlinkSync(unit);
    } catch (error) {
      return cannot(io, `cannot remove ${unit}`, error);
    }
    removed.push(unit);
  }
  const reloaded = run(["systemctl", "--user", "daemon-reload"]);
  if (reloaded.code !== 0) {
    io.err(`outline-sync: systemctl --user daemon-reload failed (${lastLine(reloaded.stderr) || `exit ${reloaded.code}`}); run it again once the user manager is reachable\n`);
  }
  if (removed.length === 0) io.out("systemd service is not installed; nothing to remove\n");
  else io.out(`${["systemd service removed", ...removed.map((item) => `  ${item}`)].map(scrubText).join("\n")}\n`);
  return 0;
}

// A refused write or removal is said in one line, with the place and the system's reason for it.
function cannot(io: CommandOutput, what: string, error: unknown): number {
  const reason = error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? "error") : "error";
  io.err(`outline-sync: ${what} (${reason})\n`);
  return 1;
}

function linuxOnly(io: CommandOutput, action: string, platform: NodeJS.Platform): number {
  const hint = platform === "darwin" ? `; use "outline-sync menubar ${action}" instead` : "";
  io.err(`outline-sync: systemd ${action} is for Linux only${hint}\n`);
  return 1;
}
