import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { newestVersion } from "../store/migrations";
import { StoreReader } from "../store/reader";
import { StoreError } from "../store/store";
import { linkedFoldersInside, resolveSyncRoot } from "../sync/files";
import { clockSkewMs, judgeClock } from "../outline/clock";
import type { ClientOptions } from "../outline/client";
import { OutlineClient } from "../outline/client";
import { OutlineError, OutlineInvalidResponseError, OutlineNotFoundError } from "../outline/errors";
import { WEBHOOK_EVENTS } from "../outline/events";
import { publicUrl } from "../config/mask";
import type { LoadedConfig } from "../config/loader";
import { scrubText } from "../logging/scrub";
import { inspectPort, type PortState } from "../server/server";
import { assessWebhook, listWebhooks, webhookUrlFor } from "./webhook";
import type { CommandOutput } from "./run";

export type Verdict = "pass" | "warn" | "fail";
export interface Check {
  readonly name: string;
  readonly verdict: Verdict;
  readonly detail: string;
}

export interface DoctorOptions {
  readonly online: boolean;
  readonly clientOptions?: ClientOptions | undefined;
  readonly inspectPort?: ((host: string, port: number) => Promise<PortState>) | undefined;
}

const pass = (name: string, detail: string): Check => ({ name, verdict: "pass", detail });
const warn = (name: string, detail: string): Check => ({ name, verdict: "warn", detail });
const fail = (name: string, detail: string): Check => ({ name, verdict: "fail", detail });
const code = (error: unknown): string => (error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? "error") : "error");

// Checks the setup without changing anything that matters: folders are created where the app
// would create them, and a scratch file proves they can be written to.
export async function runDoctor(loaded: LoadedConfig, io: CommandOutput, options: DoctorOptions): Promise<number> {
  const { config, configPath, envRefs } = loaded;
  const checks: Check[] = [];
  const offline = [
    configFileCheck(configPath, envRefs.size > 0),
    secretsCheck(config.outline.apiKey, config.server.webhookSecret),
    writableCheck("log folder", config.log.destination === "stdout" ? undefined : config.log.dir),
    writableCheck("data folder", path.dirname(config.storage.sqlitePath)),
    writableCheck("sync folder", config.sync.rootDir),
    linksCheck(config.sync.rootDir),
  ];
  for (const check of offline) checks.push(await check);
  checks.push(storeCheck(config.storage.sqlitePath));
  checks.push(await portCheck(config.server.host, config.server.port, options.inspectPort));
  if (options.online) checks.push(...(await onlineChecks(loaded, options)));

  for (const check of checks) io.out(`${formatCheck(check)}\n`);
  const failed = checks.filter((check) => check.verdict === "fail").length;
  const warned = checks.filter((check) => check.verdict === "warn").length;
  io.out(`${checks.length - failed - warned} passed, ${warned} warning${warned === 1 ? "" : "s"}, ${failed} failed\n`);
  if (!options.online) io.out("Offline checks only. Add --online to check Outline, the webhook and the clock.\n");
  return failed === 0 ? 0 : 1;
}

export function formatCheck(check: Check): string {
  return scrubText(`${check.verdict.toUpperCase().padEnd(5)}${check.name.padEnd(14)}${check.detail}`);
}

function configFileCheck(configPath: string, secretsFromEnv: boolean): Check {
  if (process.platform === "win32") return pass("config file", `${configPath} (file modes do not apply on Windows)`);
  let mode: number;
  try {
    mode = statSync(configPath).mode & 0o077;
  } catch (error) {
    return fail("config file", `cannot read ${configPath} (${code(error)})`);
  }
  if (mode === 0) return pass("config file", `${configPath}, readable by its owner only`);
  const hint = `run: chmod 600 ${configPath}`;
  return secretsFromEnv ? pass("config file", `${configPath} (no secrets in the file; ${hint} would still be tidy)`) : warn("config file", `${configPath} holds its secrets and is readable by other users; ${hint}`);
}

function secretsCheck(apiKey: string, webhookSecret: string): Check {
  if (apiKey === webhookSecret) return fail("secrets", "outline.apiKey and server.webhookSecret are the same value; use two different secrets");
  return pass("secrets", "both secrets are set and different from each other");
}

function writableCheck(name: string, dir: string | undefined): Promise<Check> | Check {
  if (dir === undefined) return pass(name, "logs go to standard output");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const scratch = path.join(dir, `.outline-sync-check.${randomBytes(6).toString("hex")}.tmp`);
    writeFileSync(scratch, "", { mode: 0o600, flag: "wx" });
    unlinkSync(scratch);
    return pass(name, `${dir} (writable)`);
  } catch (error) {
    return fail(name, `cannot write to ${dir} (${code(error)})`);
  }
}

function linksCheck(rootDir: string): Check {
  let linked: string[];
  try {
    linked = linkedFoldersInside(rootDir);
  } catch (error) {
    return fail("links", `cannot look inside ${rootDir} (${code(error)})`);
  }
  return linked.length === 0 ? pass("links", `no linked folders inside ${resolveSyncRoot(rootDir)}`) : fail("links", `linked folders are refused: ${linked.join(", ")}`);
}

function storeCheck(sqlitePath: string): Check {
  const entry = lstatSync(sqlitePath, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) return fail("store", `${sqlitePath} is a symbolic link, which is not allowed`);
  let reader: StoreReader;
  try {
    reader = new StoreReader(sqlitePath);
  } catch (error) {
    if (error instanceof StoreError && error.message.startsWith("there is no database")) return warn("store", `no database yet at ${sqlitePath}; the first sync creates it`);
    return fail("store", `cannot open ${sqlitePath} (${code((error as { cause?: unknown }).cause ?? error)})`);
  }
  try {
    const version = reader.schemaVersion();
    const newest = newestVersion();
    if (version === undefined) return fail("store", `${sqlitePath} is not a database of this app`);
    if (version > newest) return fail("store", `schema version ${version} is newer than this app knows (${newest}); update the app`);
    const documents = reader.documentsByCollection().reduce((sum, row) => sum + row.active, 0);
    if (version < newest) return warn("store", `schema version ${version} of ${newest}; the next start upgrades it (${documents} documents tracked)`);
    return pass("store", `${sqlitePath}, schema version ${version} of ${newest} (${documents} documents tracked)`);
  } catch (error) {
    return fail("store", `${sqlitePath} cannot be read (${code(error)})`);
  } finally {
    reader.close();
  }
}

async function portCheck(host: string, port: number, inspect: DoctorOptions["inspectPort"]): Promise<Check> {
  const state = await (inspect ?? inspectPort)(host, port);
  const where = `${host}:${port}`;
  if (state === "free") return pass("port", `nothing listens on ${where}; the app can start`);
  if (state === "outline-sync") return pass("port", `a copy of this app is listening on ${where}`);
  return fail("port", `another service is listening on ${where}; stop it or change server.port`);
}

async function onlineChecks(loaded: LoadedConfig, options: DoctorOptions): Promise<Check[]> {
  const { config } = loaded;
  let skew: number | undefined;
  const client = new OutlineClient(config.outline, {
    ...options.clientOptions,
    onResponse: (response, sentAt) => {
      skew ??= clockSkewMs(response.headers.get("date"), Date.now());
      options.clientOptions?.onResponse?.(response, sentAt);
    },
  });
  const checks: Check[] = [];
  let reachable = true;
  try {
    await client.collectionsList({ limit: 1 });
    checks.push(pass("outline", `${publicUrl(config.outline.baseUrl)} answers and accepts the API key`));
  } catch (error) {
    reachable = false;
    // A 404 or a redirect is how an address that is not Outline's API answers: the base address is what to look at.
    const hint = error instanceof OutlineNotFoundError || error instanceof OutlineInvalidResponseError ? "; check outline.baseUrl, the address without \"/api\"" : "";
    checks.push(fail("outline", `${error instanceof OutlineError ? error.message : `cannot reach Outline (${code(error)})`}${hint}`));
  }
  if (!reachable) {
    checks.push(fail("webhook", "not checked: the outline check above failed"));
    checks.push(fail("clock", "not checked: the outline check above failed"));
    return checks;
  }
  const wanted = { url: webhookUrlFor(config.server), events: WEBHOOK_EVENTS, secret: config.server.webhookSecret };
  try {
    const assessment = assessWebhook(await listWebhooks(client), wanted);
    checks.push(webhookCheck(assessment, wanted.url));
  } catch (error) {
    checks.push(fail("webhook", error instanceof OutlineError ? error.message : `webhookSubscriptions.list failed (${code(error)})`));
  }
  checks.push({ name: "clock", ...judgeClock(skew, config.server.signatureMaxAgeMs) });
  return checks;
}

function webhookCheck(assessment: ReturnType<typeof assessWebhook>, url: string): Check {
  if (assessment.kind === "missing") {
    return fail("webhook", `none of the ${assessment.existing} webhook${assessment.existing === 1 ? "" : "s"} points at ${url}; run "outline-sync webhook register"`);
  }
  const { subscription } = assessment;
  if (assessment.kind === "match") {
    const note = assessment.secretCompared ? "and its secret matches" : "its secret is not shown to this key, so it was not compared";
    return pass("webhook", `${subscription.url} is enabled with ${subscription.events.length} events, ${note}`);
  }
  const changes = assessment.changes.map((change) => change.replace(/^its /u, "")).join(", ");
  return fail("webhook", `"${subscription.name}" at ${subscription.url} differs in ${changes}; run "outline-sync webhook register"`);
}
