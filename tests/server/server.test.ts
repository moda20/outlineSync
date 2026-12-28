import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import type { Logger } from "pino";
import { afterEach, describe, expect, test } from "bun:test";
import type { Config } from "../../src/config/schema";
import { createLogger } from "../../src/logging/logger";
import { registerSecret } from "../../src/logging/scrub";
import { AddressInUseError, buildServer, type ServerDependencies, type WebhookServer } from "../../src/server/server";
import { MAX_BODY_BYTES, type WebhookEnvelope } from "../../src/server/payload";
import { Store } from "../../src/store/store";
import { FAKE_KEY, FAKE_SECRET, outlineSignature, readLogLines, useCleanSecrets, useTempDirs, waitFor } from "../helpers";

const DELIVERY_ID = "7d3e2c1b-9a8f-4e5d-b6c7-0f1e2d3c4b5a";
const DOC_ID = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
// Header values and body text that must never reach the log or a response.
const UNREGISTERED = "unregistered-token-0123456789abcdefghijklmnop";
const MARKER = "ol_api_marker-0123456789abcdefghijklmnopqrstuvwxyz";

function delivery(id: string = DELIVERY_ID): Record<string, unknown> {
  return {
    id,
    actorId: "0a9c8f3e-6c1d-4b2e-8f4a-1b2c3d4e5f60",
    webhookSubscriptionId: "5f2b6a4e-0d55-4c43-9a0b-3c8f0f1f6a11",
    createdAt: new Date().toISOString(),
    event: "documents.update",
    payload: { id: DOC_ID, model: { id: DOC_ID, title: "Agents.md", text: "Body", revision: 3 } },
  };
}

interface Rig {
  readonly url: string;
  readonly server: WebhookServer;
  readonly store: Store;
  readonly events: WebhookEnvelope[];
  readonly logDir: string;
  readonly lines: () => Record<string, unknown>[];
  readonly text: () => string;
  readonly settle: () => Promise<void>;
  readonly post: (body?: string, headers?: Record<string, string>) => Promise<Response>;
  readonly stop: () => Promise<void>;
}

interface RigOptions {
  readonly onEvent?: ServerDependencies["onEvent"];
  readonly store?: Pick<Store, "recordDelivery">;
  readonly server?: Partial<Config["server"]>;
  readonly level?: Config["log"]["level"];
}

const rigs: Rig[] = [];

async function start(options: RigOptions = {}): Promise<Rig> {
  const logDir = rigDir("server");
  const logger: Logger = createLogger({ level: options.level ?? "info", dir: logDir, maxSize: "1m", keepFiles: 2, destination: "file" });
  const store = new Store();
  const events: WebhookEnvelope[] = [];
  let handled: (() => void) | undefined;
  const server = await buildServer({
    server: { host: "127.0.0.1", port: 0, webhookSecret: FAKE_SECRET, signatureMaxAgeMs: 300_000, ...options.server },
    logger,
    store: options.store ?? store,
    onEvent:
      options.onEvent ??
      ((envelope) => {
        events.push(envelope);
        handled?.();
      }),
  });
  const rig: Rig = {
    url: `http://127.0.0.1:${server.port}`,
    server,
    store,
    events,
    logDir,
    lines: () => readLogLines(logDir),
    text: () => fs.readFileSync(path.join(logDir, "app.log"), "utf8"),
    settle: () => new Promise<void>((resolve) => void (handled = resolve)),
    post: (body = JSON.stringify(delivery()), headers = signed(body)) => fetch(`${rig.url}/webhook`, { method: "POST", body, headers }),
    stop: async () => {
      await server.stop();
      store.close();
    },
  };
  rigs.push(rig);
  return rig;
}

const signed = (body: string, timestamp: number = Date.now(), secret: string = FAKE_SECRET): Record<string, string> => ({
  "content-type": "application/json",
  "outline-signature": outlineSignature(body, secret, timestamp),
});

useCleanSecrets();
const rigDir = useTempDirs();

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.stop().catch(() => undefined);
});

const quiet = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

describe("the webhook endpoint authenticates before anything else", () => {
  test("a delivery without a signature is refused with 401 and never handed on", async () => {
    const rig = await start();
    const response = await rig.post(JSON.stringify(delivery()), { "content-type": "application/json" });
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("unauthorized");
    await quiet();
    expect(rig.events).toEqual([]);
    expect(rig.store.eventCounts()).toEqual({ pending: 0, byOutcome: {} });
    expect(rig.lines()).toEqual([expect.objectContaining({ level: 40, reason: "missing", msg: "webhook rejected: signature check failed" })]);
  });

  test("a delivery with a wrong signature is refused with 401", async () => {
    const rig = await start();
    const body = JSON.stringify(delivery());
    const tampered = body.replace("Agents.md", "Agents.md ");
    const responses = [
      await rig.post(tampered, signed(body)),
      await rig.post(body, signed(body, Date.now(), FAKE_KEY)),
      await rig.post(body, { "content-type": "application/json", "outline-signature": "t=1,s=2" }),
      await rig.post(body, { "content-type": "application/json", "outline-signature": "" }),
    ];
    for (const response of responses) expect(response.status).toBe(401);
    const reasons = rig.lines().map((line) => line.reason);
    expect(reasons).toEqual(["mismatch", "mismatch", "malformed", "malformed"]);
    expect(rig.events).toEqual([]);
  });

  test("the signature must be over the exact bytes that arrive", async () => {
    const rig = await start();
    const body = JSON.stringify(delivery());
    expect((await rig.post(body, signed(body))).status).toBe(200);
    await rig.settle();
    expect((await rig.post(`${body}\n`, signed(body))).status).toBe(401);
    expect((await rig.post(body, signed(`${body}\n`))).status).toBe(401);
    expect(rig.lines().slice(-2).map((line) => line.reason)).toEqual(["mismatch", "mismatch"]);
    expect(rig.events).toHaveLength(1);
  });

  test("the replay window comes from the config, to the millisecond", async () => {
    const rig = await start({ server: { signatureMaxAgeMs: 1000 } });
    const body = JSON.stringify(delivery());
    expect((await rig.post(body, signed(body, Date.now() - 900))).status).toBe(200);
    await rig.settle();
    const replayed = JSON.stringify(delivery("9d3e2c1b-9a8f-4e5d-b6c7-0f1e2d3c4b5a"));
    expect(await rig.post(replayed, signed(replayed, Date.now() - 1001)).then((response) => response.status)).toBe(401);
    expect(rig.lines().at(-1)).toMatchObject({ reason: "stale" });
    expect(rig.events).toHaveLength(1);
  });

  test("the signature header is matched whatever its case", async () => {
    const rig = await start();
    const body = JSON.stringify(delivery());
    const headers = signed(body);
    const response = await fetch(`${rig.url}/webhook`, {
      method: "POST",
      body,
      headers: { "CONTENT-TYPE": "application/json", "OUTLINE-SIGNATURE": headers["outline-signature"] ?? "" },
    });
    expect(response.status).toBe(200);
    await rig.settle();
    expect(rig.events).toHaveLength(1);
  });
});

describe("the webhook endpoint accepts a signed delivery", () => {
  test("answers 200 and hands the parsed envelope on exactly once", async () => {
    const rig = await start();
    const body = JSON.stringify(delivery());
    const response = await rig.post(body);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(await response.json()).toEqual({ ok: true });
    await rig.settle();
    expect(rig.events).toEqual([JSON.parse(body)]);
    expect(rig.store.recordDelivery(DELIVERY_ID)).toBe(false);
    expect(rig.lines()).toEqual([
      expect.objectContaining({
        level: 30,
        msg: "webhook accepted",
        eventId: DELIVERY_ID,
        event: "documents.update",
        ageMs: expect.any(Number),
      }),
    ]);
  });

  test("the delivery is acknowledged before the handler starts its work", async () => {
    let finished = false;
    const rig = await start({
      onEvent: () => {
        const until = performance.now() + 500;
        while (performance.now() < until) {}
        finished = true;
      },
    });
    const started = performance.now();
    const response = await rig.post();
    const roundTrip = performance.now() - started;
    expect(response.status).toBe(200);
    expect(roundTrip, `the answer took ${Math.round(roundTrip)} ms`).toBeLessThan(300);
    expect(finished).toBe(false);
    await waitFor(() => finished, "the blocking handler to finish");
    expect(finished).toBe(true);
  });

  test("a delivery whose id was seen before is acknowledged again but not handed on twice", async () => {
    const rig = await start();
    expect((await rig.post()).status).toBe(200);
    await rig.settle();
    const second = await rig.post();
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ ok: true });
    await quiet();
    expect(rig.events).toHaveLength(1);
    expect(rig.lines().map((line) => line.msg)).toEqual(["webhook accepted", "webhook ignored: this delivery was already processed"]);
  });

  test("dedupe remembers deliveries across a restart of the receiver", async () => {
    const store = new Store();
    const first = await start({ store: { recordDelivery: (id) => store.recordDelivery(id) } });
    expect((await first.post()).status).toBe(200);
    await first.settle();
    await first.server.stop();
    const second = await start({ store: { recordDelivery: (id) => store.recordDelivery(id) } });
    expect((await second.post()).status).toBe(200);
    await quiet();
    expect(second.events).toEqual([]);
    store.close();
  });

  test("many different deliveries in a row are each handed on once", async () => {
    const rig = await start();
    const ids = Array.from({ length: 12 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    const responses = await Promise.all(ids.map((id) => rig.post(JSON.stringify(delivery(id)))));
    expect(responses.map((response) => response.status)).toEqual(ids.map(() => 200));
    await waitFor(() => rig.events.length === ids.length, "all deliveries to be handed on");
    expect(rig.events.map((envelope) => envelope.id).sort()).toEqual(ids.sort());
  });

  test("a JSON content type with a charset or in upper case is accepted", async () => {
    const rig = await start();
    const body = JSON.stringify(delivery());
    for (const contentType of ["application/json; charset=utf-8", "application/json;charset=UTF-8", "APPLICATION/JSON", "Application/Json; charset=utf-8"]) {
      const response = await rig.post(body, { ...signed(body), "content-type": contentType });
      expect(response.status, contentType).toBe(200);
    }
  });
});

describe("the webhook endpoint refuses what it cannot use", () => {
  test("a body that is not declared as JSON", async () => {
    const rig = await start();
    const body = JSON.stringify(delivery());
    const plain = await rig.post(body, { ...signed(body), "content-type": "text/plain" });
    expect(plain.status).toBe(415);
    expect(await plain.text()).toBe("unsupported media type");
    const none = await fetch(`${rig.url}/webhook`, { method: "POST", body, headers: { "outline-signature": signed(body)["outline-signature"] ?? "" } });
    expect(none.status).toBe(415);
    expect(rig.lines().map((line) => line.msg)).toEqual(["webhook rejected: body is not declared as JSON", "webhook rejected: body is not declared as JSON"]);
    expect(rig.events).toEqual([]);
  });

  test("the signature is checked before the content type", async () => {
    const rig = await start();
    const response = await rig.post(JSON.stringify(delivery()), { "content-type": "text/plain" });
    expect(response.status).toBe(401);
  });

  test("a signed body that is not the expected envelope", async () => {
    const rig = await start();
    const cases: Array<[string, unknown]> = [
      ["not json", ["body: is not valid JSON"]],
      ["[]", ["body: must be a JSON object"]],
      [JSON.stringify({ [MARKER]: 1 }), undefined],
      [JSON.stringify({ ...delivery(), event: MARKER }), ['event: must look like "namespace.name"']],
      [JSON.stringify({ ...delivery(), payload: { id: MARKER } }), ["payload.model: must carry a model, even when it is null"]],
      [JSON.stringify({ ...delivery(), payload: "text" }), ["payload: must be an object with an id"]],
      [JSON.stringify({ ...delivery(), createdAt: MARKER }), ["createdAt: must be an ISO 8601 date and time with a time zone"]],
    ];
    for (const [body] of cases) {
      const response = await rig.post(body);
      expect(response.status, body.slice(0, 40)).toBe(400);
      expect(await response.text()).toBe("bad request");
    }
    await quiet();
    expect(rig.events).toEqual([]);
    expect(rig.store.eventCounts()).toEqual({ pending: 0, byOutcome: {} });
    const rejects = rig.lines().filter((line) => line.msg === "webhook rejected: unexpected payload");
    expect(rejects).toHaveLength(cases.length);
    for (const [index, line] of rejects.entries()) {
      expect(JSON.stringify(line.problems), String(index)).not.toContain(MARKER);
      const expected = cases[index]?.[1];
      if (expected !== undefined) expect(line.problems, String(index)).toEqual(expected);
    }
    expect(rejects[2]?.problems).toHaveLength(6);
  });

  test("a body over the limit is cut off by the server before any handler runs", async () => {
    const rig = await start();
    const response = await rig.post("x".repeat(MAX_BODY_BYTES + 1), {});
    expect(response.status).toBe(413);
    expect(await response.text()).toBe("");
    await quiet();
    expect(rig.lines()).toEqual([]);
    expect(rig.events).toEqual([]);
  });

  test("a body over the limit is cut off even when its length is not declared", async () => {
    const rig = await start();
    const response = await fetch(`${rig.url}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "outline-signature": "t=1,s=2" },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("x".repeat(MAX_BODY_BYTES + 1)));
          controller.close();
        },
      }),
    });
    expect(response.status).toBe(413);
    await quiet();
    expect(rig.events).toEqual([]);
  });
});

describe("health and routing", () => {
  test("GET /health reports ok and an uptime in seconds", async () => {
    const rig = await start();
    const response = await fetch(`${rig.url}/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^application\/json/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { ok: boolean; uptimeSeconds: number };
    expect(body.ok).toBe(true);
    expect(Number.isInteger(body.uptimeSeconds)).toBe(true);
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect((await fetch(`${rig.url}/health?verbose=1#top`)).status).toBe(200);
  });

  test("HEAD /health answers without a body", async () => {
    const rig = await start();
    const response = await fetch(`${rig.url}/health`, { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
  });

  test("any other path is 404", async () => {
    const rig = await start();
    for (const target of ["/", "/webhooks", "/webhook/", "/health/", "/healthz", "/Webhook", "/api/webhook", "/webhook/extra"]) {
      const response = await fetch(`${rig.url}${target}`, { method: "POST", body: "x" });
      expect(response.status, target).toBe(404);
      expect(await response.text()).toBe("not found");
    }
  });

  test("a known path with the wrong method is 405 and names the allowed one", async () => {
    const rig = await start();
    for (const method of ["GET", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const response = await fetch(`${rig.url}/webhook`, { method });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow"), method).toBe("POST");
      expect(await response.text()).toBe("method not allowed");
    }
    const head = await fetch(`${rig.url}/webhook`, { method: "HEAD" });
    expect(head.status).toBe(405);
    expect(head.headers.get("allow")).toBe("POST");
    expect(await head.text()).toBe("");
    for (const method of ["POST", "PUT", "DELETE"]) {
      const response = await fetch(`${rig.url}/health`, { method, body: method === "POST" ? "x" : undefined });
      expect(response.status, method).toBe(405);
      expect(response.headers.get("allow"), method).toBe("GET");
    }
    expect(rig.lines()).toEqual([]);
    expect(rig.events).toEqual([]);
  });

  test("the server listens only where the config says and reports its address", async () => {
    const rig = await start();
    expect(rig.server.host).toBe("127.0.0.1");
    expect(rig.server.port).toBeGreaterThan(0);
    expect(rig.url).toBe(`http://127.0.0.1:${rig.server.port}`);
    expect(rig.server.port).not.toBe(48127);
  });

  describe("a port that is already taken", () => {
    const second = (rig: Rig, port: number, host = "127.0.0.1") =>
      buildServer({
        server: { host, port, webhookSecret: FAKE_SECRET, signatureMaxAgeMs: 300_000 },
        logger: createLogger({ level: "fatal", dir: rig.logDir, maxSize: "1m", keepFiles: 1, destination: "file" }),
        store: rig.store,
        onEvent: () => undefined,
      });

    test("a second copy of this app on the same port is refused instead of taking the port over", async () => {
      const rig = await start();
      const error = (await second(rig, rig.server.port).catch((caught: unknown) => caught)) as AddressInUseError;
      expect(error).toBeInstanceOf(AddressInUseError);
      expect(error.name).toBe("AddressInUseError");
      expect(error).toMatchObject({ host: "127.0.0.1", port: rig.server.port });
      expect(error.message).toBe(
        `something is already answering on 127.0.0.1:${rig.server.port}: another copy of this app or another service. Stop it, or change server.port.`,
      );
      // The first copy still owns the port and keeps serving.
      expect((await fetch(`${rig.url}/health`)).status).toBe(200);
      expect((await rig.post()).status).toBe(200);
      await rig.settle();
      expect(rig.events).toHaveLength(1);
    });

    test("another service on the port is reported the same way", async () => {
      const rig = await start();
      const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("something else") });
      const otherPort = other.port ?? 0;
      try {
        await expect(second(rig, otherPort)).rejects.toBeInstanceOf(AddressInUseError);
        expect(await (await fetch(`http://127.0.0.1:${otherPort}/`)).text()).toBe("something else");
      } finally {
        await other.stop();
      }
    });

    // Slow on purpose: the first copy has to stay unresponsive for longer than the health probe waits.
    test("a second copy is refused even while the first copy is too busy to answer", async () => {
      const rig = await start();
      let newcomer: WebhookServer | undefined;
      const attempt = second(rig, rig.server.port).then(
        (server) => {
          newcomer = server;
          return undefined;
        },
        (caught: unknown) => caught,
      );
      const until = performance.now() + 1300;
      while (performance.now() < until) {}
      const refusal = await attempt;
      await newcomer?.stop();
      expect(refusal).toBeInstanceOf(AddressInUseError);
      expect((await fetch(`${rig.url}/health`)).status).toBe(200);
    });

    test("a port that answers nothing is free, including one just released by a stopped copy", async () => {
      const rig = await start();
      const port = rig.server.port;
      await rig.stop();
      const again = await second(rig, port);
      try {
        expect(again.port).toBe(port);
        expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
      } finally {
        await again.stop();
      }
    });

    test("a service on another host is not mistaken for one on this host", async () => {
      const rig = await start();
      const other = Bun.serve({ hostname: "127.0.0.1", port: 0, development: false, fetch: () => new Response("loopback") });
      const otherPort = other.port ?? 0;
      try {
        const elsewhere = await second(rig, otherPort, "::1");
        try {
          expect(elsewhere).not.toBeInstanceOf(AddressInUseError);
          expect(await (await fetch(`http://127.0.0.1:${otherPort}/`)).text()).toBe("loopback");
        } finally {
          await elsewhere.stop();
        }
      } finally {
        await other.stop();
      }
    });
  });
});

describe("failures stay inside the server", () => {
  test("every failure gets its own bare 500, one after the other", async () => {
    let failures = 0;
    const rig = await start({
      store: {
        recordDelivery: () => {
          failures++;
          throw new Error(`failure ${failures}`);
        },
      },
    });
    for (let attempt = 1; attempt <= 3; attempt++) {
      const response = await rig.post();
      expect(response.status, String(attempt)).toBe(500);
      expect(response.headers.get("content-type"), String(attempt)).toMatch(/^text\/plain/);
      expect(await response.text(), String(attempt)).toBe("internal error");
    }
    expect(rig.lines().filter((line) => line.msg === "request failed")).toHaveLength(3);
    expect((await fetch(`${rig.url}/health`)).status).toBe(200);
  });

  test("a crashing dependency answers a bare 500 and the error text goes to the log only", async () => {
    // Loading a config registers the secrets; the test does the same step by hand.
    registerSecret(FAKE_KEY);
    const rig = await start({
      store: {
        recordDelivery: () => {
          throw new Error(`database token ${UNREGISTERED} ${FAKE_KEY}`);
        },
      },
      level: "debug",
    });
    const response = await rig.post();
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("internal error");
    expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
    const log = rig.text();
    expect(log).toContain('"msg":"request failed"');
    expect(log).toContain(UNREGISTERED);
    expect(log).not.toContain(FAKE_KEY.slice(2));
    await quiet();
    expect(rig.events).toEqual([]);
  });

  test("a handler that throws cannot fail a delivery that was already acknowledged", async () => {
    let attempts = 0;
    const rig = await start({
      onEvent: () => {
        attempts++;
        throw new Error(`handler token ${UNREGISTERED}`);
      },
    });
    const response = await rig.post();
    expect(response.status).toBe(200);
    await waitFor(() => attempts === 1, "the handler to run");
    expect(attempts).toBe(1);
    expect((await rig.post()).status).toBe(200);
    await quiet();
    expect(attempts).toBe(1);
    const log = rig.text();
    expect(log.match(/"msg":"webhook handler failed"/g)).toHaveLength(1);
    expect(log).toContain(UNREGISTERED);
    expect((await fetch(`${rig.url}/health`)).status).toBe(200);
  });

  test("a handler that rejects with a promise is handled the same way", async () => {
    const rig = await start({ onEvent: () => Promise.reject(new Error(`async token ${UNREGISTERED}`)) });
    expect((await rig.post()).status).toBe(200);
    await waitFor(() => rig.text().includes('"msg":"webhook handler failed"'), "the failure to be logged");
    expect(rig.text()).toContain("async token");
  });

  test("a handler that takes a non-error reason still only produces a log line", async () => {
    const rig = await start({ onEvent: () => Promise.reject(UNREGISTERED) });
    expect((await rig.post()).status).toBe(200);
    await waitFor(() => rig.text().includes('"msg":"webhook handler failed"'), "the failure to be logged");
  });
});

describe("what the receiver writes to its log", () => {
  test("never a request header, never the body, never the signature", async () => {
    const rig = await start({ level: "debug" });
    const body = JSON.stringify({ ...delivery(), payload: { id: DOC_ID, model: { text: MARKER } } });
    const signature = outlineSignature(body, FAKE_SECRET);
    const headers = { ...signed(body), authorization: `Bearer ${UNREGISTERED}`, "x-mark": UNREGISTERED, "user-agent": UNREGISTERED };
    expect((await rig.post(body, headers)).status).toBe(200);
    await rig.settle();
    expect((await rig.post(JSON.stringify({ bad: MARKER }), { ...signed(`{"bad":"${MARKER}"}`), "x-mark": UNREGISTERED })).status).toBe(400);
    expect((await rig.post(body, { "content-type": "text/plain", "outline-signature": signature, "x-mark": UNREGISTERED })).status).toBe(415);
    expect((await rig.post(body, { "content-type": "application/json", "x-mark": UNREGISTERED })).status).toBe(401);
    const log = rig.text();
    expect(log).not.toContain(UNREGISTERED);
    expect(log).not.toContain(MARKER);
    expect(log).not.toContain(signature);
    expect(log).not.toContain(FAKE_SECRET.slice(2));
    expect(log).not.toContain("Agents.md");
    expect(log).not.toContain('"text"');
    expect(log).not.toContain("headers");
    expect(rig.lines().map((line) => line.msg)).toEqual([
      "webhook accepted",
      "webhook rejected: unexpected payload",
      "webhook rejected: body is not declared as JSON",
      "webhook rejected: signature check failed",
    ]);
  });

  test("the accepted line carries the delivery id, the event and its age, nothing more", async () => {
    const rig = await start({ level: "debug" });
    await rig.post();
    await rig.settle();
    const line = rig.lines().at(-1);
    expect(Object.keys(line ?? {}).sort()).toEqual(["ageMs", "event", "eventId", "level", "msg", "pid", "time", "hostname"].sort());
    expect(line).toMatchObject({ event: "documents.update", eventId: DELIVERY_ID });
    expect(line?.ageMs).toBeGreaterThanOrEqual(0);
    expect(line?.ageMs).toBeLessThan(60_000);
  });
});

describe("stopping", () => {
  test("refuses new connections afterwards, can be called twice, and closes cleanly", async () => {
    const rig = await start();
    expect((await fetch(`${rig.url}/health`)).status).toBe(200);
    await rig.stop();
    await expect(fetch(`${rig.url}/health`)).rejects.toThrow();
    await expect(rig.server.stop()).resolves.toBeUndefined();
  });

  test("a request that stalls mid-body does not hold the stop", async () => {
    const rig = await start();
    const socket = net.createConnection({ host: "127.0.0.1", port: rig.server.port });
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write('POST /webhook HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\nhalf a body');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const before = Date.now();
    await rig.stop();
    const took = Date.now() - before;
    socket.destroy();
    expect(took).toBeLessThan(2_500);
  });

  test("waits for work that was handed on just before the stop", async () => {
    let finished = false;
    const rig = await start({
      onEvent: async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 120));
        finished = true;
      },
    });
    expect((await rig.post()).status).toBe(200);
    expect(finished).toBe(false);
    await rig.server.stop();
    expect(finished).toBe(true);
  });

  test("work that was handed on still runs to completion after stop was requested", async () => {
    const rig = await start();
    expect((await rig.post()).status).toBe(200);
    await rig.server.stop();
    expect(rig.events).toHaveLength(1);
  });
});
