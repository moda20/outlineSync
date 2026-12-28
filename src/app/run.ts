import type { Logger } from "pino";
import { publicUrl, maskConfig } from "../config/mask";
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
import { removeStaleTemporaryFiles } from "../sync/files";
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
    refresh({ state: "starting", pid: process.pid, startedAt: now(), heartbeatAt: now() });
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

async function serve(
  config: Config,
  io: CommandOutput,
  options: RunOptions,
  resources: Resources,
  logger: Logger,
  status: StatusFile,
  refresh: Refresh,
): Promise<number> {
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
    onRunFinished: (report) => refresh(syncFinished(report, resources.store.docCounts().active, collectionsOf(report.targets.map((line) => line.target)))),
  });
  const context = await createContext(config, { onEvent: engine.handler, resources, clientOptions: options.clientOptions });
  const counts = { docs: resources.store.docCounts().active, collections: collectionsOf(resolution.targets) };
  logger.info(startupDetails(config, resolution, context, status.path), "started");
  io.out(startupSummary(config, resolution, context, status.path));
  refresh({ state: "running", server: `${context.server.host}:${context.server.port}`, ...counts, heartbeatAt: now() });
  engine.start();
  void engine.reconcileAll("startup");
  return await untilStopped(context, engine, status, options, refresh);
}

function untilStopped(context: AppContext, engine: SyncEngine, status: StatusFile, options: RunOptions, refresh: Refresh): Promise<number> {
  const logger = context.logger;
  const signal = options.stop;
  return new Promise<number>((resolve) => {
    let stopping = false;
    const heartbeat = setInterval(() => refresh({ heartbeatAt: now() }), HEARTBEAT_INTERVAL_MS);
    const finish = (code: number) => {
      clearInterval(heartbeat);
      process.off("SIGTERM", stop);
      process.off("SIGINT", stop);
      signal?.removeEventListener("abort", stop);
      resolve(code);
    };
    const stop = () => {
      // A second signal while stopping must not cut the clean stop short: the status file would
      // stay at "running" and the lock would stay behind. The first signal is honoured, with exit code 0.
      if (stopping) return;
      stopping = true;
      clearInterval(heartbeat);
      void shutdown(context, engine, status, options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS).then(finish, (error: unknown) => {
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

async function shutdown(context: AppContext, engine: SyncEngine, status: StatusFile, graceMs: number): Promise<number> {
  const { logger, store, server } = context;
  logger.info({ pid: process.pid }, "stopping");
  const docs = store.docCounts().active;
  const drained = Promise.all([server.stop(), engine.shutdown(graceMs)]).catch((error: unknown) => {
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
