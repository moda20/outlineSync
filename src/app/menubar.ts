import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LoadedConfig } from "../config/loader";
import { scrubText } from "../logging/scrub";
import { atomicWrite } from "../sync/files";
import { APP_VERSION } from "../version";
import type { CommandOutput } from "./run";
import { safeConfigPathFor, statusPathFor } from "./status";

export const BUNDLE_NAME = "OutlineSync Menu.app";
export const EXECUTABLE_NAME = "OutlineSyncMenu";
export const LAUNCH_AGENT_LABEL = "dev.moda20.outlineSync.menu";
export const MENUBAR_DIR_ENV = "OUTLINESYNC_MENUBAR_DIR";
const MIN_SYSTEM_VERSION = "13.0";
const MIN_SWIFT_MAJOR = 6;

export interface MenubarEnvironment {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly uid: number;
  readonly env: Readonly<Record<string, string | undefined>>;
}

export interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

// Runs a command to the end and collects what it printed.
export type ProcessRunner = (command: readonly string[]) => RunResult;

export interface MenubarServices {
  readonly environment: MenubarEnvironment;
  readonly run: ProcessRunner;
  // Where the Swift source is; a test may point at a copy.
  readonly sourceFile?: string | undefined;
}

export interface MenubarCommandOptions {
  readonly dest?: string | undefined;
}

// The Swift source sits beside the TypeScript it belongs to; a bundle finds it beside itself instead.
const SOURCE_CANDIDATES = [path.join(import.meta.dirname, "..", "menubar", "main.swift"), path.join(import.meta.dirname, "menubar", "main.swift")];

export const defaultSourceFile = SOURCE_CANDIDATES.find((file) => existsSync(file)) ?? SOURCE_CANDIDATES[0] ?? "";

export function defaultMenubarEnvironment(): MenubarEnvironment {
  return { platform: process.platform, home: os.homedir(), uid: process.getuid?.() ?? 0, env: process.env };
}

const SPAWN_OUTPUT_LIMIT = 64 * 1024 * 1024;

export const spawnRunner: ProcessRunner = (command) => {
  const program = command[0];
  if (program === undefined || program === "") return { code: null, stdout: "", stderr: "no command to run" };
  try {
    const result = spawnSync(program, command.slice(1), { stdio: ["ignore", "pipe", "pipe"], maxBuffer: SPAWN_OUTPUT_LIMIT });
    if (result.error !== undefined) {
      const failure = result.error as NodeJS.ErrnoException;
      return { code: null, stdout: "", stderr: failure.code ?? String(result.error) };
    }
    return { code: result.status, stdout: result.stdout?.toString() ?? "", stderr: result.stderr?.toString() ?? "" };
  } catch (error) {
    return { code: null, stdout: "", stderr: (error as NodeJS.ErrnoException).code ?? String(error) };
  }
};

export function menubarPaths(environment: MenubarEnvironment, dest: string | undefined): { bundle: string; plist: string; loaded: boolean } {
  if (dest !== undefined) return { bundle: path.join(dest, BUNDLE_NAME), plist: path.join(dest, `${LAUNCH_AGENT_LABEL}.plist`), loaded: false };
  const dir = environment.env[MENUBAR_DIR_ENV]?.trim() || path.join(environment.home, "Library", "Application Support", "outlineSync", "menu");
  return { bundle: path.join(dir, BUNDLE_NAME), plist: path.join(environment.home, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`), loaded: true };
}

const lastLine = (text: string): string => scrubText(text.split("\n").map((line) => line.trim()).filter((line) => line !== "").at(-1) ?? "");

export function installMenubar(loaded: LoadedConfig, io: CommandOutput, options: MenubarCommandOptions, services: MenubarServices): number {
  if (services.environment.platform !== "darwin") return macOnly(io, "install");
  const { bundle, plist, loaded: managesLaunchd } = menubarPaths(services.environment, options.dest);
  const { run } = services;
  const version = swiftVersion(run);
  if (version === undefined) {
    io.err("outline-sync: the menu bar helper needs Swift, which is not installed. Install the Xcode Command Line Tools with: xcode-select --install\n");
    return 1;
  }
  if (version.major < MIN_SWIFT_MAJOR) {
    io.err(`outline-sync: the menu bar helper needs Swift ${MIN_SWIFT_MAJOR} or later; this Mac has ${version.text}\n`);
    return 1;
  }

  const dest = path.dirname(bundle);
  const staging = path.join(dest, `.${BUNDLE_NAME}.staging-${randomBytes(4).toString("hex")}`);
  const macOS = path.join(staging, "Contents", "MacOS");
  const executable = path.join(macOS, EXECUTABLE_NAME);
  try {
    mkdirSync(dest, { recursive: true, mode: 0o755 });
    mkdirSync(macOS, { recursive: true, mode: 0o755 });
  } catch (error) {
    return cannot(io, `cannot write the menu bar helper into ${dest}`, error);
  }
  const compiled = run(["swiftc", "-O", "-swift-version", String(MIN_SWIFT_MAJOR), "-target", `${version.triple}-macos${MIN_SYSTEM_VERSION}`, services.sourceFile ?? defaultSourceFile, "-o", executable]);
  if (compiled.code !== 0) {
    discard(staging);
    io.err(`outline-sync: the menu bar helper did not compile${compiled.code === null ? ` (${compiled.stderr})` : ""}\n${tail(compiled.stderr)}\n`);
    return 1;
  }
  try {
    atomicWrite(path.join(staging, "Contents", "Info.plist"), infoPlist());
  } catch (error) {
    discard(staging);
    return cannot(io, `cannot write the menu bar helper into ${dest}`, error);
  }
  const signed = run(["codesign", "--force", "--sign", "-", staging]);
  if (signed.code !== 0) {
    discard(staging);
    io.err(`outline-sync: the menu bar helper could not be signed: ${lastLine(signed.stderr)}\n`);
    return 1;
  }
  try {
    swap(staging, bundle);
  } catch (error) {
    discard(staging);
    return cannot(io, `cannot put the menu bar helper in place at ${bundle}`, error);
  }

  const binary = path.join(bundle, "Contents", "MacOS", EXECUTABLE_NAME);
  const statusFile = statusPathFor(loaded.config.storage.sqlitePath);
  const agentFile = launchAgentPlist(binary, statusFile, safeConfigPathFor(loaded.config.storage.sqlitePath));
  try {
    mkdirSync(path.dirname(plist), { recursive: true, mode: 0o755 });
    atomicWrite(plist, agentFile);
  } catch (error) {
    // The helper itself is in place; only what makes launchd start it is missing.
    return cannot(io, `the menu bar helper is installed at ${bundle}, but its agent file could not be written to ${plist}`, error);
  }

  let started = "not loaded (--dest was given)";
  if (managesLaunchd) {
    run(["launchctl", "bootout", `gui/${services.environment.uid}/${LAUNCH_AGENT_LABEL}`]);
    const bootstrapped = run(["launchctl", "bootstrap", `gui/${services.environment.uid}`, plist]);
    started = bootstrapped.code === 0 ? "loaded; it starts now and at login" : `could not be loaded (${lastLine(bootstrapped.stderr) || `exit ${bootstrapped.code}`}); log in again, or run: launchctl bootstrap gui/${services.environment.uid} ${plist}`;
  }
  io.out(
    [
      "Menu bar helper installed",
      `  app       ${bundle}`,
      `  agent     ${plist}`,
      `  status    ${statusFile}`,
      `  launchd   ${started}`,
      "",
    ].map(scrubText).join("\n"),
  );
  return 0;
}

export function uninstallMenubar(_loaded: LoadedConfig, io: CommandOutput, options: MenubarCommandOptions, services: MenubarServices): number {
  if (services.environment.platform !== "darwin") return macOnly(io, "uninstall");
  const { bundle, plist, loaded } = menubarPaths(services.environment, options.dest);
  if (loaded) services.run(["launchctl", "bootout", `gui/${services.environment.uid}/${LAUNCH_AGENT_LABEL}`]);
  const removed: string[] = [];
  if (existsSync(bundle)) {
    try {
      rmSync(bundle, { recursive: true, force: true });
    } catch (error) {
      return cannot(io, `cannot remove ${bundle}`, error);
    }
    removed.push(bundle);
  }
  if (existsSync(plist)) {
    try {
      unlinkSync(plist);
    } catch (error) {
      return cannot(io, `cannot remove ${plist}`, error);
    }
    removed.push(plist);
  }
  if (removed.length === 0) io.out("Menu bar helper is not installed; nothing to remove\n");
  else io.out(`${["Menu bar helper removed", ...removed.map((item) => `  ${item}`), ""].map(scrubText).join("\n")}\n`);
  return 0;
}

// A refused mkdir or rename is said in one line, with the place and the system's reason for it.
function cannot(io: CommandOutput, what: string, error: unknown): number {
  const reason = error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? "error") : "error";
  io.err(`outline-sync: ${what} (${reason})\n`);
  return 1;
}

function discard(staging: string): void {
  try {
    rmSync(staging, { recursive: true, force: true });
  } catch {
    // the folder could not be created, or it is not ours to remove
  }
}

function macOnly(io: CommandOutput, action: string): number {
  io.err(`outline-sync: menubar ${action} is for macOS only\n`);
  return 1;
}

interface SwiftVersion {
  readonly major: number;
  readonly text: string;
  readonly triple: string;
}

// Undefined when there is no Swift to compile with.
function swiftVersion(run: ProcessRunner): SwiftVersion | undefined {
  const version = run(["swiftc", "--version"]);
  const match = /Swift version (\d+)\.(\d+)\.(\d+)/u.exec(version.stdout);
  if (version.code !== 0 || match === null) return undefined;
  // The compiler's own target for this Mac, with the oldest system the helper supports.
  const info = run(["swiftc", "-print-target-info"]);
  const reported = /"triple"\s*:\s*"([a-z0-9_]+-[a-z0-9_]+)-macosx[\d.]*"/u.exec(info.stdout)?.[1];
  const triple = reported ?? `${process.arch === "x64" ? "x86_64" : "arm64"}-apple`;
  return { major: Number(match[1]), text: match[0].slice("Swift version ".length), triple };
}

// The new bundle takes the old one's place in one step, and the old one goes only then.
function swap(staging: string, bundle: string): void {
  const aside = `${bundle}.old-${randomBytes(4).toString("hex")}`;
  const hadOld = existsSync(bundle);
  if (hadOld) renameSync(bundle, aside);
  try {
    renameSync(staging, bundle);
  } catch (error) {
    if (hadOld) renameSync(aside, bundle);
    throw error;
  }
  if (hadOld) rmSync(aside, { recursive: true, force: true });
}

const tail = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line !== "")
    .slice(-6)
    .map((line) => `  ${scrubText(line)}`)
    .join("\n");

const escape = (text: string): string => text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

const plist = (body: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n${body}</dict>\n</plist>\n`;
const entry = (key: string, value: string): string => `  <key>${key}</key><string>${escape(value)}</string>\n`;

export function infoPlist(): string {
  return plist(
    [
      entry("CFBundleDevelopmentRegion", "en"),
      entry("CFBundleExecutable", EXECUTABLE_NAME),
      entry("CFBundleIdentifier", LAUNCH_AGENT_LABEL),
      entry("CFBundleName", "OutlineSync Menu"),
      entry("CFBundleDisplayName", "OutlineSync Menu"),
      entry("CFBundlePackageType", "APPL"),
      entry("CFBundleShortVersionString", APP_VERSION),
      entry("CFBundleVersion", "1"),
      entry("LSMinimumSystemVersion", MIN_SYSTEM_VERSION),
      "  <key>LSUIElement</key><true/>\n",
      "  <key>NSHighResolutionCapable</key><true/>\n",
    ].join(""),
  );
}

// The helper is told where the status file is, since a config may put the database anywhere.
export function launchAgentPlist(binary: string, statusFile: string, safeConfig: string): string {
  return plist(
    [
      entry("Label", LAUNCH_AGENT_LABEL),
      `  <key>ProgramArguments</key>\n  <array>\n    <string>${escape(binary)}</string>\n  </array>\n`,
      "  <key>EnvironmentVariables</key>\n  <dict>\n",
      `    <key>OUTLINESYNC_STATUS</key><string>${escape(statusFile)}</string>\n`,
      `    <key>OUTLINESYNC_SAFE_CONFIG</key><string>${escape(safeConfig)}</string>\n`,
      "  </dict>\n",
      "  <key>RunAtLoad</key><true/>\n",
      "  <key>KeepAlive</key><true/>\n",
      "  <key>ThrottleInterval</key><integer>10</integer>\n",
      "  <key>ProcessType</key><string>Interactive</string>\n",
    ].join(""),
  );
}
