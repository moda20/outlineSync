import fs from "node:fs";
import type { Logger } from "pino";
import { publicUrl, maskConfig } from "../config/mask";
import { loadConfig, type LoadOptions, type LoadedConfig } from "../config/loader";
import type { Config } from "../config/schema";
import type { EnvRefs } from "../config/env";
import { logTarget } from "../logging/logger";
import { scrubText } from "../logging/scrub";
import type { ClientOptions } from "../outline/client";
import { OutlineError } from "../outline/errors";
import { AddressInUseError } from "../server/server";
import { MigrationError } from "../store/migrations";
import { StoreError } from "../store/store";
import { SyncEngine } from "../sync/engine";
import { removeStaleTemporaryFiles, sha256 } from "../sync/files";
import type { RunReport, TargetCounts } from "../sync/report";
import { describeTarget, resolveTargets, TargetResolutionError, whereTargetWrites, type Resolution, type ResolvedTarget } from "../sync/resolve";
import { APP_VERSION } from "../version";
import { createContext, openResources, StartupError, type AppContext, type Resources } from "./context";
import { AlreadyRunningError, acquireLock, LockError, lockPathFor, type InstanceLock } from "./lock";
import { HEARTBEAT_INTERVAL_MS, StatusFile, statusPathFor, safeConfigPathFor, syncFinished, writeSafeConfig, type Status } from "./status";

export const EXIT_FAILURE = 1;
export const EXIT_OK = 0;
const DEFAULT_SHUTDOWN_GRACE_MS = 8000;
const SHUTDOWN_MARGIN_MS = 500;
// What a reload may apply without a restart: everything in sync except the root, which the engine
// resolves once and the files already live under.
const APPLICABLE_SYNC_KEYS = ["targets", "reconcileIntervalSeconds", "includeTitleHeading", "debounceMs", "deletion", "conflict"] as const;
const RESTART_REQUIRED_KEYS = ["server", "storage", "log", "outline"] as const;

export interface CommandOutput {
  out(text: string): void;
  err(text: string): void;
}

export interface RunOptions {
  readonly clientOptions?: ClientOptions | undefined;
  // Aborting it stops a running `start` the same way a signal does.
  readonly stop?: AbortSignal | undefined;
  readonly shutdownGraceMs?: number | undefined;
  // Which variables the secrets came from, so that the snapshot a helper may show names them instead of the values.
  readonly envRefs?: EnvRefs | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  // Where the running config was read from: it names the file in the status file, and a reload
  // re-reads it. Without it nothing is fingerprinted and SIGHUP reloads nothing.
  readonly configPath?: string | undefined;
  // Replaced by tests, so a reload can be driven without touching the process environment.
  readonly loadConfig?: ((options: LoadOptions) => LoadedConfig) | undefined;
}

export class RunError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "RunError";
  }
}

export function runSync(config: Config, io: CommandOutput, options: RunOptions = {}): Promise<number> {
  return withInstance(config, options, async (resources) => {
    const resolution = await resolveTargets(resources.client, config.sync.targets, resources.store);
    noteResolution(resources.logger, resolution);
    cleanLeftovers(config, resources.logger);
    const engine = new SyncEngine({
      rootDir: config.sync.rootDir,
      store: resources.store,
      client: resources.client,
      logger: resources.logger,
      targets: resolution.targets,
      sync: config.sync,
    });
    resources.logger.info("manual sync started");
    const report = await engine.reconcileAll("manual");
    printSyncReport(io, config, report, resolution);
    const status = new StatusFile(statusPathFor(config.storage.sqlitePath), config.sync.rootDir, logTarget(config.log));
    recordStatus(resources.logger, status, {
      ...syncFinished(report, resources.store.docCounts().active, collectionsOf(resolution.targets)),
      state: "stopped",
    });
    return report.errors === 0 ? EXIT_OK : EXIT_FAILURE;
  });
}

export function runStart(config: Config, io: CommandOutput, options: RunOptions = {}): Promise<number> {
  return withInstance(config, options, async (resources) => {
    const logger = resources.logger;
    const status = new StatusFile(statusPathFor(config.storage.sqlitePath), config.sync.rootDir, logTarget(config.log));
    const refresh = (patch: Partial<Status>) => recordStatus(logger, status, patch);
    refresh({ state: "starting", pid: process.pid, startedAt: now(), heartbeatAt: now(), ...fingerprintOf(options.configPath) });
    // The menu bar helper exists on macOS only, and the snapshot is written for it alone.
    if ((options.platform ?? process.platform) === "darwin") recordSafeConfig(logger, config, options.envRefs);
    try {
      return await serve(config, io, options, resources, logger, status, refresh);
    } catch (error) {
      // A start that failed must not leave "starting" behind for a helper to read.
      refresh({ state: "stopped" });
      throw error;
    }
  });
}

type Refresh = (patch: Partial<Status>) => void;

// The mutable side of a running app: which engine a webhook must reach, whether a reload was
// asked for before the app could take it or while one was already running, whether one is
// running, and whether the app is going down. The app counts as ready only once the first engine
// runs: a reload that lands while the app is still starting would drain an engine that was never
// started and leave a second one.
interface DaemonState {
  engine: SyncEngine | undefined;
  pendingReload: boolean;
  reloading: boolean;
  stopping: boolean;
  ready: boolean;
}

async function serve(
  config: Config,
  io: CommandOutput,
  options: RunOptions,
  resources: Resources,
  logger: Logger,
  status: StatusFile,
  refresh: Refresh,
): Promise<number> {
  const configPath = options.configPath;
  const load = options.loadConfig ?? loadConfig;
  const state: DaemonState = { engine: undefined, pendingReload: false, reloading: false, stopping: false, ready: false };
  // The config in effect, which a reload is diffed against: the start config at first, then the
  // composite each applied reload leaves behind. Diffing against the start config alone would
  // leave a second edit that reverts a field to its start-time value with an empty diff.
  let running: Config = config;
  const reload = async (configPath: string): Promise<void> => {
    let fresh: LoadedConfig;
    let freshSha: string;
    try {
      fresh = load({ configPath });
      freshSha = sha256(fs.readFileSync(configPath));
    } catch (error) {
      logger.error({ err: error }, "config reload failed; the running config stays");
      return;
    }
    const applied = appliedSyncFields(running, fresh.config);
    const restartRequired = restartRequiredFields(running, fresh.config);
    if (restartRequired.length > 0) logger.warn({ fields: restartRequired }, "config reload: these fields need a restart and were not applied");
    let resolution: Resolution | undefined;
    if (applied.length > 0) {
      let engine: SyncEngine;
      try {
        resolution = await resolveTargets(resources.client, fresh.config.sync.targets, resources.store);
        noteResolution(logger, resolution);
        engine = new SyncEngine({
          rootDir: running.sync.rootDir,
          store: resources.store,
          client: resources.client,
          logger,
          targets: resolution.targets,
          // rootDir needs a restart, so the running one stays; the rest of the section is fresh.
          sync: { ...fresh.config.sync, rootDir: running.sync.rootDir },
          onRunFinished: onRunFinished(resources, refresh),
        });
      } catch (error) {
        logger.error({ err: error }, "config reload failed; the running config stays");
        return;
      }
      const current = state.engine;
      // The old engine is taken out of reach before its drain is awaited: a webhook or a sync
      // signal handed to it meanwhile would run after the drain gave up waiting, beside the new
      // engine's own pass.
      state.engine = undefined;
      if (current !== undefined) await current.shutdown(options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS);
      if (state.stopping) return;
      state.engine = engine;
      engine.start();
      void engine.reconcileAll("reload");
    }
    // What runs from here on: the fresh file, with every field that needs a restart still the old
    // one, because those were not applied.
    running = {
      ...fresh.config,
      server: running.server,
      storage: running.storage,
      log: running.log,
      outline: running.outline,
      sync: { ...fresh.config.sync, rootDir: running.sync.rootDir },
    };
    // The sha only advances when the whole file was applied: a hybrid reload leaves it at the
    // config the app fully runs, so a helper keeps saying that the file moved ahead. The pending
    // flag covers the one case the sha alone cannot: the file edited back to that very config,
    // while the daemon still runs the parts the hybrid reload applied.
    refresh({
      configFile: configPath,
      configLoadedAt: now(),
      restartPending: restartRequired.length > 0,
      ...(restartRequired.length === 0 ? { configSha: freshSha } : {}),
      ...(applied.includes("sync.targets") && resolution !== undefined
        ? { docs: resources.store.docCounts().active, collections: collectionsOf(resolution.targets) }
        : {}),
    });
    // The helper shows what runs, and what runs after a hybrid reload is the composite: the fresh
    // sync settings beside the restart-only ones the daemon kept. envRefs name the fresh file's
    // variables either way.
    if ((options.platform ?? process.platform) === "darwin") recordSafeConfig(logger, running, fresh.envRefs);
    logger.info({ applied, restartRequired }, "config reloaded");
  };
  const requestReload = () => {
    if (state.stopping) return;
    if (configPath === undefined) {
      logger.debug("a reload signal is ignored: the app was not started from a config file");
      return;
    }
    if (state.engine === undefined || !state.ready) {
      state.pendingReload = true;
      return;
    }
    if (state.reloading) {
      // Queued, not dropped: the running reload has already read the file, so a change that
      // lands meanwhile is applied by the reload that follows it.
      state.pendingReload = true;
      return;
    }
    state.reloading = true;
    void reload(configPath).finally(() => {
      state.reloading = false;
      if (state.pendingReload) {
        state.pendingReload = false;
        requestReload();
      }
    });
  };
  const syncNow = () => {
    if (state.stopping) return;
    if (state.reloading) {
      // The engines are being swapped; a sync now could land on one that is draining. The next
      // signal after the reload runs the pass.
      logger.debug("a sync signal while a reload runs is ignored");
      return;
    }
    const engine = state.engine;
    if (engine === undefined) {
      logger.debug("a sync signal before the app is up is ignored");
      return;
    }
    void engine.reconcileAll("manual");
  };
  // Both signals end the process by default, so they are handled from the first statement on: a
  // reload or a sync asked for while the app starts must not kill it before it can obey.
  process.on("SIGHUP", requestReload);
  process.on("SIGUSR1", syncNow);
  try {
    const resolution = await resolveTargets(resources.client, config.sync.targets, resources.store);
    noteResolution(logger, resolution);
    cleanLeftovers(config, logger);
    const engine = new SyncEngine({
      rootDir: config.sync.rootDir,
      store: resources.store,
      client: resources.client,
      logger,
      targets: resolution.targets,
      sync: config.sync,
      onRunFinished: onRunFinished(resources, refresh),
    });
    state.engine = engine;
    const context = await createContext(config, { onEvent: (envelope) => state.engine?.handler(envelope), resources, clientOptions: options.clientOptions });
    const counts = { docs: resources.store.docCounts().active, collections: collectionsOf(resolution.targets) };
    logger.info(startupDetails(config, resolution, context, status.path), "started");
    io.out(startupSummary(config, resolution, context, status.path));
    refresh({ state: "running", server: `${context.server.host}:${context.server.port}`, ...counts, heartbeatAt: now() });
    engine.start();
    void engine.reconcileAll("startup");
    state.ready = true;
    if (state.pendingReload) {
      state.pendingReload = false;
      requestReload();
    }
    return await untilStopped(context, state, status, options, refresh, { reload: requestReload, syncNow });
  } finally {
    process.off("SIGHUP", requestReload);
    process.off("SIGUSR1", syncNow);
  }
}

function untilStopped(
  context: AppContext,
  state: DaemonState,
  status: StatusFile,
  options: RunOptions,
  refresh: Refresh,
  signals: { readonly reload: () => void; readonly syncNow: () => void },
): Promise<number> {
  const logger = context.logger;
  const signal = options.stop;
  return new Promise<number>((resolve) => {
    const heartbeat = setInterval(() => refresh({ heartbeatAt: now() }), HEARTBEAT_INTERVAL_MS);
    const finish = (code: number) => {
      clearInterval(heartbeat);
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      process.off("SIGHUP", signals.reload);
      process.off("SIGUSR1", signals.syncNow);
      signal?.removeEventListener("abort", stop);
      resolve(code);
    };
    const stop = () => {
      // A second signal while stopping must not cut the clean stop short: the status file would
      // stay at "running" and the lock would stay behind. The first signal is honoured, with exit code 0.
      if (state.stopping) return;
      state.stopping = true;
      clearInterval(heartbeat);
      void shutdown(context, state.engine, status, options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS).then(finish, (error: unknown) => {
        logger.error({ err: error }, "stopping failed");
        finish(EXIT_FAILURE);
      });
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    if (signal !== undefined) {
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) stop();
    }
  });
}

async function shutdown(context: AppContext, engine: SyncEngine | undefined, status: StatusFile, graceMs: number): Promise<number> {
  const { logger, store, server } = context;
  logger.info({ pid: process.pid }, "stopping");
  const docs = store.docCounts().active;
  const drained = Promise.all([server.stop(), engine?.shutdown(graceMs) ?? Promise.resolve()]).catch((error: unknown) => {
    logger.error({ err: error }, "stopping: waiting for the work in progress failed");
  });
  await within(graceMs + SHUTDOWN_MARGIN_MS, drained);
  recordStatus(logger, status, { state: "stopped", docs, heartbeatAt: now() });
  // A stop signal was honoured even when the last steps fail; the failure is what has to be looked at.
  try {
    // Bounded like the steps above it: a receiver or a database that will not close must not
    // hold the process either.
    await within(graceMs + SHUTDOWN_MARGIN_MS, context.stop());
  } catch (error) {
    logger.error({ err: error }, "stopping: the receiver or the database could not be closed cleanly");
  }
  logger.info({ pid: process.pid }, "stopped");
  return EXIT_OK;
}

function onRunFinished(resources: Resources, refresh: Refresh): (report: RunReport) => void {
  return (report) => refresh(syncFinished(report, resources.store.docCounts().active, collectionsOf(report.targets.map((line) => line.target))));
}

function fingerprintOf(configPath: string | undefined): Pick<Status, "configFile" | "configSha" | "configLoadedAt"> {
  if (configPath === undefined) return { configFile: null, configSha: null, configLoadedAt: null };
  try {
    return { configFile: configPath, configSha: sha256(fs.readFileSync(configPath)), configLoadedAt: now() };
  } catch {
    return { configFile: configPath, configSha: null, configLoadedAt: null };
  }
}

// The keys of an object are sorted before it is stringified, so a file whose sections were only
// reordered does not look like a change; the order of a list still matters.
function stableString(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableString).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  const fields = Object.entries(value as Record<string, unknown>).sort(([left], [right]) => (left < right ? -1 : 1));
  return `{${fields.map(([key, field]) => `${JSON.stringify(key)}:${stableString(field)}`).join(",")}}`;
}

function appliedSyncFields(running: Config, fresh: Config): string[] {
  return APPLICABLE_SYNC_KEYS.filter((key) => stableString(running.sync[key]) !== stableString(fresh.sync[key])).map((key) => `sync.${key}`);
}

function restartRequiredFields(running: Config, fresh: Config): string[] {
  const changed: string[] = RESTART_REQUIRED_KEYS.filter((key) => stableString(running[key]) !== stableString(fresh[key]));
  if (running.sync.rootDir !== fresh.sync.rootDir) changed.push("sync.rootDir");
  return changed;
}

function printSyncReport(io: CommandOutput, config: Config, report: RunReport, resolution: Resolution): void {
  const seconds = ((Date.parse(report.finishedAt) - Date.parse(report.startedAt)) / 1000).toFixed(1);
  const lines = [
    `${report.errors === 0 ? "Synced" : "Synced with errors"} ${count(report.targets.length, "target")} to ${config.sync.rootDir} in ${seconds} s: ` +
      `${report.docsWritten} written, ${report.docsDeleted} deleted, ${skippedOf(report)} skipped, ${report.errors} errors`,
  ];
  for (const line of report.targets) lines.push(`  ${describeTarget(line.target)} (${whereTargetWrites(line.target)}): ${summarize(line)}`);
  for (const warning of resolution.warnings) lines.push(`  warning: ${warning}`);
  for (const line of report.targets) {
    for (const note of line.notes) lines.push(`  warning: ${describeTarget(line.target)}: ${note}`);
    for (const message of line.errors) lines.push(`  error: ${describeTarget(line.target)}: ${message}`);
  }
  io.out(`${lines.map(scrubText).join("\n")}\n`);
}

function summarize(counts: TargetCounts): string {
  const kept = counts.kept === 0 ? "" : `, ${counts.kept} kept`;
  const unconfirmed = counts.unconfirmed === 0 ? "" : `, ${counts.unconfirmed} unconfirmed`;
  return `${counts.written} written, ${counts.deleted} deleted, ${counts.skipped} skipped${kept}${unconfirmed}, ${counts.unchanged} unchanged`;
}

function noteResolution(logger: Logger, resolution: Resolution): void {
  for (const warning of resolution.warnings) logger.warn({ problem: warning }, "target is not in Outline yet");
  for (const note of resolution.notes) logger.warn({ note }, "a stored binding no longer fits; the target was resolved by what the config says");
}

function startupDetails(config: Config, resolution: Resolution, context: AppContext, statusFile: string) {
  return {
    version: APP_VERSION,
    pid: process.pid,
    server: { host: context.server.host, port: context.server.port },
    outline: publicUrl(config.outline.baseUrl),
    targets: resolution.targets.map((target) => ({ target: describeTarget(target), writes: whereTargetWrites(target) })),
    targetsNotFound: resolution.warnings,
    syncRoot: config.sync.rootDir,
    database: config.storage.sqlitePath,
    statusFile,
    log: logTarget(config.log),
    reconcileIntervalSeconds: config.sync.reconcileIntervalSeconds,
    debounceMs: config.sync.debounceMs,
    deletionPropagates: config.sync.deletion.propagate,
    conflictMode: config.sync.conflict.mode,
  };
}

function startupSummary(config: Config, resolution: Resolution, context: AppContext, statusFile: string): string {
  const lines = [
    `outline-sync ${APP_VERSION} starting (process ${process.pid})`,
    `  webhooks  http://${context.server.host}:${context.server.port}/webhook`,
    `  outline   ${publicUrl(config.outline.baseUrl)}`,
    ...resolution.targets.map((target) => `  target    ${describeTarget(target)} writes to ${whereTargetWrites(target)}`),
    ...resolution.warnings.map((warning) => `  warning   ${warning}`),
    `  files     ${config.sync.rootDir}`,
    `  database  ${config.storage.sqlitePath}`,
    `  status    ${statusFile}`,
    `  logs      ${logTarget(config.log) ?? "stdout"} (${config.log.level})`,
  ];
  return `${lines.map(scrubText).join("\n")}\n`;
}

function recordStatus(logger: Logger, status: StatusFile, patch: Partial<Status>): void {
  try {
    status.update(patch);
  } catch (error) {
    logger.warn({ err: error, file: status.path }, "the status file could not be written");
  }
}

// A copy of the config with its secrets masked, for the menu bar helper to show. It holds what
// `config show --json` prints and nothing more.
function recordSafeConfig(logger: Logger, config: Config, envRefs: EnvRefs | undefined): void {
  const file = safeConfigPathFor(config.storage.sqlitePath);
  try {
    writeSafeConfig(file, maskConfig(config, envRefs ?? new Map()));
  } catch (error) {
    logger.warn({ err: error, file }, "the masked configuration for the menu bar helper could not be written");
  }
}

function cleanLeftovers(config: Config, logger: Logger): void {
  const removed = removeStaleTemporaryFiles(config.sync.rootDir);
  if (removed > 0) logger.info({ removed, syncRoot: config.sync.rootDir }, "temporary files left behind by an interrupted write were removed");
}

async function withInstance<T>(config: Config, options: RunOptions, body: (resources: Resources) => Promise<T>): Promise<T> {
  let lock: InstanceLock;
  try {
    lock = acquireLock(lockPathFor(config.storage.sqlitePath));
  } catch (error) {
    throw toRunError(error);
  }
  let resources: Resources | undefined;
  try {
    resources = openResources(config, { clientOptions: options.clientOptions });
    return await body(resources);
  } catch (error) {
    if (resources !== undefined) resources.logger.error({ err: error }, "the command could not finish");
    throw toRunError(error);
  } finally {
    resources?.close();
    lock.release();
  }
}

function toRunError(error: unknown): unknown {
  if (error instanceof TargetResolutionError) return new RunError(`Outline does not match the config:\n  ${error.problems.join("\n  ")}`, { cause: error });
  if (
    error instanceof AlreadyRunningError ||
    error instanceof LockError ||
    error instanceof AddressInUseError ||
    error instanceof StartupError ||
    error instanceof StoreError ||
    error instanceof MigrationError ||
    error instanceof OutlineError
  ) {
    return new RunError(error.message, { cause: error });
  }
  return error;
}

function collectionsOf(targets: readonly ResolvedTarget[]): number {
  return new Set(targets.map((target) => target.collection.id)).size;
}

function skippedOf(report: RunReport): number {
  return report.targets.reduce((sum, target) => sum + target.skipped, 0);
}

function count(total: number, noun: string): string {
  return `${total} ${noun}${total === 1 ? "" : "s"}`;
}

function now(): string {
  return new Date().toISOString();
}

async function within(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeIsUp = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([work, timeIsUp]);
  } finally {
    clearTimeout(timer);
  }
}
