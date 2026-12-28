import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const APP_DIR_NAME = "outlineSync";
export const DATA_DIR_ENV = "OUTLINESYNC_DATA_DIR";
export const LOG_DIR_ENV = "OUTLINESYNC_LOG_DIR";
export const DOCKER_ENV = "OUTLINESYNC_IN_DOCKER";
export const PRIVATE_DIR_MODE = 0o700;

const DOCKER_MARKER = "/.dockerenv";
const DOCKER_DATA_DIR = "/data";
const DOCKER_LOG_DIR = "/logs";

export interface RuntimeEnvironment {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly inContainer: boolean;
}

export function detectEnvironment(): RuntimeEnvironment {
  return {
    platform: process.platform,
    home: os.homedir(),
    env: process.env,
    inContainer: existsSync(DOCKER_MARKER),
  };
}

export function isDocker(runtime: RuntimeEnvironment): boolean {
  return runtime.inContainer || runtime.env[DOCKER_ENV] === "1";
}

export function dataDir(runtime: RuntimeEnvironment): string {
  const override = nonBlank(runtime.env[DATA_DIR_ENV]);
  if (override !== undefined) return resolvePath(override, runtime);
  if (isDocker(runtime)) return DOCKER_DATA_DIR;
  return path.join(platformDataRoot(runtime), APP_DIR_NAME);
}

export function logDir(runtime: RuntimeEnvironment): string {
  const override = nonBlank(runtime.env[LOG_DIR_ENV]);
  if (override !== undefined) return resolvePath(override, runtime);
  if (isDocker(runtime)) return DOCKER_LOG_DIR;
  return path.join(...logPathParts(runtime));
}

export function resolvePath(value: string, runtime: RuntimeEnvironment, cwd: string = process.cwd()): string {
  const home = runtime.home;
  const expanded = value === "~" ? home : value.startsWith("~/") ? path.join(home, value.slice(2)) : value;
  return path.resolve(cwd, expanded);
}

export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

function platformDataRoot(runtime: RuntimeEnvironment): string {
  switch (runtime.platform) {
    case "darwin":
      return path.join(runtime.home, "Library", "Application Support");
    case "win32":
      return nonBlank(runtime.env.LOCALAPPDATA) ?? runtime.home;
    default:
      return absoluteOr(runtime.env.XDG_DATA_HOME, path.join(runtime.home, ".local", "share"));
  }
}

function logPathParts(runtime: RuntimeEnvironment): string[] {
  switch (runtime.platform) {
    case "darwin":
      return [runtime.home, "Library", "Logs", APP_DIR_NAME];
    case "win32":
      return [nonBlank(runtime.env.LOCALAPPDATA) ?? runtime.home, APP_DIR_NAME, "Logs"];
    default:
      return [absoluteOr(runtime.env.XDG_STATE_HOME, path.join(runtime.home, ".local", "state")), APP_DIR_NAME, "log"];
  }
}

function absoluteOr(value: string | undefined, fallback: string): string {
  const candidate = nonBlank(value);
  return candidate !== undefined && path.isAbsolute(candidate) ? candidate : fallback;
}
