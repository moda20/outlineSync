import fs from "node:fs";
import path from "node:path";
import { SqliteDatabase as Database } from "../../src/store/driver";
import { afterEach, spyOn } from "bun:test";
import type { Logger } from "pino";
import type { Config } from "../../src/config/schema";
import { createLogger } from "../../src/logging/logger";
import { OutlineClient } from "../../src/outline/client";
import type { WebhookEnvelope } from "../../src/server/payload";
import { Store } from "../../src/store/store";
import { SyncEngine, type EngineOptions } from "../../src/sync/engine";
import { resolveTargets, type ResolvedTarget, type SyncTarget } from "../../src/sync/resolve";
import { FAKE_KEY } from "../helpers";
import { ManualScheduler } from "./manual-scheduler";
import { API_ORIGIN, OutlineApi, uuid, type OutlineState } from "./outline-api";

const REAL_FETCH = globalThis.fetch;
type FetchImplementation = typeof fetch;

export type Settings = Config["sync"];

export interface Rig {
  readonly dir: string;
  readonly root: string;
  readonly api: OutlineApi;
  readonly client: OutlineClient;
  readonly store: Store;
  readonly logger: Logger;
  readonly scheduler: ManualScheduler;
  readonly settings: Settings;
  query<T>(sql: string, ...params: (string | number)[]): T[];
  // Makes every record look written long ago, as it would be to a pass that runs minutes later.
  backdate(): void;
  file(relative: string): string;
  read(relative: string): string;
  exists(relative: string): boolean;
  files(): string[];
  resolve(targets: readonly SyncTarget[]): Promise<readonly ResolvedTarget[]>;
  engine(targets: readonly ResolvedTarget[], options?: Partial<EngineOptions>): SyncEngine;
  logLines(): Record<string, unknown>[];
  logText(): string;
  close(): void;
}

// Call this before useTempDirs(): a store in a file must be closed while its files still exist.
export function useRigs(): Rig[] {
  const rigs: Rig[] = [];
  afterEach(() => {
    for (const rig of rigs.splice(0)) rig.close();
  });
  return rigs;
}

// A real store in a file, a real sync folder on disk, the real client and resolver, and Outline
// answered from memory. The clock is manual, so debounce and shutdown never wait in real time.
export function createRig(dir: string, state: OutlineState): Rig {
  const root = path.join(dir, "docs");
  const logDir = path.join(dir, "log");
  const api = new OutlineApi(state);
  const spy = spyOn(globalThis, "fetch");
  spy.mockImplementation(Object.assign(api.fetch, { preconnect: REAL_FETCH.preconnect }) as FetchImplementation);
  const client = new OutlineClient({ baseUrl: API_ORIGIN, apiKey: FAKE_KEY }, { sleep: async () => undefined });
  const storeFile = path.join(dir, "state.sqlite");
  const store = new Store(storeFile);
  let reader: Database | undefined;
  let writer: Database | undefined;
  const logger = createLogger({ level: "debug", dir: logDir, maxSize: "1m", keepFiles: 2, destination: "file" });
  const scheduler = new ManualScheduler();
  const settings: Settings = {
    rootDir: root,
    targets: [],
    reconcileIntervalSeconds: 0,
    includeTitleHeading: true,
    debounceMs: 1500,
    deletion: { propagate: false },
    conflict: { mode: "overwrite" },
  };
  const walk = (folder: string, prefix = ""): string[] =>
    fs
      .readdirSync(folder, { withFileTypes: true })
      .flatMap((entry) => {
        const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
        return entry.isDirectory() ? walk(path.join(folder, entry.name), relative) : [relative];
      })
      .sort();
  return {
    dir,
    root,
    api,
    client,
    store,
    logger,
    scheduler,
    settings,
    query: <T>(sql: string, ...params: (string | number)[]): T[] => {
      reader ??= new Database(storeFile, { readonly: true });
      return reader.query(sql).all(...params) as T[];
    },
    backdate: () => {
      writer ??= new Database(storeFile);
      writer.query("UPDATE documents SET last_synced_at = ?").run("2000-01-01T00:00:00.000Z");
    },
    file: (relative) => path.join(root, ...relative.split("/")),
    read: (relative) => fs.readFileSync(path.join(root, ...relative.split("/")), "utf8"),
    exists: (relative) => fs.existsSync(path.join(root, ...relative.split("/"))),
    files: () => (fs.existsSync(root) ? walk(root) : []),
    resolve: async (targets) => (await resolveTargets(client, targets)).targets,
    engine: (targets, options = {}) =>
      new SyncEngine({ rootDir: root, store, client, logger, targets, sync: settings, scheduler, ...options }),
    logLines: () =>
      fs
        .readFileSync(path.join(logDir, "app.log"), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    logText: () => fs.readFileSync(path.join(logDir, "app.log"), "utf8"),
    close: () => {
      reader?.close();
      writer?.close();
      spy.mockRestore();
      store.close();
    },
  };
}

let deliveries = 0;

// What Outline posts for an event: the envelope, and the object as its API presents it (or null).
export function delivery(event: string, model: object | null, documentId?: string): WebhookEnvelope {
  deliveries += 1;
  return {
    id: uuid(deliveries + 1000, "c"),
    actorId: uuid(1, "c"),
    webhookSubscriptionId: uuid(2, "c"),
    createdAt: new Date().toISOString(),
    event,
    payload: { id: documentId ?? idOf(model), model },
  };
}

function idOf(model: object | null): string {
  return model !== null && "id" in model ? String(model.id) : "unknown-document";
}

// Lets the promises started by a timer callback run to completion, without a real wait.
export const settled = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 0));
