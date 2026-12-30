import fs from "node:fs";
import path from "node:path";
import { SqliteDatabase as Database } from "../../src/store/driver";
import { describe, expect, test } from "bun:test";
import { runCli } from "../../src/cli/program";
import { runDoctor } from "../../src/app/doctor";
import { installMenubar, spawnRunner, uninstallMenubar, BUNDLE_NAME, EXECUTABLE_NAME, DAEMON_AGENT_LABEL, LAUNCH_AGENT_LABEL, type MenubarEnvironment, type ProcessRunner } from "../../src/app/menubar";
import { runStatus } from "../../src/app/show-status";
import { StatusFile, statusPathFor } from "../../src/app/status";
import { runWebhookRegister } from "../../src/app/webhook";
import { loadConfig, type LoadOptions, type LoadedConfig } from "../../src/config/loader";
import { Store, StoreError } from "../../src/store/store";
import type { SyncTarget } from "../../src/sync/resolve";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, useCleanSecrets, useTempDirs, writeConfig } from "../helpers";
import { API_ORIGIN, collection, document } from "../fixtures/outline-api";
import { outlineRoutes, page, subscription } from "../fixtures/outline-routes";
import { createRig, useRigs } from "../fixtures/sync-rig";

const NOW = Date.parse("2026-12-24T10:05:00.000Z");
// A signing secret that Outline made up itself, so it is in no config and nothing knows to mask it.
const FOREIGN = "ol_whs_RETURNED-BY-OUTLINE-0123456789-abcdefghijklmnop";

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) }, out: () => out.join(""), err: () => err.join("") };
}

function setup(dir: string, online = true): { dir: string; file: string; loaded: LoadedConfig; load: (options: LoadOptions) => LoadedConfig } {
  const file = writeConfig(dir, `${MINIMAL_YAML.replace("outline:\n", online ? `outline:\n  baseUrl: ${API_ORIGIN}\n` : "outline:\n")}storage:\n  sqlitePath: ./data/state.sqlite\n`);
  const load = (options: LoadOptions) => loadConfig({ ...options, env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir });
  return { dir, file, loaded: load({ configPath: file }), load };
}

const cliIo = () => {
  const captured = capture();
  return { ...captured, cli: captured.io };
};

describe("status with a database that cannot be read", () => {
  const tmp = useTempDirs();

  // Every way a file at the database path can fail the reader: not a database at all, empty, or a store that lost a table.
  const DAMAGED: Array<[string, (file: string) => void, string]> = [
    ["a file that is not a database", (file) => fs.writeFileSync(file, "some text that is not a database"), "file is not a database"],
    ["an empty file", (file) => fs.writeFileSync(file, ""), "no such table: documents"],
    [
      "a store that lost one of its tables",
      (file) => {
        new Store(file).close();
        const raw = new Database(file);
        raw.exec("DROP TABLE documents");
        raw.close();
      },
      "no such table: documents",
    ],
  ];

  test.each(DAMAGED)("says so in one line and exits 1 for %s; no stack trace, and no document count is guessed", (_case, damage, reason) => {
    const { dir, file, loaded } = setup(tmp("damaged"), false);
    fs.mkdirSync(path.dirname(loaded.config.storage.sqlitePath), { recursive: true });
    damage(loaded.config.storage.sqlitePath);
    new StatusFile(statusPathFor(loaded.config.storage.sqlitePath), loaded.config.sync.rootDir, null).update({ state: "stopped" });

    const direct = capture();
    expect(runStatus(loaded, direct.io, { now: () => NOW })).toBe(1);
    expect(direct.err()).toBe("");
    expect(direct.out()).toContain("outline-sync stopped\n");
    expect(direct.out()).toContain(`  note       cannot read the database at ${loaded.config.storage.sqlitePath} (${reason}); run "outline-sync doctor" for details\n`);
    expect(direct.out()).not.toContain("  documents  ");
    expect(direct.out()).not.toContain("tracked in");

    const through = cliIo();
    expect(runCli(["--config", file, "status"], through.cli, { loadConfig: (options) => loadConfig({ ...options, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir }) })).resolves.toBe(1);
    expect(through.err()).toBe("");
    expect(through.out()).toContain(`cannot read the database at ${loaded.config.storage.sqlitePath} (${reason})`);
    expect(through.out()).not.toContain("    at ");
  });

  test("without a status file the reason is still given, in place of a stack trace", async () => {
    const { dir, file, loaded } = setup(tmp("damaged-alone"), false);
    fs.mkdirSync(path.dirname(loaded.config.storage.sqlitePath), { recursive: true });
    fs.writeFileSync(loaded.config.storage.sqlitePath, "not a database");
    const through = cliIo();
    expect(await runCli(["--config", file, "status"], through.cli, { loadConfig: (options) => loadConfig({ ...options, env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir }) })).toBe(1);
    expect(through.err()).toBe("");
    expect(through.out()).toContain("outline-sync unknown\n");
    expect(through.out()).toContain("there is no status file yet");
    expect(through.out()).toContain("(file is not a database)");
    expect(through.out()).not.toContain("    at ");
  });
});

describe("start and sync with a file that is not a store at the database path", () => {
  const tmp = useTempDirs();

  test("the store says what is wrong in one line, and the command prints that line", async () => {
    const { dir, file, loaded } = setup(tmp("not-a-store"), false);
    fs.mkdirSync(path.dirname(loaded.config.storage.sqlitePath), { recursive: true });
    fs.writeFileSync(loaded.config.storage.sqlitePath, "not a database");

    const caught = (() => {
      try {
        new Store(loaded.config.storage.sqlitePath).close();
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(caught).toBeInstanceOf(StoreError);
    expect((caught as StoreError).message).toBe(`cannot open the database at ${loaded.config.storage.sqlitePath} (file is not a database)`);

    const through = cliIo();
    expect(await runCli(["--config", file, "sync"], through.cli, { loadConfig: (options) => loadConfig({ ...options, env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir }) })).toBe(1);
    expect(through.err()).toBe(`outline-sync: cannot open the database at ${loaded.config.storage.sqlitePath} (file is not a database)\n`);
    expect(through.out()).toBe("");
  });
});

// Stands in for swiftc and codesign and records every command with its arguments.
function tools(answers: Record<string, { code: number | null; stderr?: string }> = {}): { run: ProcessRunner; commands: string[][] } {
  const commands: string[][] = [];
  const run: ProcessRunner = (command) => {
    commands.push([...command]);
    if (command[0] === "swiftc" && command.includes("--version")) return { code: 0, stdout: "Apple Swift version 6.1.2 (swiftlang-6.1.2)", stderr: "" };
    const answer = answers[command[0] ?? ""];
    return { code: answer?.code ?? 0, stdout: command.includes("-print-target-info") ? "{}" : "", stderr: answer?.stderr ?? "" };
  };
  return { run, commands };
}

const MAC_ENV: MenubarEnvironment = { platform: "darwin", home: "/Users/tester", uid: 501, env: {}, interpreter: "/opt/homebrew/bin/node", entry: "/Users/tester/outlineSync/dist/index.js" };

describe("menubar install into a place it cannot write", () => {
  const tmp = useTempDirs();

  test("a file where the destination folder should be is one line, and nothing is created", () => {
    const { dir, loaded } = setup(tmp("dest-is-file"), false);
    const dest = path.join(dir, "menu");
    fs.writeFileSync(dest, "a file");
    const out = capture();
    expect(installMenubar(loaded, out.io, { dest }, { environment: MAC_ENV, run: tools().run })).toBe(1);
    expect(out.out()).toBe("");
    expect(out.err()).toBe(`outline-sync: cannot write the menu bar helper into ${dest} (EEXIST)\n`);
    expect(fs.readFileSync(dest, "utf8")).toBe("a file");
  });

  test("a login item that cannot be written is said so; the helper itself stays in place and nothing is left staging", () => {
    const { dir, loaded } = setup(tmp("no-launchagents"), false);
    fs.mkdirSync(path.join(dir, "Library"), { recursive: true });
    fs.writeFileSync(path.join(dir, "Library", "LaunchAgents"), "a file");
    const out = capture();
    const environment = { ...MAC_ENV, home: dir, env: { OUTLINESYNC_MENUBAR_DIR: path.join(dir, "menu") } };
    expect(installMenubar(loaded, out.io, {}, { environment, run: tools().run })).toBe(1);
    const bundle = path.join(dir, "menu", BUNDLE_NAME);
    expect(out.out()).toBe("");
    expect(out.err()).toBe(
      `outline-sync: the menu bar helper is installed at ${bundle}, but its agent file could not be written to ${path.join(dir, "Library", "LaunchAgents", `${LAUNCH_AGENT_LABEL}.plist`)} (EEXIST)\n`,
    );
    expect(fs.existsSync(bundle)).toBe(true);
    expect(fs.readdirSync(path.join(dir, "menu"))).toEqual([BUNDLE_NAME]);
  });

  test("a destination with dashes, spaces, quotes, semicolons and a dollar sign reaches the tools as arguments, never as a shell command", () => {
    const { dir, loaded } = setup(tmp("hostile"), false);
    const dest = path.join(dir, `-x;echo pwned 'q' "r" & $HOME`);
    const recorded = tools();
    const out = capture();
    expect(installMenubar(loaded, out.io, { dest }, { environment: MAC_ENV, run: recorded.run })).toBe(0);
    expect(recorded.commands.map((command) => command[0])).toEqual(["swiftc", "swiftc", "swiftc", "codesign"]);
    const staging = expect.stringMatching(new RegExp(`^.*-x;echo pwned 'q' "r" & \\$HOME/\\.OutlineSync Menu\\.app\\.staging-[0-9a-f]{8}$`));
    expect(recorded.commands[2]).toEqual(["swiftc", "-O", "-swift-version", "6", "-target", expect.stringMatching(/-apple-macos13\.0$/), expect.any(String), "-o", expect.stringMatching(/\/Contents\/MacOS\/OutlineSyncMenu$/)]);
    expect(recorded.commands[2]?.at(-1)?.startsWith(dest)).toBe(true);
    expect(recorded.commands[3]).toEqual(["codesign", "--force", "--sign", "-", staging]);
    expect(fs.readdirSync(dest).sort()).toEqual([BUNDLE_NAME, `${LAUNCH_AGENT_LABEL}.plist`, `${DAEMON_AGENT_LABEL}.plist`]);
    expect(fs.existsSync(path.join(dir, "pwned"))).toBe(false);
  });

  test("the real compiler and codesign cope with such a folder name, and the bundle they leave verifies", () => {
    // The real tools exist only on a Mac: a swiftc on PATH alone is not enough (GitHub's Linux runners ship one that cannot target macOS, and no codesign).
    if (process.platform !== "darwin" || spawnRunner(["swiftc", "--version"]).code !== 0) return;
    const { dir, loaded } = setup(tmp("hostile-real"), false);
    const dest = path.join(dir, `menu;echo pwned 'q' "r" & $HOME`);
    const out = capture();
    expect(installMenubar(loaded, out.io, { dest }, { environment: MAC_ENV, run: spawnRunner })).toBe(0);
    const bundle = path.join(dest, BUNDLE_NAME);
    expect(fs.statSync(path.join(bundle, "Contents", "MacOS", EXECUTABLE_NAME)).size).toBeGreaterThan(50_000);
    expect(Bun.spawnSync(["codesign", "--verify", bundle]).exitCode).toBe(0);
    expect(fs.existsSync(path.join(dir, "pwned"))).toBe(false);
  }, 60_000);

  test("a bundle that cannot be removed is reported in one line", () => {
    if (process.getuid?.() === 0) return;
    const { dir, loaded } = setup(tmp("stuck"), false);
    const dest = path.join(dir, "menu");
    expect(installMenubar(loaded, capture().io, { dest }, { environment: MAC_ENV, run: tools().run })).toBe(0);
    fs.chmodSync(dest, 0o500);
    try {
      const out = capture();
      expect(uninstallMenubar(loaded, out.io, { dest }, { environment: MAC_ENV, run: tools().run })).toBe(1);
      expect(out.out()).toBe("");
      expect(out.err()).toBe(`outline-sync: cannot remove ${path.join(dest, BUNDLE_NAME)} (EACCES)\n`);
    } finally {
      fs.chmodSync(dest, 0o700);
    }
  });
});

describe("a secret Outline returns is never printed", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  const ONLINE_YAML = MINIMAL_YAML.replace("outline:\n", `outline:\n  baseUrl: ${API_ORIGIN}\n`);

  const FULL_EVENTS = [
    "documents.create",
    "documents.update",
    "documents.publish",
    "documents.unpublish",
    "documents.archive",
    "documents.unarchive",
    "documents.restore",
    "documents.move",
    "documents.title_change",
    "documents.delete",
    "documents.permanent_delete",
    "collections.create",
    "collections.update",
    "collections.delete",
    "collections.archive",
    "collections.restore",
    "collections.move",
  ];
  const clientOptions = { maxRetries: 0, sleep: async () => undefined };

  // Every route of the register command and of the online doctor, answered with the foreign secret wherever Outline may put one.
  const CASES: Array<[string, string[], number, (method: string) => Response | undefined]> = [
    ["register: the webhook is created and Outline echoes its secret", ["webhook", "register"], 0, (method) => (method === "webhookSubscriptions.list" ? page([]) : Response.json({ data: subscription({ events: FULL_EVENTS, secret: FOREIGN }) }))],
    [
      "register: the stored secret differs and is sent again",
      ["webhook", "register"],
      0,
      (method) => (method === "webhookSubscriptions.list" ? page([subscription({ events: FULL_EVENTS, secret: FOREIGN })]) : Response.json({ data: subscription({ events: FULL_EVENTS, secret: FOREIGN }) })),
    ],
    [
      "register: the webhook matches and nothing is sent",
      ["webhook", "register"],
      0,
      (method) => (method === "webhookSubscriptions.list" ? page([subscription({ events: FULL_EVENTS, secret: FAKE_SECRET })]) : undefined),
    ],
    [
      "register: Outline refuses the update and repeats the secret in its reply",
      ["webhook", "register"],
      1,
      (method) => (method === "webhookSubscriptions.list" ? page([subscription({ url: "http://10.0.0.9/x", secret: FOREIGN })]) : Response.json({ message: FOREIGN }, { status: 400 })),
    ],
    ["register: Outline fails and repeats the secret in its reply", ["webhook", "register"], 1, () => Response.json({ message: FOREIGN }, { status: 500 })],
    ["register: Outline answers something that is not JSON", ["webhook", "register"], 1, () => new Response(`<html>${FOREIGN}</html>`, { status: 200 })],
    [
      "doctor: the stored secret differs",
      ["doctor", "--online"],
      1,
      (method) => (method === "collections.list" ? page([collection(1, "Personal")]) : page([subscription({ events: FULL_EVENTS, secret: FOREIGN })])),
    ],
    [
      "doctor: name and address carry the secret",
      ["doctor", "--online"],
      1,
      (method) => (method === "collections.list" ? page([collection(1, "Personal")]) : page([subscription({ name: FOREIGN, url: `http://${FOREIGN}/webhook`, secret: FOREIGN })])),
    ],
    ["doctor: the key is refused and the reply carries the secret", ["doctor", "--online"], 1, () => Response.json({ message: `${FOREIGN} for ${FAKE_KEY}` }, { status: 401 })],
  ];

  test.each(CASES)("%s", async (_case, argv, expected, answer) => {
    const dir = tmp("secrets");
    const file = writeConfig(
      dir,
      `${ONLINE_YAML.replace("server:\n", "server:\n  host: 192.168.100.29\n")}storage:\n  sqlitePath: ./data/state.sqlite\n`,
    );
    const routes = outlineRoutes(answer);
    try {
      const through = cliIo();
      const code = await runCli(["--config", file, ...argv], through.cli, {
        loadConfig: (options) => loadConfig({ ...options, env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir }),
        doctor: (loaded, io, options) => runDoctor(loaded, io, { ...options, clientOptions, inspectPort: async () => "free" }),
        registerWebhook: (loaded, io) => runWebhookRegister(loaded, io, { clientOptions }),
      });
      const printed = through.out() + through.err();
      expect(code).toBe(expected);
      expect(printed).not.toBe("");
      expect(printed).not.toContain(FOREIGN);
      expect(printed).not.toContain(FOREIGN.slice(7));
      expect(printed).not.toContain(FAKE_KEY.slice(8));
      expect(printed).not.toContain(FAKE_SECRET.slice(8));
      expect(through.err()).not.toContain("unexpected error");
      expect(routes.calls.length).toBeGreaterThan(0);
      expect(routes.calls.every((call) => call.headers.authorization === `Bearer ${FAKE_KEY}`)).toBe(true);
    } finally {
      routes.restore();
    }
  });
});

describe("doctor: why the online checks were not done", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  async function online(dir: string, answer: (method: string) => Response | undefined): Promise<{ code: number; printed: string }> {
    const file = writeConfig(dir, `${MINIMAL_YAML.replace("outline:\n", `outline:\n  baseUrl: ${API_ORIGIN}\n`)}storage:\n  sqlitePath: ./data/state.sqlite\n`);
    const routes = outlineRoutes(answer);
    try {
      const through = cliIo();
      const code = await runCli(["--config", file, "doctor", "--online"], through.cli, {
        loadConfig: (options) => loadConfig({ ...options, env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir }),
        doctor: (loaded, io, options) => runDoctor(loaded, io, { ...options, clientOptions: { maxRetries: 0 }, inspectPort: async () => "free" }),
      });
      return { code, printed: through.out() + through.err() };
    } finally {
      routes.restore();
    }
  }
  const line = (printed: string, name: string): string => printed.split("\n").find((text) => /^FAIL\s+/.test(text) && text.slice(5).startsWith(name)) ?? "";

  test("an address that is not Outline's API is pointed at outline.baseUrl; a refused key is not", async () => {
    const wrongAddress = await online(tmp("wrong-address"), () => Response.json({ ok: false }, { status: 404 }));
    expect(wrongAddress.code).toBe(1);
    expect(line(wrongAddress.printed, "outline")).toBe('FAIL outline       Outline has nothing to return for collections.list (HTTP 404); check outline.baseUrl, the address without "/api"');
    expect(line(wrongAddress.printed, "webhook")).toBe("FAIL webhook       not checked: the outline check above failed");
    expect(line(wrongAddress.printed, "clock")).toBe("FAIL clock         not checked: the outline check above failed");

    const refusedKey = await online(tmp("refused"), () => Response.json({ ok: false }, { status: 401 }));
    expect(refusedKey.code).toBe(1);
    expect(line(refusedKey.printed, "outline")).toBe("FAIL outline       Outline refused collections.list (HTTP 401); check the API key, its scopes and the user's role");
    expect(line(refusedKey.printed, "webhook")).toBe("FAIL webhook       not checked: the outline check above failed");
  });

  test("a server failure and a network failure are told apart, each without Outline's reply", async () => {
    const failing = await online(tmp("failing"), () => Response.json({ message: "private detail" }, { status: 503 }));
    expect(failing.code).toBe(1);
    expect(line(failing.printed, "outline")).toBe("FAIL outline       Outline failed while handling collections.list (HTTP 503)");
    expect(line(failing.printed, "webhook")).toBe("FAIL webhook       not checked: the outline check above failed");
    expect(failing.printed).not.toContain("private detail");

    const unreachable = await online(tmp("unreachable"), () => {
      throw new TypeError("fetch failed");
    });
    expect(unreachable.code).toBe(1);
    expect(line(unreachable.printed, "outline")).toBe("FAIL outline       cannot reach Outline for collections.list (attempt 1)");
    expect(line(unreachable.printed, "webhook")).toBe("FAIL webhook       not checked: the outline check above failed");
  });
});

describe("the freshness hold with deletion.propagate false", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();

  test("a document written a moment ago is not touched on Outline's silence alone; once it is older it is marked, its file kept, and Outline is not asked again", async () => {
    const personal = collection(1, "Personal");
    const r = createRig(tmp("hold"), { collections: [personal], documents: [document(1, "Agents.md", personal.id, "a"), document(2, "Guide", personal.id, "b")] });
    rigs.push(r);
    expect(r.settings.deletion.propagate).toBe(false);
    const targets: SyncTarget[] = [{ kind: "collection", collection: "Personal" }];
    const engine = r.engine(await r.resolve(targets));
    await engine.reconcileAll("startup");
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Guide.md"]);
    const guide = r.store.getDocument(r.api.documents[1]!.id)!;
    r.api.documents.splice(1, 1);

    const held = await engine.reconcileAll("interval");
    expect(held.targets[0]).toMatchObject({ unconfirmed: 1, deleted: 0, kept: 0, errors: [] });
    expect(held.targets[0]?.notes).toHaveLength(1);
    expect(r.exists("Personal/Guide.md")).toBe(true);
    expect(r.store.getDocument(guide.id)?.deletedAt).toBeNull();

    r.backdate();
    const later = await engine.reconcileAll("interval");
    expect(later.targets[0]).toMatchObject({ unconfirmed: 0, deleted: 0, kept: 1 });
    expect(r.exists("Personal/Guide.md")).toBe(true);
    expect(r.store.getDocument(guide.id)?.deletedAt).not.toBeNull();

    const again = await engine.reconcileAll("interval");
    expect(again.targets[0]).toMatchObject({ unconfirmed: 0, deleted: 0, kept: 0, errors: [] });
    expect(r.exists("Personal/Guide.md")).toBe(true);
  });
});
