import type { Logger } from "pino";
import type { Config } from "../config/schema";
import { createLogger } from "../logging/logger";
import { OutlineClient, type ClientOptions } from "../outline/client";
import { AddressInUseError, buildServer, type WebhookHandler, type WebhookServer } from "../server/server";
import { Store } from "../store/store";

export class StartupError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StartupError";
  }
}

export interface Resources {
  readonly config: Config;
  readonly logger: Logger;
  readonly store: Store;
  readonly client: OutlineClient;
  close(): void;
}

export interface AppContext {
  readonly config: Config;
  readonly logger: Logger;
  readonly store: Store;
  readonly client: OutlineClient;
  readonly server: WebhookServer;
  stop(): Promise<void>;
}

export interface ContextOptions {
  readonly onEvent: WebhookHandler;
  // Resources the caller opened earlier, to resolve the targets before anything listens. They stay
  // open when a later step fails; the caller closes them.
  readonly resources?: Resources | undefined;
  readonly clientOptions?: ClientOptions | undefined;
}

export interface ResourceOptions {
  readonly clientOptions?: ClientOptions | undefined;
}

export function openResources(config: Config, options: ResourceOptions = {}): Resources {
  const logger = createLog(config);
  const store = new Store(config.storage.sqlitePath);
  return { config, logger, store, client: new OutlineClient(config.outline, options.clientOptions ?? {}), close: () => store.close() };
}

// Each step that can fail cleans up the ones before it, so a failed start leaves nothing behind.
export async function createContext(config: Config, options: ContextOptions): Promise<AppContext> {
  const opened = options.resources ?? openResources(config, { clientOptions: options.clientOptions });
  try {
    const server = await listen(config, opened.logger, opened.store, options.onEvent);
    opened.logger.info({ host: server.host, port: server.port }, "webhook receiver listening");
    return {
      config,
      logger: opened.logger,
      store: opened.store,
      client: opened.client,
      server,
      async stop() {
        await server.stop();
        opened.store.close();
      },
    };
  } catch (error) {
    if (options.resources === undefined) opened.close();
    throw error;
  }
}

function createLog(config: Config): Logger {
  try {
    return createLogger(config.log);
  } catch (error) {
    const code = error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? undefined) : undefined;
    const where = config.log.destination === "stdout" ? "standard output" : `the log folder ${config.log.dir}`;
    throw new StartupError(`cannot write to ${where}${code === undefined ? "" : ` (${code})`}`, { cause: error });
  }
}

async function listen(config: Config, logger: Logger, store: Store, onEvent: WebhookHandler): Promise<WebhookServer> {
  const { host, port } = config.server;
  try {
    return await buildServer({ server: config.server, logger, store, onEvent });
  } catch (error) {
    if (error instanceof AddressInUseError) throw error;
    throw new StartupError(`cannot listen on ${host}:${port}`, { cause: error });
  }
}
