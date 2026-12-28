import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import type { Logger } from "pino";
import type { Config } from "../config/schema";
import { MAX_BODY_BYTES, parseWebhookEnvelope, type WebhookEnvelope } from "./payload";
import { verifyOutlineSignature } from "./signature";

// The delivery is answered before the webhook work runs, so a slow sync never causes an Outline
// retry. Bun 1.4.5 wrote the response before zero-delay timers, which is where the pattern comes
// from; a timer keeps that order on Node as well.
const HANDOFF_DELAY_MS = 0;
const IDLE_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const HEADERS_TIMEOUT_MS = 20_000;
// In-flight requests get this long to finish during a stop; a sender that stalls mid-body
// cannot hold the stop hostage longer, because the request timeout would otherwise apply.
const STOP_DRAIN_MS = 1_000;
const MS_PER_SECOND = 1000;
const PROBE_TIMEOUT_MS = 1000;
// A health answer is a few dozen bytes; anything larger is not one of ours.
const PROBE_BODY_BYTES = 256;
const JSON_MEDIA_TYPE = "application/json";
// Built per failure: a Response carries a body that can be read only once.
const internalError = () => new Response("internal error", { status: 500, headers: { "content-type": "text/plain; charset=utf-8" } });
const TOO_LARGE = Symbol("body too large");
// Header names that belong to a connection, not to a delivery; they are left behind when the
// request is rebuilt as a web-standard Request.
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);

export interface DeliveryStore {
  recordDelivery(id: string): boolean;
}

export type WebhookHandler = (envelope: WebhookEnvelope) => void | Promise<void>;

export interface ServerDependencies {
  readonly server: Config["server"];
  readonly logger: Logger;
  readonly store: DeliveryStore;
  readonly onEvent: WebhookHandler;
}

export interface WebhookServer {
  readonly host: string;
  readonly port: number;
  stop(): Promise<void>;
}

export class AddressInUseError extends Error {
  readonly host: string;
  readonly port: number;

  constructor(host: string, port: number) {
    super(`something is already answering on ${host}:${port}: another copy of this app or another service. Stop it, or change server.port.`);
    this.name = "AddressInUseError";
    this.host = host;
    this.port = port;
  }
}

// A same-address conflict is reported by the bind itself (EADDRINUSE on Node), but a copy bound
// to another address on the same port is invisible to that error, and a hung listener costs a
// timeout to find over HTTP. Both are asked first, so the bind error is the backstop.
export async function buildServer(deps: ServerDependencies): Promise<WebhookServer> {
  const { host, port: requested } = deps.server;
  if (await taken(host, requested)) throw new AddressInUseError(host, requested);
  const receiver = new Receiver(deps);
  const adapter = new Adapter(receiver, deps.logger);
  const server = createHttpServer((request, response) => adapter.handle(request, response));
  server.keepAliveTimeout = IDLE_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code !== "EADDRINUSE") deps.logger.error({ err: error }, "server error");
  });
  await listen(server, host, requested);
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server did not report its port");
  return {
    host,
    port: address.port,
    async stop() {
      adapter.stopping();
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      await bounded(STOP_DRAIN_MS, adapter.idle());
      await receiver.drain();
      server.closeAllConnections();
      await closed;
    },
  };
}

async function listen(server: HttpServer, host: string, port: number): Promise<void> {
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen({ host, port }, () => {
        server.off("error", reject);
        resolve();
      });
    });
  } catch (error) {
    // Bun's node:http reports an address the machine does not have as EADDRINUSE; a real conflict
    // cannot happen for port 0, and for a real port the kernel is asked once more, so an address
    // the machine does not have stays a start-up failure instead of a taken-port guess.
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE" && port !== 0 && !(await unusable(host, port))) {
      throw new AddressInUseError(host, port);
    }
    throw error;
  }
}

function unusable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRNOTAVAIL"));
    probe.listen({ host, port, exclusive: true }, () => probe.close(() => resolve(false)));
  });
}

class Receiver {
  private readonly logger: Logger;
  private readonly store: DeliveryStore;
  private readonly onEvent: WebhookHandler;
  private readonly secret: string;
  private readonly maxAgeMs: number;
  private readonly startedAt = Date.now();
  private readonly inFlight = new Set<Promise<void>>();

  constructor(deps: ServerDependencies) {
    this.logger = deps.logger;
    this.store = deps.store;
    this.onEvent = deps.onEvent;
    this.secret = deps.server.webhookSecret;
    this.maxAgeMs = deps.server.signatureMaxAgeMs;
  }

  async route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/webhook") {
      if (request.method !== "POST") return notAllowed("POST");
      return this.receive(request);
    }
    if (pathname === "/health") {
      if (request.method !== "GET" && request.method !== "HEAD") return notAllowed("GET");
      const uptimeSeconds = Math.floor((Date.now() - this.startedAt) / MS_PER_SECOND);
      return Response.json({ ok: true, uptimeSeconds }, { headers: { "cache-control": "no-store" } });
    }
    return new Response("not found", { status: 404 });
  }

  failed(error: unknown): Response {
    this.logger.error({ err: error }, "request failed");
    return internalError();
  }

  async receive(request: Request): Promise<Response> {
    const raw = new Uint8Array(await request.arrayBuffer());
    const signature = verifyOutlineSignature(raw, request.headers.get("outline-signature"), this.secret, { maxAgeMs: this.maxAgeMs });
    if (!signature.ok) {
      this.logger.warn({ reason: signature.reason }, "webhook rejected: signature check failed");
      return new Response("unauthorized", { status: 401 });
    }
    if (!isJson(request.headers.get("content-type"))) {
      this.logger.warn("webhook rejected: body is not declared as JSON");
      return new Response("unsupported media type", { status: 415 });
    }
    const parsed = parseWebhookEnvelope(raw);
    if (!parsed.ok) {
      this.logger.warn({ problems: parsed.problems }, "webhook rejected: unexpected payload");
      return new Response("bad request", { status: 400 });
    }
    const envelope = parsed.envelope;
    const fields = { eventId: envelope.id, event: envelope.event, ageMs: Date.now() - signature.timestamp };
    if (this.store.recordDelivery(envelope.id)) {
      this.logger.info(fields, "webhook accepted");
      this.handOff(envelope);
    } else {
      this.logger.info(fields, "webhook ignored: this delivery was already processed");
    }
    return Response.json({ ok: true });
  }

  private handOff(envelope: WebhookEnvelope): void {
    const work = (async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, HANDOFF_DELAY_MS));
      await this.onEvent(envelope);
    })().catch((error: unknown) => {
      this.logger.error({ err: error, eventId: envelope.id, event: envelope.event }, "webhook handler failed");
    });
    this.inFlight.add(work);
    void work.then(() => {
      this.inFlight.delete(work);
    });
  }

  async drain(): Promise<void> {
    await Promise.all([...this.inFlight]);
  }
}

// node:http hands over streams; the receiver speaks Request and Response. This side buffers the
// body — with the size limit that used to be enforced before any handler ran — and carries the
// answer back out.
class Adapter {
  private readonly receiver: Receiver;
  private readonly logger: Logger;
  private readonly pending = new Set<Promise<void>>();
  private stopped = false;

  constructor(receiver: Receiver, logger: Logger) {
    this.receiver = receiver;
    this.logger = logger;
  }

  stopping(): void {
    this.stopped = true;
  }

  handle(request: IncomingMessage, response: ServerResponse): void {
    // A request that arrives on an established connection during the stop is answered, not cut.
    if (this.stopped) {
      refuse(response);
      return;
    }
    const work = this.dispatch(request, response);
    this.pending.add(work);
    void work.then(
      () => this.pending.delete(work),
      (error: unknown) => {
        this.pending.delete(work);
        this.logger.error({ err: error }, "request failed");
      },
    );
  }

  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  private async dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const method = request.method ?? "GET";
      const body = method === "GET" || method === "HEAD" ? undefined : await this.read(request);
      if (body === TOO_LARGE) {
        await write(response, new Response(null, { status: 413 }), method, this.logger);
        return;
      }
      const answer = await this.receiver.route(new Request(url(request), { method, headers: headersOf(request), body }));
      await write(response, answer, method, this.logger);
    } catch (error) {
      if (wentAway(request, error)) {
        this.logger.debug({ err: error }, "the client went away mid-request");
        response.destroy();
        return;
      }
      await write(response, this.receiver.failed(error), request.method ?? "GET", this.logger);
    }
  }

  private async read(request: IncomingMessage): Promise<Uint8Array | typeof TOO_LARGE> {
    const declared = single(request.headers["content-length"]);
    if (declared !== undefined && Number(declared) > MAX_BODY_BYTES) return TOO_LARGE;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const part = chunk as Buffer;
      size += part.length;
      if (size > MAX_BODY_BYTES) return TOO_LARGE;
      chunks.push(part);
    }
    return Buffer.concat(chunks);
  }
}

function refuse(response: ServerResponse): void {
  try {
    response.writeHead(503, { "content-type": "text/plain; charset=utf-8", connection: "close" });
    response.end("shutting down");
  } catch {
    // the answer was already written, or the client is gone
  }
}

function write(response: ServerResponse, answer: Response, method: string, logger: Logger): Promise<void> {
  return (async () => {
    try {
      const headers: Record<string, string> = {};
      answer.headers.forEach((value, name) => {
        headers[name] = value;
      });
      response.writeHead(answer.status, headers);
      const body = method === "HEAD" ? undefined : Buffer.from(await answer.arrayBuffer());
      await new Promise<void>((resolve) => {
        response.end(body, () => resolve());
      });
    } catch (error) {
      // A response that cannot be written is cut off, so the client cannot hang waiting for it.
      response.destroy();
      logger.warn({ err: error }, "the response could not be written");
    }
  })();
}

function url(request: IncomingMessage): string {
  const authority = single(request.headers.host) ?? "localhost";
  try {
    return new URL(request.url ?? "/", `http://${authority}`).toString();
  } catch {
    // an absolute-form or asterisk target, which no route answers anyway
    return `http://${authority}/`;
  }
}

function headersOf(request: IncomingMessage): Headers {
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    if (Array.isArray(value)) {
      for (const item of value) entries.push([name, item]);
    } else {
      entries.push([name, value]);
    }
  }
  return new Headers(entries);
}

const single = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value);

// A client that hangs up mid-request is routine, not a failure worth an error line.
function wentAway(request: IncomingMessage, error: unknown): boolean {
  if (request.aborted) return true;
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ECONNRESET" || code === "EPIPE" || code === "ERR_STREAM_PREMATURE_CLOSE" || code === "ERR_ABORTED";
}

async function bounded(ms: number, work: Promise<unknown>): Promise<void> {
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

function notAllowed(allow: string): Response {
  return new Response("method not allowed", { status: 405, headers: { allow } });
}

function isJson(contentType: string | null): boolean {
  return contentType?.split(";")[0]?.trim().toLowerCase() === JSON_MEDIA_TYPE;
}

// Who has a port: nothing, a copy of this app (it answers /health the way this app does), or
// another service. Asked before the app binds, and by the doctor command.
export type PortState = "free" | "outline-sync" | "other";

// The kernel is asked first here: it answers at once, where a service that is hung costs a timeout.
async function taken(host: string, port: number): Promise<boolean> {
  return (await listening(host, port)) || (await answering(host, port)) !== undefined;
}

export async function inspectPort(host: string, port: number): Promise<PortState> {
  if (port === 0) return "free";
  // Over HTTP first: a copy of this app shares its port so freely that the kernel does not always see it.
  const overHttp = await answering(host, port);
  if (overHttp !== undefined) return overHttp;
  return (await listening(host, port)) ? "other" : "free";
}

// Exclusive, so that the probe never shares the port the way a production server does.
// Any other refusal is left to the real bind to report.
function listening(host: string, port: number): Promise<boolean> {
  if (port === 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const probe = createNetServer();
    probe.once("error", (error: NodeJS.ErrnoException) => resolve(error.code === "EADDRINUSE"));
    probe.listen({ host, port, exclusive: true }, () => probe.close(() => resolve(false)));
  });
}

// A copy of this app bound to another address on the same port is caught here, by what it answers.
async function answering(host: string, port: number): Promise<PortState | undefined> {
  if (port === 0) return undefined;
  const target = host === "" || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const literal = target.includes(":") && !target.startsWith("[") ? `[${target}]` : target;
  try {
    const response = await fetch(`http://${literal}:${port}/health`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), redirect: "manual" });
    if (response.status <= 0) return undefined;
    const json = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === JSON_MEDIA_TYPE;
    if (!json || !small(response)) {
      await response.body?.cancel().catch(() => undefined);
      return "other";
    }
    return isHealth(await response.json()) ? "outline-sync" : "other";
  } catch {
    return undefined;
  }
}

function small(response: Response): boolean {
  const declared = response.headers.get("content-length");
  return declared === null || (/^\d+$/u.test(declared) && Number(declared) <= PROBE_BODY_BYTES);
}

function isHealth(value: unknown): boolean {
  return typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === true && typeof (value as { uptimeSeconds?: unknown }).uptimeSeconds === "number";
}
