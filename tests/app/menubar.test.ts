import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { defaultMenubarEnvironment, defaultSourceFile, installMenubar, BUNDLE_NAME, EXECUTABLE_NAME, launchAgentPlist, LAUNCH_AGENT_LABEL, menubarPaths, spawnRunner, uninstallMenubar, type MenubarEnvironment, type ProcessRunner } from "../../src/app/menubar";
import { loadConfig } from "../../src/config/loader";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MINIMAL_YAML, useTempDirs, writeConfig } from "../helpers";

const MAC: MenubarEnvironment = { platform: "darwin", home: "/Users/tester", uid: 501, env: {} };
// The real tools exist only on a Mac: GitHub's Linux runners ship a Swift that cannot target macOS and have no codesign or plutil, so a swiftc on PATH alone is not enough.
const macToolchain = process.platform === "darwin" && spawnRunner(["swiftc", "--version"]).code === 0;

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) }, out: () => out.join(""), err: () => err.join("") };
}

function setup(dir: string, sqlitePath = "./data/state.sqlite") {
  const file = writeConfig(dir, `${MINIMAL_YAML}storage:\n  sqlitePath: ${sqlitePath}\n`);
  return loadConfig({ configPath: file, env: ENV_WITH_SECRETS, runtime: { platform: "darwin", home: "/Users/tester", env: {}, inContainer: false }, cwd: dir });
}

// The real tools, with every command recorded.
function recording(): { run: ProcessRunner; commands: string[][] } {
  const commands: string[][] = [];
  return { commands, run: (command) => (commands.push([...command]), spawnRunner(command)) };
}

const plistValue = (file: string, key: string): string => Bun.spawnSync(["plutil", "-extract", key, "raw", file]).stdout.toString().trim();

describe("menubar install with the real compiler", () => {
  const tmp = useTempDirs();

  test("builds a signed bundle and an agent file, runs the binary's check mode, never calls launchctl, and removes it all again", async () => {
    if (!macToolchain) return;
    const dir = tmp("install");
    const dest = path.join(dir, "menu");
    const loaded = setup(dir);
    const out = capture();
    const tools = recording();
    const code = installMenubar(loaded, out.io, { dest }, { environment: MAC, run: tools.run });
    expect([code, out.err()]).toEqual([0, ""]);

    const { bundle, plist } = menubarPaths(MAC, dest);
    expect(bundle).toBe(path.join(dest, BUNDLE_NAME));
    const executable = path.join(bundle, "Contents", "MacOS", EXECUTABLE_NAME);
    expect(fs.readdirSync(dest).sort()).toEqual([BUNDLE_NAME, `${LAUNCH_AGENT_LABEL}.plist`]);
    expect(fs.readdirSync(path.join(bundle, "Contents")).sort()).toEqual(["Info.plist", "MacOS", "_CodeSignature"]);
    const binary = fs.readFileSync(executable);
    expect(binary.length).toBeGreaterThan(50_000);
    expect(binary.subarray(0, 4)).toEqual(Buffer.from([0xcf, 0xfa, 0xed, 0xfe]));
    expect(binary.includes(Buffer.from("NSStatusItem"))).toBe(true);
    expect(binary.toString("latin1")).not.toContain("import AppKit");

    const info = path.join(bundle, "Contents", "Info.plist");
    expect(plistValue(info, "LSUIElement")).toBe("true");
    expect(plistValue(info, "CFBundleExecutable")).toBe(EXECUTABLE_NAME);
    expect(plistValue(info, "LSMinimumSystemVersion")).toBe("13.0");
    expect(plistValue(info, "CFBundleIdentifier")).toBe(LAUNCH_AGENT_LABEL);
    expect(Bun.spawnSync(["codesign", "--verify", bundle]).exitCode).toBe(0);

    expect(plistValue(plist, "Label")).toBe(LAUNCH_AGENT_LABEL);
    expect(plistValue(plist, "ThrottleInterval")).toBe("10");
    expect(plistValue(plist, "ProcessType")).toBe("Interactive");
    const text = fs.readFileSync(plist, "utf8");
    for (const part of ["<key>RunAtLoad</key><true/>", "<key>KeepAlive</key><true/>", `<string>${executable}</string>`, `<string>${path.join(dir, "data", "status.json")}</string>`, `<string>${path.join(dir, "data", "config.safe.json")}</string>`]) {
      expect(text).toContain(part);
    }
    for (const secret of [FAKE_KEY.slice(2), FAKE_SECRET.slice(2)]) {
      expect(text).not.toContain(secret);
      expect(fs.readFileSync(info, "utf8")).not.toContain(secret);
      expect(out.out()).not.toContain(secret);
    }
    expect(out.out()).toContain("Menu bar helper installed\n");
    expect(out.out()).toContain("  launchd   not loaded (--dest was given)\n");

    expect(tools.commands.map((command) => command[0])).toEqual(["swiftc", "swiftc", "swiftc", "codesign"]);
    expect(tools.commands[2]).toEqual(["swiftc", "-O", "-swift-version", "6", "-target", `${process.arch === "x64" ? "x86_64" : "arm64"}-apple-macos13.0`, defaultSourceFile, "-o", expect.stringMatching(/\.OutlineSync Menu\.app\.staging-[0-9a-f]{8}\/Contents\/MacOS\/OutlineSyncMenu$/)]);

    const statusFile = path.join(dir, "status.json");
    const none = path.join(dir, "none.json");
    const check = (status: Record<string, unknown>, safeConfig = none): string[] => {
      fs.writeFileSync(statusFile, JSON.stringify(status));
      const result = Bun.spawnSync([executable, "--check"], { env: { OUTLINESYNC_STATUS: statusFile, OUTLINESYNC_SAFE_CONFIG: safeConfig }, stdout: "pipe" });
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().split("\n");
    };
    const now = new Date().toISOString();
    const nowMs = Date.now();
    const at = (statusAt: string) => ({ state: "stopped", pid: 1, lastSync: { at: statusAt, trigger: "manual" }, docs: 12, collections: 2, logFile: null });
    expect(check(at(now))).toEqual(["state=stopped", "title=outlineSync is stopped", "detail=last sync just now", "documents=12", "collections=2", `last_sync=${now}`, "log=", `config=${none} missing`, ""]);

    // The helper reads the timestamps the app really writes, with fractional seconds.
    const beat = (heartbeatAt: string, pid = process.pid) => ({ state: "running", pid, startedAt: now, heartbeatAt, lastSync: { at: now, trigger: "manual" }, docs: 12, collections: 2, logFile: null });
    expect(check(beat(new Date(nowMs).toISOString()))).toContain("state=running");
    expect(check(beat(new Date(nowMs).toISOString()))).toContain("title=outlineSync is running");
    expect(check(beat(new Date(nowMs).toISOString()))).toContain(`detail=process ${process.pid}, up 0 m, last beat just now`);
    const stale = check(beat(new Date(nowMs - 120_000).toISOString()));
    expect(stale).toContain("state=error");
    expect(stale).toContain("title=outlineSync is not responding");
    expect(stale).toContain(`detail=process ${process.pid} is alive but last reported 2 m ago; it may be hung`);
    const gone = check(beat(new Date(nowMs).toISOString(), 2_147_483_646));
    expect(gone).toContain("state=error");
    expect(gone).toContain("title=outlineSync stopped unexpectedly");
    expect(gone).toContain("detail=process 2147483646 is gone; it crashed or was killed");

    const safeConfig = path.join(dir, "config.safe.json");
    fs.writeFileSync(safeConfig, JSON.stringify({ outline: { apiKey: "${OUTLINE_API_KEY}" } }));
    expect(check(at(now), safeConfig)).toContain(`config=${safeConfig} readable`);

    const removed = capture();
    expect(uninstallMenubar(loaded, removed.io, { dest }, { environment: MAC, run: tools.run })).toBe(0);
    expect(fs.existsSync(dest) && fs.readdirSync(dest)).toEqual([]);
    expect(tools.commands.some((command) => command[0] === "launchctl")).toBe(false);
    const again = capture();
    expect(uninstallMenubar(loaded, again.io, { dest }, { environment: MAC, run: tools.run })).toBe(0);
    expect(again.out()).toBe("Menu bar helper is not installed; nothing to remove\n");
  }, 60_000);
});

describe("menubar without a compiler", () => {
  const tmp = useTempDirs();

  const scripted = (answers: Record<string, { code: number | null; stdout?: string; stderr?: string } | "throw">): ProcessRunner => {
    const run: ProcessRunner = (command) => {
      const answer = answers[command[0] === "swiftc" && command.includes("--version") ? "version" : (command[0] ?? "")];
      if (answer === undefined) return { code: 0, stdout: "", stderr: "" };
      if (answer === "throw") throw Object.assign(new Error("not found"), { code: "ENOENT" });
      return { code: answer.code, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
    };
    return (command) => {
      try {
        return run(command);
      } catch (error) {
        return { code: null, stdout: "", stderr: (error as NodeJS.ErrnoException).code ?? String(error) };
      }
    };
  };

  test("without Swift it says how to get it and touches nothing", () => {
    const dir = tmp("noswift");
    const out = capture();
    const run = scripted({ version: "throw" });
    expect(installMenubar(setup(dir), out.io, { dest: path.join(dir, "menu") }, { environment: MAC, run })).toBe(1);
    expect(out.out()).toBe("");
    expect(out.err()).toBe("outline-sync: the menu bar helper needs Swift, which is not installed. Install the Xcode Command Line Tools with: xcode-select --install\n");
    expect(fs.existsSync(path.join(dir, "menu"))).toBe(false);
  });

  test("a Swift older than 6 is refused by version, and a compiler error shows its last lines", () => {
    const dir = tmp("oldswift");
    const old = capture();
    const run = scripted({ version: { code: 0, stdout: "Apple Swift version 5.10.0 (swiftlang)" } });
    expect(installMenubar(setup(dir), old.io, { dest: path.join(dir, "a") }, { environment: MAC, run })).toBe(1);
    expect(old.err()).toContain("needs Swift 6 or later; this Mac has 5.10");

    const broken = capture();
    const failing = scripted({
      version: { code: 0, stdout: "Apple Swift version 6.1.2 (swiftlang-6.1.2)" },
      swiftc: { code: 1, stdout: "", stderr: `main.swift:9:3: error: no exact matches in call to initializer\n  note: candidate requires\n${FAKE_SECRET}\n` },
    });
    expect(installMenubar(setup(dir), broken.io, { dest: path.join(dir, "b") }, { environment: MAC, run: failing })).toBe(1);
    expect(broken.err()).toContain("the menu bar helper did not compile\n  main.swift:9:3: error: no exact matches");
    expect(broken.err()).not.toContain(FAKE_SECRET.slice(2));
    expect(fs.existsSync(path.join(dir, "b"))).toBe(true);
    expect(fs.readdirSync(path.join(dir, "b"))).toEqual([]);
  });

  test("without --dest the agent file goes to LaunchAgents and launchd is asked to load it", () => {
    const dir = tmp("agent");
    const loaded = setup(dir);
    const out = capture();
    const calls: string[][] = [];
    const recording = (inner: ProcessRunner): ProcessRunner => (command) => (calls.push([...command]), inner(command));
    const run = recording(scripted({ version: { code: 0, stdout: "Apple Swift version 6.1.2 (x)" }, swiftc: { code: 0, stdout: '{"target":{"unversionedTriple":"x86_64-apple-macos"}}' } }));
    expect(installMenubar(loaded, out.io, {}, { environment: { ...MAC, home: dir, env: { OUTLINESYNC_MENUBAR_DIR: dir } }, run })).toBe(0);
    expect(out.out()).toContain(`  app       ${path.join(dir, BUNDLE_NAME)}\n`);
    expect(out.out()).toContain(`  agent     ${path.join(dir, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`)}\n`);
    expect(out.out()).toContain("  launchd   loaded; it starts now and at login\n");
    expect(calls.at(-2)).toEqual(["launchctl", "bootout", `gui/501/${LAUNCH_AGENT_LABEL}`]);
    expect(calls.at(-1)).toEqual(["launchctl", "bootstrap", "gui/501", path.join(dir, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`)]);

    const failed = capture();
    const refusing = recording(scripted({ version: { code: 0, stdout: "Apple Swift version 6.1.2 (x)" }, launchctl: { code: 5, stderr: "Bootstrap failed: 5: Input/output error\n" } }));
    expect(installMenubar(loaded, failed.io, {}, { environment: { ...MAC, home: dir, env: { OUTLINESYNC_MENUBAR_DIR: dir } }, run: refusing })).toBe(0);
    expect(failed.out()).toContain("could not be loaded (Bootstrap failed: 5: Input/output error); log in again, or run: launchctl bootstrap gui/501 ");
  });

  test("installing over an existing bundle replaces it whole and leaves nothing aside", () => {
    const dir = tmp("reinstall");
    const dest = path.join(dir, "menu");
    const loaded = setup(dir);
    const run = scripted({ version: { code: 0, stdout: "Apple Swift version 6.1.2 (x)" } });
    expect(installMenubar(loaded, capture().io, { dest }, { environment: MAC, run })).toBe(0);
    const { bundle } = menubarPaths(MAC, dest);
    fs.writeFileSync(path.join(bundle, "Contents", "old-marker"), "old");
    const second = capture();
    expect(installMenubar(loaded, second.io, { dest }, { environment: MAC, run })).toBe(0);
    expect(second.err()).toBe("");
    expect(fs.readdirSync(dest).sort()).toEqual([BUNDLE_NAME, `${LAUNCH_AGENT_LABEL}.plist`]);
    expect(fs.existsSync(path.join(bundle, "Contents", "old-marker"))).toBe(false);
    expect(fs.existsSync(path.join(bundle, "Contents", "Info.plist"))).toBe(true);
  });

  test("the default folder is under Application Support unless the environment names one", () => {
    expect(menubarPaths(MAC, undefined).bundle).toBe("/Users/tester/Library/Application Support/outlineSync/menu/OutlineSync Menu.app");
    expect(menubarPaths({ ...MAC, env: { OUTLINESYNC_MENUBAR_DIR: " /opt/menu " } }, undefined).bundle).toBe("/opt/menu/OutlineSync Menu.app");
    expect(menubarPaths({ ...MAC, env: { OUTLINESYNC_MENUBAR_DIR: "" } }, undefined).plist).toBe(`/Users/tester/Library/LaunchAgents/${LAUNCH_AGENT_LABEL}.plist`);
    expect(defaultMenubarEnvironment()).toMatchObject({ platform: process.platform, home: process.env.HOME ?? "" });
  });

  test("the agent file escapes what XML reserves", () => {
    const text = launchAgentPlist("/a/b&c.app/MacOS/Menu", "/x/status.json", "/y/<config>.json");
    expect(text).toContain("<string>/a/b&amp;c.app/MacOS/Menu</string>");
    expect(text).toContain("<string>/y/&lt;config&gt;.json</string>");
    expect(text).toContain("<key>OUTLINESYNC_STATUS</key><string>/x/status.json</string>");
  });
});

describe("menubar on another platform", () => {
  test("install and uninstall both say it is for macOS only and exit 1", () => {
    const out = capture();
    const linux = { ...defaultMenubarEnvironment(), platform: "linux" as const };
    expect(installMenubar(setup(useTempDirs()("linux")), out.io, {}, { environment: linux, run: () => ({ code: 0, stdout: "", stderr: "" }) })).toBe(1);
    expect(uninstallMenubar(setup(useTempDirs()("linux2")), out.io, {}, { environment: linux, run: () => ({ code: 0, stdout: "", stderr: "" }) })).toBe(1);
    expect(out.out()).toBe("");
    expect(out.err()).toBe("outline-sync: menubar install is for macOS only\noutline-sync: menubar uninstall is for macOS only\n");
  });
});

describe("spawnRunner", () => {
  test("collects output larger than the default one-megabyte buffer", () => {
    const result = spawnRunner(["head", "-c", "2097152", "/dev/zero"]);
    expect(result.code).toBe(0);
    expect(result.stdout.length).toBe(2097152);
  });

  test("a missing program reports its errno", () => {
    const result = spawnRunner(["no-such-program-outline-sync"]);
    expect(result.code).toBe(null);
    expect(result.stderr).toBe("ENOENT");
  });

  test("an empty command is refused without spawning", () => {
    expect(spawnRunner([])).toEqual({ code: null, stdout: "", stderr: "no command to run" });
  });
});
