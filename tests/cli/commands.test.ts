import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { RunError } from "../../src/app/run";
import { loadConfig, type LoadOptions } from "../../src/config/loader";
import { redactionOf, registerSecret } from "../../src/logging/scrub";
import { EXIT_FAILURE, EXIT_OK, runCli, type CliIO, type CliServices, type CommandRunner } from "../../src/cli/program";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, useCleanSecrets, useTempDirs, writeConfig } from "../helpers";
import { API_ORIGIN, collection, document, OutlineApi, type OutlineState } from "../fixtures/outline-api";

const OUTSIDE = "never-registered-token-0123456789";
const REAL_FETCH = globalThis.fetch;
const PERSONAL = collection(1, "Personal");
const ONLINE_YAML = MINIMAL_YAML.replace("outline:\n", `outline:\n  baseUrl: ${API_ORIGIN}\n`);
const withLater = ONLINE_YAML.replace("targets:\n", "targets:\n    - kind: document\n      collection: Personal\n      document: Later\n");

type Run = { code: number; out: string; err: string; outLines: string[]; errLines: string[] };

function harness(services: Partial<CliServices>) {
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
  return { run };
}

describe("start and sync", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  const setup = (text = MINIMAL_YAML) => {
    const dir = tmp("commands");
    const file = writeConfig(dir, text);
    const services: Partial<CliServices> = { loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) };
    return { dir, file, services };
  };

  test("both load the config and hand it to their service; the exit code is the service's", async () => {
    const { file, services } = setup();
    const seen: string[] = [];
    const spying: Partial<CliServices> = {
      ...services,
      sync: async (config) => (seen.push(`sync ${config.sync.rootDir}`), 0),
      start: async (config) => (seen.push(`start ${config.sync.rootDir}`), 0),
    };
    const { run } = harness(spying);
    expect((await run("sync", "--config", file)).code).toBe(EXIT_OK);
    expect((await run("start", "--config", file)).code).toBe(EXIT_OK);
    expect(seen.map((entry) => entry.split(" ")[0])).toEqual(["sync", "start"]);
    expect(seen[0]?.slice("sync ".length)).toBe(seen[1]?.slice("start ".length));
    expect(seen[0]).toMatch(/^sync \/.*\/docs$/);
  });

  test("a non-zero exit code from a service is the command's, and the command prints nothing of its own", async () => {
    const { file, services } = setup();
    const failing: CommandRunner = async () => EXIT_FAILURE;
    const { run } = harness({ ...services, sync: failing, start: failing });
    for (const command of ["sync", "start"]) {
      const result = await run(command, "--config", file);
      expect(result.code, command).toBe(EXIT_FAILURE);
      expect(result.out, command).toBe("");
      expect(result.err, command).toBe("");
    }
  });

  test("a failure the service expected is one line on stderr, without a stack and without secrets", async () => {
    registerSecret(OUTSIDE);
    const { file, services } = setup();
    const failing: CommandRunner = async () => {
      throw new RunError(`cannot start: ${OUTSIDE}`, { cause: new TypeError("inner") });
    };
    const result = await harness({ ...services, start: failing, sync: failing }).run("start", "--config", file);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.out).toBe("");
    expect(result.errLines).toEqual([`outline-sync: cannot start: ${redactionOf(OUTSIDE)}`, ""]);
  });

  test("an unexpected error from a service still prints its stack", async () => {
    const { file, services } = setup();
    const broken: CommandRunner = async () => {
      throw new TypeError(`boom for ${OUTSIDE}`);
    };
    const result = await harness({ ...services, sync: broken }).run("sync", "--config", file);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.errLines[0]).toBe("outline-sync: unexpected error");
    expect(result.err).toContain(`TypeError: boom for ${OUTSIDE}`);
    expect(result.err).toContain("    at ");
  });

  test("a broken config exits 2 before either service runs", async () => {
    const { services } = setup("sync:\n  targets: []\n");
    let called = 0;
    const counting: CommandRunner = async () => (called++, 0);
    const { run } = harness({ ...services, sync: counting, start: counting });
    for (const command of ["sync", "start"]) {
      const result = await run(command);
      expect(result.code, command).toBe(2);
      expect(result.err, command).toContain("at least one target is required");
    }
    expect(called).toBe(0);
  });

  test("--config is accepted before or after both commands", async () => {
    const { file, services } = setup();
    const ok: CommandRunner = async () => EXIT_OK;
    const { run } = harness({ ...services, sync: ok, start: ok });
    for (const argv of [["--config", file, "sync"], ["sync", "--config", file], ["--config", file, "start"], ["start", "--config", file]]) {
      expect((await run(...argv)).code, argv.join(" ")).toBe(EXIT_OK);
    }
  });

  test("help names both commands and their meaning", async () => {
    const { services } = setup();
    const { run } = harness(services);
    const root = await run("--help");
    expect(root.out).toMatch(/^  start\s+Receive webhooks and keep the files in sync until stopped$/m);
    expect(root.out).toMatch(/^  sync\s+Sync every target once, print a summary and exit$/m);
    expect((await run("validate", "--help")).out).toContain("--online");
    expect((await run("sync", "--help")).out).toContain("Usage: outline-sync sync");
    expect((await run("start", "--help")).out).toContain("Usage: outline-sync start");
    expect((await run("sync", "--nope")).code).toBe(EXIT_FAILURE);
  });
});

describe("validate --online", () => {
  const tmp = useTempDirs();
  const spies: ReturnType<typeof spyOn>[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  function outline(state: OutlineState) {
    const api = new OutlineApi(state);
    const spy = spyOn(globalThis, "fetch");
    spy.mockImplementation(Object.assign(api.fetch, { preconnect: REAL_FETCH.preconnect }) as typeof fetch);
    spies.push(spy);
    return api;
  }

  const setup = (text: string) => {
    const dir = tmp("online");
    const file = writeConfig(dir, text);
    const services: CliServices = { loadConfig: (options: LoadOptions) => loadConfig({ runtime: MAC, cwd: dir, env: ENV_WITH_SECRETS, ...options }) };
    return { dir, file, services };
  };
  const found = (): OutlineState => ({ collections: [PERSONAL], documents: [document(1, "Agents.md", PERSONAL.id, "agent body")] });

  test("lists every target Outline has, with the file or folder it writes to", async () => {
    const api = outline(found());
    const { file, services } = setup(ONLINE_YAML);
    const result = await harness(services).run("validate", "--online", "--config", file);
    expect(result.code).toBe(EXIT_OK);
    expect(result.err).toBe("");
    expect(result.outLines.slice(0, 2)).toEqual([`Config OK: ${file}`, expect.stringContaining("  server    127.0.0.1:48127")]);
    expect(result.outLines.slice(-3)).toEqual(["Targets in https://outline.example.com:", '  found    collection "Personal" writes to Personal/', ""]);
    expect(api.calls).toEqual(["collections.list"]);
    expect(result.out).not.toContain(FAKE_KEY.slice(2));
    expect(result.out).not.toContain(FAKE_SECRET.slice(2));
  });

  test("a document that is not there yet is listed as missing and does not fail the check", async () => {
    outline(found());
    const { file, services } = setup(withLater);
    const result = await harness(services).run("validate", "--online", "--config", file);
    expect(result.code).toBe(EXIT_OK);
    expect(result.out).toContain('  missing  sync.targets[0] (document "Later" in collection "Personal"): not in Outline yet; it is synced once it appears\n');
    expect(result.out).toContain('  found    collection "Personal" writes to Personal/\n');
  });

  test("a collection Outline does not have is reported on stderr and fails with 1", async () => {
    const api = outline(found());
    const { file, services } = setup(ONLINE_YAML.replace("collection: Personal", "collection: Nope"));
    const result = await harness(services).run("validate", "--online", "--config", file);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.errLines).toEqual([
      'outline-sync: sync.targets[0] (collection "Nope"): Outline has no collection called "Nope", and none with that urlId or id',
      "",
    ]);
    expect(result.out).toContain("Config OK:");
    expect(result.out).toContain("Targets in https://outline.example.com:");
    expect(api.calls).toEqual(["collections.list"]);
  });

  test("when Outline refuses, its own message is shown and nothing from its reply", async () => {
    const api = outline(found());
    api.failures = { "collections.list": 401 };
    const { file, services } = setup(ONLINE_YAML);
    const result = await harness(services).run("validate", "--online", "--config", file);
    expect(result.code).toBe(EXIT_FAILURE);
    expect(result.err).toBe("outline-sync: Outline refused collections.list (HTTP 401); check the API key, its scopes and the user's role\n");
    expect(result.out).not.toContain("scripted failure");
  });

  test("an address with a user name and password is shown without them", async () => {
    outline(found());
    const { file, services } = setup(ONLINE_YAML.replace(API_ORIGIN, "https://admin:hunter2-password@outline.example.com"));
    const result = await harness(services).run("validate", "--online", "--config", file);
    expect(result.code).toBe(EXIT_OK);
    expect(result.out).toContain("Targets in https://outline.example.com:");
    expect(result.out).not.toContain("hunter2-password");
    expect(result.out).not.toContain("admin");
  });

  test("without --online nothing is asked from Outline", async () => {
    const api = outline(found());
    const { file, services } = setup(ONLINE_YAML);
    const result = await harness(services).run("validate", "--config", file);
    expect(result.code).toBe(EXIT_OK);
    expect(api.calls).toEqual([]);
    expect(result.out).not.toContain("Targets in");
    expect(result.out).not.toContain("--online");
  });
});
