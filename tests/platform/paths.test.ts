import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  APP_DIR_NAME,
  DATA_DIR_ENV,
  DOCKER_ENV,
  LOG_DIR_ENV,
  PRIVATE_DIR_MODE,
  dataDir,
  detectEnvironment,
  ensurePrivateDir,
  isDocker,
  logDir,
  resolvePath,
  type RuntimeEnvironment,
} from "../../src/platform/paths";
import { useTempDirs } from "../helpers";

const runtime = (platform: NodeJS.Platform, env: Record<string, string> = {}, inContainer = false): RuntimeEnvironment => ({
  platform,
  home: platform === "darwin" ? "/Users/tester" : "/home/tester",
  env,
  inContainer,
});

describe("platform folders", () => {
  test("macOS uses the Library folders", () => {
    const mac = runtime("darwin");
    expect(dataDir(mac)).toBe(`/Users/tester/Library/Application Support/${APP_DIR_NAME}`);
    expect(logDir(mac)).toBe(`/Users/tester/Library/Logs/${APP_DIR_NAME}`);
  });

  test("Linux uses the XDG default folders", () => {
    const linux = runtime("linux");
    expect(dataDir(linux)).toBe(`/home/tester/.local/share/${APP_DIR_NAME}`);
    expect(logDir(linux)).toBe(`/home/tester/.local/state/${APP_DIR_NAME}/log`);
  });

  test("Linux honours XDG_DATA_HOME and XDG_STATE_HOME when they are absolute", () => {
    const linux = runtime("linux", { XDG_DATA_HOME: "/mnt/data", XDG_STATE_HOME: "/mnt/state" });
    expect(dataDir(linux)).toBe(`/mnt/data/${APP_DIR_NAME}`);
    expect(logDir(linux)).toBe(`/mnt/state/${APP_DIR_NAME}/log`);
  });

  test("a relative or empty XDG folder is ignored, as the specification requires", () => {
    for (const value of ["relative/data", "", "   ", "~/data"]) {
      const linux = runtime("linux", { XDG_DATA_HOME: value, XDG_STATE_HOME: value });
      expect(dataDir(linux), value).toBe(`/home/tester/.local/share/${APP_DIR_NAME}`);
      expect(logDir(linux), value).toBe(`/home/tester/.local/state/${APP_DIR_NAME}/log`);
    }
  });

  test("a container uses /data and /logs", () => {
    const docker = runtime("linux", {}, true);
    expect(isDocker(docker)).toBe(true);
    expect(dataDir(docker)).toBe("/data");
    expect(logDir(docker)).toBe("/logs");
  });

  test("OUTLINESYNC_IN_DOCKER=1 is detected, other values are not", () => {
    expect(isDocker(runtime("linux", { [DOCKER_ENV]: "1" }))).toBe(true);
    expect(isDocker(runtime("darwin", { [DOCKER_ENV]: "0" }))).toBe(false);
    expect(isDocker(runtime("darwin", { [DOCKER_ENV]: "true" }))).toBe(false);
    expect(isDocker(runtime("darwin", { [DOCKER_ENV]: "" }))).toBe(false);
  });

  test("the explicit folder variables win over every platform default", () => {
    const env = { [DATA_DIR_ENV]: "/srv/data", [LOG_DIR_ENV]: "/srv/logs" };
    for (const current of [runtime("darwin", env), runtime("linux", env), runtime("linux", env, true), runtime("win32", env)]) {
      expect(dataDir(current)).toBe("/srv/data");
      expect(logDir(current)).toBe("/srv/logs");
    }
  });

  test("a blank folder variable counts as unset", () => {
    const linux = runtime("linux", { [DATA_DIR_ENV]: "   ", [LOG_DIR_ENV]: "" });
    expect(dataDir(linux)).toBe(`/home/tester/.local/share/${APP_DIR_NAME}`);
    expect(logDir(linux)).toBe(`/home/tester/.local/state/${APP_DIR_NAME}/log`);
  });

  test("a folder variable starting with ~ is expanded against the home folder", () => {
    const mac = runtime("darwin", { [DATA_DIR_ENV]: "~/my-data", [LOG_DIR_ENV]: "~" });
    expect(dataDir(mac)).toBe("/Users/tester/my-data");
    expect(logDir(mac)).toBe("/Users/tester");
  });

  test("Windows falls back to LOCALAPPDATA", () => {
    const windows = runtime("win32", { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" });
    expect(dataDir(windows)).toBe(path.join("C:\\Users\\tester\\AppData\\Local", APP_DIR_NAME));
    expect(logDir(windows)).toBe(path.join("C:\\Users\\tester\\AppData\\Local", APP_DIR_NAME, "Logs"));
  });

  test("another Unix uses the XDG convention", () => {
    const bsd = runtime("freebsd");
    expect(dataDir(bsd)).toBe(`/home/tester/.local/share/${APP_DIR_NAME}`);
    expect(logDir(bsd)).toBe(`/home/tester/.local/state/${APP_DIR_NAME}/log`);
  });
});

describe("resolvePath", () => {
  const mac = runtime("darwin");

  test("resolves a relative path against the working directory", () => {
    expect(resolvePath("./docs", mac, "/srv/app")).toBe("/srv/app/docs");
    expect(resolvePath("../shared", mac, "/srv/app")).toBe("/srv/shared");
  });

  test("keeps an absolute path", () => {
    expect(resolvePath("/srv/docs", mac, "/srv/app")).toBe("/srv/docs");
  });

  test("expands ~ only at the very start", () => {
    expect(resolvePath("~/notes", mac, "/srv/app")).toBe("/Users/tester/notes");
    expect(resolvePath("~", mac, "/srv/app")).toBe("/Users/tester");
    expect(resolvePath("a/~b", mac, "/srv/app")).toBe("/srv/app/a/~b");
    expect(resolvePath("~other/x", mac, "/srv/app")).toBe("/srv/app/~other/x");
  });

  test("defaults to the current working directory", () => {
    expect(resolvePath("docs", mac)).toBe(path.resolve("docs"));
  });
});

describe("ensurePrivateDir", () => {
  const tmp = useTempDirs();

  test("creates a folder and its parents with mode 700", () => {
    const base = tmp("dirs");
    const dir = path.join(base, "a", "b", "c");
    ensurePrivateDir(dir);
    for (const created of [dir, path.join(dir, "..", "..", "..")]) {
      expect(fs.statSync(created).mode & 0o777).toBe(PRIVATE_DIR_MODE);
    }
  });

  test("is harmless on a folder that already exists", () => {
    const dir = path.join(tmp("dirs"), "existing");
    fs.mkdirSync(dir, { mode: 0o755 });
    ensurePrivateDir(dir);
    expect(fs.statSync(dir).mode & 0o777).toBe(0o755);
  });

  test("throws when a file is in the way", () => {
    const file = path.join(tmp("dirs"), "file");
    fs.writeFileSync(file, "x");
    expect(() => ensurePrivateDir(path.join(file, "child"))).toThrow();
  });
});

describe("detectEnvironment", () => {
  test("describes the running process", () => {
    const detected = detectEnvironment();
    expect(Object.keys(detected).sort()).toEqual(["env", "home", "inContainer", "platform"]);
    expect(detected.platform).toBe(process.platform);
    expect(detected.home.length).toBeGreaterThan(0);
    expect(typeof detected.inContainer).toBe("boolean");
    expect(detectEnvironment().env).toBe(process.env);
  });
});
