import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { sha256 } from "../../src/sync/files";
import { APP_VERSION } from "../../src/version";
import { FAKE_KEY, FAKE_SECRET, outlineSignature, PROJECT_ROOT, useTempDirs, waitFor, writeConfig } from "../helpers";
import { API_ORIGIN, collection, document, type OutlineState } from "../fixtures/outline-api";

// The real entry point in a child process. Outline is answered from memory by a fetch replacement
// that the child loads before the app, so nothing leaves the machine.
const entry = path.join(PROJECT_ROOT, "src", "index.ts");
const preload = path.join(PROJECT_ROOT, "tests", "fixtures", "outline-preload.ts");
const PERSONAL = collection(1, "Personal");
const outlineState = (): OutlineState => ({
  collections: [PERSONAL],
  documents: [document(1, "Agents.md", PERSONAL.id, "agent body"), document(2, "Onboarding guide", PERSONAL.id, "welcome")],
});

interface Child {
  readonly pid: number;
  readonly exited: Promise<number>;
  readonly stdout: Promise<string>;
  readonly stderr: Promise<string>;
  kill(signal: NodeJS.Signals): void;
}

function launch(args: readonly string[], cwd: string, spec: string): Child {
  const proc = Bun.spawn(["bun", "--preload", preload, entry, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd, OUTLINE_API_KEY: FAKE_KEY, OUTLINE_WEBHOOK_SECRET: FAKE_SECRET, FAKE_OUTLINE: spec },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    pid: proc.pid,
    exited: proc.exited,
    stdout: new Response(proc.stdout).text(),
    stderr: new Response(proc.stderr).text(),
    kill: (signal) => void proc.kill(signal),
  };
}

async function run(args: readonly string[], fixture: string): Promise<{ code: number; out: string; err: string }> {
  const child = launch(args, fixture, path.join(fixture, "outline.json"));
  const [code, out, err] = await Promise.all([child.exited, child.stdout, child.stderr]);
  return { code, out, err };
}

function fixture(dir: string, options: { port?: number; collection?: string } = {}): string {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
  const port = options.port ?? probe.port;
  probe.stop(true);
  writeConfig(
    dir,
    [
      "server:",
      "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
      `  port: ${port}`,
      "outline:",
      "  apiKey: ${OUTLINE_API_KEY}",
      `  baseUrl: ${API_ORIGIN}`,
      "sync:",
      "  rootDir: ./docs",
      "  debounceMs: 50",
      "  targets:",
      "    - kind: collection",
      `      collection: ${options.collection ?? "Personal"}`,
      "storage:",
      "  sqlitePath: ./data/state.sqlite",
      "log:",
      "  level: debug",
      "  dir: ./logs",
      "  maxSize: 1m",
      "  keepFiles: 2",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(dir, "outline.json"), JSON.stringify(outlineState()));
  return dir;
}

const noSecrets = (...texts: string[]) => {
  for (const text of texts) {
    expect(text).not.toContain(FAKE_KEY.slice(2));
    expect(text).not.toContain(FAKE_SECRET.slice(2));
  }
};

describe("the real entry point, with Outline answered from memory", () => {
  const tmp = useTempDirs();

  const status = (dir: string): Record<string, unknown> => {
    const file = path.join(dir, "data", "status.json");
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>) : {};
  };
  const filesIn = (dir: string): string[] => {
    const root = path.join(dir, "docs");
    if (!fs.existsSync(root)) return [];
    const walk = (folder: string, prefix = ""): string[] =>
      fs
        .readdirSync(folder, { withFileTypes: true })
        .flatMap((entry) => {
          const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
          return entry.isDirectory() ? walk(path.join(folder, entry.name), relative) : [relative];
        });
    return walk(root).sort();
  };

  test("sync writes the files, prints a summary and exits 0", async () => {
    const dir = fixture(tmp("sync"));
    const result = await run(["sync"], dir);
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toMatch(/^Synced 1 target to .*\/docs in \d+\.\d s: 2 written, 0 deleted, 0 skipped, 0 errors\n  collection "Personal" \(Personal\/\): 2 written, 0 deleted, 0 skipped, 0 unchanged\n$/);
    expect(fs.readFileSync(path.join(dir, "docs", "Personal", "Agents.md"), "utf8")).toBe("# Agents.md\n\nagent body");
    expect(status(dir)).toMatchObject({ state: "stopped", docs: 2, lastSync: { trigger: "manual", docsWritten: 2 } });
    expect(fs.existsSync(path.join(dir, "data", "outline-sync.lock"))).toBe(false);
    expect(fs.statSync(path.join(dir, "data", "status.json")).mode & 0o777).toBe(0o600);
    noSecrets(result.out, result.err, fs.readFileSync(path.join(dir, "logs", "app.log"), "utf8"));
  });

  test("sync exits 1 and explains when a target is not in Outline", async () => {
    const dir = fixture(tmp("sync-missing"), { collection: "Nope" });
    const result = await run(["sync"], dir);
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err.split("\n")).toEqual([
      "outline-sync: Outline does not match the config:",
      '  sync.targets[0] (collection "Nope"): Outline has no collection called "Nope", and none with that urlId or id',
      "",
    ]);
    expect(fs.existsSync(path.join(dir, "docs"))).toBe(false);
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`start receives a webhook, and ${signal} stops it with exit code 0`, async () => {
      const dir = fixture(tmp("start"));
      const child = launch(["start"], dir, path.join(dir, "outline.json"));
      try {
        await waitFor(() => status(dir).state === "running", "the app to come up", 15_000);
        const port = Number(String(status(dir).server).split(":")[1]);
        expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
        await waitFor(() => fs.existsSync(path.join(dir, "docs", "Personal", "Agents.md")), "the start-up sync", 10_000);
        expect(status(dir)).toMatchObject({ state: "running", pid: child.pid, docs: 2, collections: 1 });

        const body = JSON.stringify({
          id: "cccccccc-cccc-4ccc-8ccc-000000000001",
          actorId: "cccccccc-cccc-4ccc-8ccc-000000000002",
          webhookSubscriptionId: "cccccccc-cccc-4ccc-8ccc-000000000003",
          createdAt: new Date().toISOString(),
          event: "documents.update",
          payload: {
            id: document(1, "", "").id,
            model: { ...document(1, "Agents.md", PERSONAL.id, "from the webhook"), revision: 2, parentDocumentId: null },
          },
        });
        const response = await fetch(`http://127.0.0.1:${port}/webhook`, {
          method: "POST",
          body,
          headers: { "content-type": "application/json", "outline-signature": outlineSignature(body, FAKE_SECRET) },
        });
        expect(response.status).toBe(200);
        const file = path.join(dir, "docs", "Personal", "Agents.md");
        await waitFor(() => fs.readFileSync(file, "utf8") === "# Agents.md\n\nfrom the webhook", "the delivered change", 10_000);

        expect(fs.readFileSync(path.join(dir, "data", "outline-sync.lock"), "utf8")).toBe(`${child.pid}\n`);
        child.kill(signal);
      } catch (error) {
        child.kill("SIGKILL");
        const [out, err] = await Promise.all([child.stdout, child.stderr]);
        throw new Error(`${String(error)}\n--- stdout ---\n${out}\n--- stderr ---\n${err}\n--- log ---\n${fs.existsSync(path.join(dir, "logs", "app.log")) ? fs.readFileSync(path.join(dir, "logs", "app.log"), "utf8") : "(none)"}`);
      }
      const [code, out, err] = await Promise.all([child.exited, child.stdout, child.stderr]);
      expect(code).toBe(0);
      expect(err).toBe("");
      expect(out).toContain(`outline-sync ${APP_VERSION} starting (process ${child.pid})\n`);
      expect(out).toContain(`  webhooks  http://127.0.0.1:${Number(String(status(dir).server).split(":")[1])}/webhook\n`);
      expect(out).toContain("  outline   https://outline.example.com\n");
      expect(status(dir)).toMatchObject({ state: "stopped", docs: 2, lastSync: { trigger: "startup" } });
      expect(fs.existsSync(path.join(dir, "data", "outline-sync.lock"))).toBe(false);
      // The masked config for the menu bar helper is written on macOS only.
        expect(fs.readdirSync(path.join(dir, "data")).sort()).toEqual(process.platform === "darwin" ? ["config.safe.json", "state.sqlite", "status.json"] : ["state.sqlite", "status.json"]);
      noSecrets(out, err, fs.readFileSync(path.join(dir, "logs", "app.log"), "utf8"));
    });
  }

  test("start reloads its config on SIGHUP, reconciles on SIGUSR1, and still stops cleanly", async () => {
    const dir = fixture(tmp("signals"));
    const TEAM = collection(2, "Team");
    fs.writeFileSync(path.join(dir, "outline.json"), JSON.stringify({ collections: [PERSONAL, TEAM], documents: [...outlineState().documents, document(3, "Plan.md", TEAM.id, "the plan")] }));
    const child = launch(["start"], dir, path.join(dir, "outline.json"));
    try {
      await waitFor(() => status(dir).state === "running", "the app to come up", 15_000);
      const port = Number(String(status(dir).server).split(":")[1]);
      await waitFor(() => fs.existsSync(path.join(dir, "docs", "Personal", "Agents.md")), "the start-up sync", 10_000);

      writeConfig(
        dir,
        [
          "server:",
          "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
          `  port: ${port}`,
          "outline:",
          "  apiKey: ${OUTLINE_API_KEY}",
          `  baseUrl: ${API_ORIGIN}`,
          "sync:",
          "  rootDir: ./docs",
          "  debounceMs: 50",
          "  targets:",
          "    - kind: collection",
          "      collection: Personal",
          "    - kind: collection",
          "      collection: Team",
          "storage:",
          "  sqlitePath: ./data/state.sqlite",
          "log:",
          "  level: debug",
          "  dir: ./logs",
          "  maxSize: 1m",
          "  keepFiles: 2",
          "",
        ].join("\n"),
      );
      const sha = sha256(fs.readFileSync(path.join(dir, "config.yaml")));
      process.kill(child.pid, "SIGHUP");
      await waitFor(() => status(dir).configSha === sha, "the daemon to confirm the reload", 10_000);
      await waitFor(() => fs.existsSync(path.join(dir, "docs", "Team", "Plan.md")), "the new target to be synced", 10_000);
      expect(status(dir)).toMatchObject({ state: "running", pid: child.pid, collections: 2 });

      process.kill(child.pid, "SIGUSR1");
      await waitFor(() => (status(dir).lastSync as { trigger: string }).trigger === "manual", "a manual pass", 10_000);
    } catch (error) {
      child.kill("SIGKILL");
      const [out, err] = await Promise.all([child.stdout, child.stderr]);
      throw new Error(`${String(error)}\n--- stdout ---\n${out}\n--- stderr ---\n${err}\n--- log ---\n${fs.existsSync(path.join(dir, "logs", "app.log")) ? fs.readFileSync(path.join(dir, "logs", "app.log"), "utf8") : "(none)"}`);
    }
    child.kill("SIGTERM");
    const [code, out, err] = await Promise.all([child.exited, child.stdout, child.stderr]);
    expect(code).toBe(0);
    expect(err).toBe("");
    expect(out).toContain(`outline-sync ${APP_VERSION} starting (process ${child.pid})\n`);
    expect(fs.existsSync(path.join(dir, "docs", "Team", "Plan.md"))).toBe(true);
    expect(status(dir)).toMatchObject({ state: "stopped", lastSync: { trigger: "manual" } });
    expect(fs.existsSync(path.join(dir, "data", "outline-sync.lock"))).toBe(false);
    noSecrets(out, err, fs.readFileSync(path.join(dir, "logs", "app.log"), "utf8"));
  });

  test("a second copy on the same data folder is refused while the first runs, and accepted after", async () => {
    const dir = fixture(tmp("second"));
    const first = launch(["start"], dir, path.join(dir, "outline.json"));
    try {
      await waitFor(() => status(dir).state === "running", "the first copy to come up", 15_000);
      const second = await run(["sync"], dir);
      expect(second.code).toBe(1);
      expect(second.out).toBe("");
      expect(second.err).toBe(
        `outline-sync: another copy of this app is already running (process ${first.pid}); stop it first, or remove ${path.join(dir, "data", "outline-sync.lock")} if that process is not outlineSync\n`,
      );
      expect(status(dir)).toMatchObject({ state: "running", pid: first.pid });
    } finally {
      first.kill("SIGTERM");
    }
    expect(await first.exited).toBe(0);
    const after = await run(["sync"], dir);
    expect(after.code).toBe(0);
    expect(filesIn(dir)).toEqual(["Personal/Agents.md", "Personal/Onboarding guide.md"]);
  });

  test("validate --online names the targets Outline has", async () => {
    const dir = fixture(tmp("online"));
    const result = await run(["validate", "--online"], dir);
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain("Targets in https://outline.example.com:\n");
    expect(result.out).toContain('  found    collection "Personal" writes to Personal/\n');
    expect(fs.existsSync(path.join(dir, "data"))).toBe(false);
  });
});
