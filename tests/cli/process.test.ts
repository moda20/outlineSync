import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { FAKE_KEY, FAKE_SECRET, MINIMAL_YAML, PROJECT_ROOT, useTempDirs, writeConfig } from "../helpers";
import { OutlineApi, collection, document, type OutlineState } from "../fixtures/outline-api";
import { runtimeProblem } from "../../src/platform/runtime";
import { APP_VERSION } from "../../src/version";

const entry = path.join(PROJECT_ROOT, "src", "index.ts");
const bundle = path.join(PROJECT_ROOT, "dist", "index.js");
// The bundle runs on Node and Bun alike; the Node paths below need a Node on the PATH that the
// bundle itself would accept.
const nodeVersion = Bun.spawnSync(["node", "--version"]).stdout.toString().trim();
const nodeWorks = Bun.spawnSync(["node", "--version"]).exitCode === 0 && runtimeProblem({ node: nodeVersion }) === undefined;
type Outcome = { code: number; out: string; err: string };

function start(command: string[], cwd: string, env: Record<string, string> = {}) {
  return Bun.spawn(command, {
    cwd,
    env: { PATH: process.env.PATH ?? "", HOME: cwd, OUTLINE_API_KEY: FAKE_KEY, OUTLINE_WEBHOOK_SECRET: FAKE_SECRET, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function run(args: string[], cwd: string, env: Record<string, string> = {}): Promise<Outcome> {
  const proc = start(["bun", entry, ...args], cwd, env);
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, out, err };
}

async function runBundle(interpreter: "node" | "bun", args: string[], cwd: string, env: Record<string, string> = {}): Promise<Outcome> {
  const proc = start([interpreter, bundle, ...args], cwd, env);
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { code, out, err };
}

async function untilHealthy(port: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) });
      if (response.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error(`the app did not become healthy on port ${port}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function untilWritten(folder: string, files: number): Promise<void> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (fs.existsSync(folder) && fs.readdirSync(folder).length >= files) return;
    if (Date.now() > deadline) throw new Error(`the synced folder ${folder} never held ${files} files`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

const noSecrets = (...texts: string[]) => {
  for (const text of texts) {
    expect(text).not.toContain(FAKE_KEY.slice(2));
    expect(text).not.toContain(FAKE_SECRET.slice(2));
  }
};

describe("the real entry point", () => {
  const tmp = useTempDirs();

  test("the package bin is the built bundle, a node script with a shebang", () => {
    expect(fs.readFileSync(entry, "utf8").split("\n")[0]).not.toMatch(/^#!/u);
    expect(fs.readFileSync(bundle, "utf8").split("\n")[0]).toBe("#!/usr/bin/env node");
    expect(fs.statSync(bundle).mode & 0o111).not.toBe(0);
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")) as { bin: Record<string, string>; files: string[]; engines: Record<string, string> };
    expect(pkg.bin).toEqual({ "outline-sync": "dist/index.js" });
    expect(pkg.engines).toEqual({ node: ">=24.15.0", bun: ">=1.4.0" });
    for (const file of ["dist/index.js", "dist/menubar/main.swift", "README.md", "LICENSE", "config.example.yaml", ".env.example"]) expect(pkg.files, file).toContain(file);
  });

  test("the bundle carries no bun-only code and no static node:sqlite import", () => {
    const text = fs.readFileSync(bundle, "utf8");
    expect(text).not.toMatch(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']bun:/u);
    expect(text).not.toMatch(/\bBun\s*[.[]/u);
    expect(text).not.toMatch(/(?:from\s*|import\s*\(\s*)["']node:sqlite["']/u);
  });

  test("the package ships no runtime dependencies", async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies ?? {}).toEqual({});
    const dir = tmp("deps");
    writeConfig(dir, MINIMAL_YAML);
    const result = await runBundle("bun", ["validate"], dir);
    expect(result.code, JSON.stringify(result.err)).toBe(0);
  });

  test("the bundle prints its version under bun and under node", async () => {
    const bunRun = await runBundle("bun", ["version"], tmp("bundle"));
    expect(bunRun).toMatchObject({ code: 0, out: `${APP_VERSION}\n` });
    if (nodeWorks) {
      const nodeRun = await runBundle("node", ["version"], tmp("bundle"));
      expect(nodeRun).toMatchObject({ code: 0, out: `${APP_VERSION}\n` });
    }
  });

  test.skipIf(!nodeWorks)("runs through its shebang without an explicit interpreter", async () => {
    const proc = start([bundle, "version"], tmp("shebang"));
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect({ code, out }).toEqual({ code: 0, out: `${APP_VERSION}\n` });
  });

  test.skipIf(!nodeWorks)("the bundle validates a config under node and reports its problems", async () => {
    const dir = tmp("proc-node");
    writeConfig(dir, MINIMAL_YAML);
    const good = await runBundle("node", ["validate"], dir);
    expect(good.code).toBe(0);
    expect(good.err).toBe("");
    expect(good.out).toContain(`Config OK: ${path.join(dir, "config.yaml")}`);
    noSecrets(good.out);

    writeConfig(dir, `server:\n  port: 70000\n`);
    const bad = await runBundle("node", ["validate"], dir);
    expect(bad.code).toBe(2);
    expect(bad.out).toBe("");
    expect(bad.err).toContain("server.port");
    noSecrets(bad.err);
  });

  test.skipIf(!nodeWorks)("the bundle answers doctor and status under node", async () => {
    const dir = tmp("proc-node-store");
    writeConfig(dir, MINIMAL_YAML);
    const doctor = await runBundle("node", ["doctor"], dir);
    expect(doctor.code).toBe(0);
    expect(doctor.err).toBe("");
    expect(doctor.out).toContain("PASS config file");
    noSecrets(doctor.out);

    const status = await runBundle("node", ["status"], dir);
    expect(status.code).toBe(1);
    expect(status.err).toContain("nothing to show yet");
    noSecrets(status.out, status.err);
  });

  test.skipIf(!nodeWorks)(
    "the bundle starts under node, receives a webhook-ready server and stops on SIGTERM",
    async () => {
      const PERSONAL = collection(1, "Personal");
      const state: OutlineState = {
        collections: [PERSONAL],
        documents: [document(1, "Agents.md", PERSONAL.id, "agent body"), document(2, "Onboarding guide", PERSONAL.id, "welcome")],
      };
      const api = new OutlineApi(state);
      const outline = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
          const method = new URL(request.url).pathname.replace(/^\/api\//u, "");
          const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
          const reply = api.handle(method, body);
          return Response.json(reply.json, { status: reply.status });
        },
      });
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
      const appPort = probe.port;
      probe.stop(true);
      if (appPort === undefined) throw new Error("no free port for the app");
      const dir = tmp("node-start");
      writeConfig(
        dir,
        [
          "server:",
          "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
          `  port: ${appPort}`,
          "outline:",
          "  apiKey: ${OUTLINE_API_KEY}",
          `  baseUrl: http://127.0.0.1:${outline.port}`,
          "sync:",
          "  targets:",
          "    - kind: collection",
          "      collection: Personal",
          "",
        ].join("\n"),
      );
      const proc = start(["node", bundle, "start"], dir);
      try {
        await untilHealthy(appPort);
        const response = await fetch(`http://127.0.0.1:${appPort}/health`);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true });
        await untilWritten(path.join(dir, "docs", "Personal"), 2);
      } finally {
        proc.kill("SIGTERM");
      }
      const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      outline.stop(true);
      expect(code).toBe(0);
      expect(out).toContain("webhooks");
      expect(err).toBe("");
      noSecrets(out, err);
      expect(fs.readdirSync(path.join(dir, "docs", "Personal")).length).toBe(2);
      const doctor = await runBundle("node", ["doctor"], dir);
      expect(doctor.code, JSON.stringify(doctor.out)).toBe(0);
      expect(doctor.out).toContain("schema version 2 of 2");
      const status = await runBundle("node", ["status"], dir);
      expect(status.code).toBe(0);
      expect(status.out).toContain("stopped");
    },
    30_000,
  );

  test.skipIf(!nodeWorks)("the bundle runs from a Homebrew-style layout", async () => {
    const layout = tmp("brew");
    const libexec = path.join(layout, "libexec");
    fs.mkdirSync(path.join(libexec, "menubar"), { recursive: true });
    fs.copyFileSync(bundle, path.join(libexec, "index.js"));
    fs.writeFileSync(path.join(libexec, "package.json"), '{"type":"module","private":true}\n');
    fs.copyFileSync(path.join(PROJECT_ROOT, "src", "menubar", "main.swift"), path.join(libexec, "menubar", "main.swift"));
    const bin = path.join(layout, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(path.join(libexec, "index.js"), path.join(bin, "outline-sync"));
    const proc = start([path.join(bin, "outline-sync"), "version"], tmp("brew-run"));
    const [code, out] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect({ code, out }).toEqual({ code: 0, out: `${APP_VERSION}\n` });
  });

  test("validate exits 0 for a good config in the working directory", async () => {
    const dir = tmp("proc");
    writeConfig(dir, MINIMAL_YAML);
    const result = await run(["validate"], dir);
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toContain(`Config OK: ${path.join(dir, "config.yaml")}`);
    noSecrets(result.out);
  });

  test("validate exits 2 and lists every problem on stderr for a broken config", async () => {
    const dir = tmp("proc");
    const file = path.join(dir, "config.yaml");
    writeConfig(dir, `server:\n  port: 70000\n  webhookSecret: short\noutline:\n  apiKey: ${FAKE_KEY.slice(0, 5)}\n`);
    const result = await run(["validate"], dir);
    expect(result.code).toBe(2);
    expect(result.out).toBe("");
    expect(result.err.split("\n").filter((line) => line !== "")).toEqual([
      `${file}:2:3: server.port: port must be between 1 and 65535`,
      `${file}:3:3: server.webhookSecret: webhookSecret must be at least 20 characters`,
      `${file}:5:3: outline.apiKey: apiKey must be at least 20 characters`,
      `${file}: sync.targets: targets must be a list with at least one document or collection to sync`,
    ]);
    noSecrets(result.err);
  });

  test("a missing config file exits 2", async () => {
    const result = await run(["validate"], tmp("proc"));
    expect(result.code).toBe(2);
    expect(result.err).toContain("config file not found");
  });

  test("an empty environment variable is reported by name, with its line", async () => {
    const dir = tmp("proc");
    writeConfig(dir, MINIMAL_YAML);
    const result = await run(["validate"], dir, { OUTLINE_WEBHOOK_SECRET: "" });
    expect(result.code).toBe(2);
    expect(result.err).toBe(`${path.join(dir, "config.yaml")}:2:3: server.webhookSecret: is \${OUTLINE_WEBHOOK_SECRET}, but that environment variable is not set or is empty\n`);
  });

  test("--config is honoured before and after the command", async () => {
    const dir = tmp("proc");
    const file = writeConfig(dir, MINIMAL_YAML, "mine.yaml");
    for (const args of [["--config", file, "validate"], ["validate", "--config", file]]) {
      const result = await run(args, dir);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.out, args.join(" ")).toContain(file);
    }
  });

  test("OUTLINESYNC_CONFIG points at the file", async () => {
    const dir = tmp("proc");
    const file = path.join(dir, "mine.yaml");
    writeConfig(dir, MINIMAL_YAML, "mine.yaml");
    const result = await run(["validate"], dir, { OUTLINESYNC_CONFIG: file });
    expect(result.code).toBe(0);
    expect(result.out).toContain(file);
  });

  test("config show prints masked YAML, and --json masked JSON", async () => {
    const dir = tmp("proc");
    writeConfig(dir, MINIMAL_YAML.replace("${OUTLINE_API_KEY}", FAKE_KEY));
    const yaml = await run(["config", "show"], dir);
    expect(yaml.code).toBe(0);
    expect(yaml.out).toContain("webhookSecret: ${OUTLINE_WEBHOOK_SECRET}");
    expect(yaml.out).toContain(`apiKey: <set:ol... len=${FAKE_KEY.length}>`);
    const json = await run(["config", "show", "--json"], dir);
    expect(json.code).toBe(0);
    const parsed = JSON.parse(json.out) as { outline: { apiKey: string } };
    expect(parsed.outline.apiKey).toBe(`<set:ol... len=${FAKE_KEY.length}>`);
    noSecrets(yaml.out, yaml.err, json.out, json.err);
  });

  test("exit codes: help and version are 0, usage errors are 1", async () => {
    const dir = tmp("proc");
    for (const args of [["--help"], ["-h"], ["version"], ["--version"], ["-V"]]) {
      const result = await run(args, dir);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.err, args.join(" ")).toBe("");
    }
    const bare = await run([], dir);
    expect(bare.code).toBe(1);
    expect(bare.out).toBe("");
    expect(bare.err).toContain("Usage: outline-sync");
    for (const args of [["nope"], ["validate", "--nope"], ["--config"], ["config"]]) {
      const result = await run(args, dir);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.err.includes("Usage:") || result.err.includes("error:"), args.join(" ")).toBe(true);
    }
  });

  test("each empty environment variable is reported, and the exit code is 2", async () => {
    const dir = tmp("proc");
    const file = writeConfig(dir, MINIMAL_YAML);
    const result = await run(["validate"], dir, { OUTLINE_API_KEY: "", OUTLINE_WEBHOOK_SECRET: "" });
    expect(result.code).toBe(2);
    expect(result.err.split("\n").filter((line) => line !== "")).toEqual([
      `${file}:2:3: server.webhookSecret: is \${OUTLINE_WEBHOOK_SECRET}, but that environment variable is not set or is empty`,
      `${file}:4:3: outline.apiKey: is \${OUTLINE_API_KEY}, but that environment variable is not set or is empty`,
    ]);
  });
});
