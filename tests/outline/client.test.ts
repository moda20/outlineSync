import { afterEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { OutlineClient, type ClientOptions, type ListParams, type OutlineConnection } from "../../src/outline/client";
import {
  type OutlineFailure,
  OutlineAuthError,
  OutlineError,
  OutlineInvalidResponseError,
  OutlineNetworkError,
  OutlineNotFoundError,
  OutlineRateLimitError,
  OutlineRequestError,
  OutlineServerError,
  OutlineTimeoutError,
} from "../../src/outline/errors";
import {
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_MAX_RETRY_WAIT_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_TIMEOUT_MS,
} from "../../src/outline/transport";
import { FAKE_KEY } from "../helpers";

type Outcome = Response | Error | ((init: RequestInit) => Promise<Response>);
type Call = Parameters<typeof fetch>;

const CONNECTION: OutlineConnection = { baseUrl: "https://outline.example.com", apiKey: FAKE_KEY };
// Stands in for text that only Outline's error body would ever contain.
const UPSTREAM_TEXT = "ol_api_upstream-leak-0123456789abcdef";

const DOCUMENT = {
  id: "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e",
  urlId: "hDYep1TPAM",
  title: "Onboarding guide",
  text: "Markdown body",
  collectionId: "11111111-2222-3333-4444-555555555555",
  parentDocumentId: null,
  revision: 12,
  updatedAt: "2026-12-24T09:59:00.000Z",
  deletedAt: null,
  archivedAt: null,
};
const COLLECTION = { id: "22222222-2222-3333-4444-555555555555", urlId: "21KLjWegl3", name: "Personal", deletedAt: null, archivedAt: null };
const SUBSCRIPTION = { id: "33333333-2222-3333-4444-555555555555", name: "outlineSync", url: "https://example.com/webhook", events: ["documents.update"], enabled: true };
const PAGINATION = { limit: 100, offset: 0, total: 0 };

// Bun's fetch carries extra static members, so a stand-in has to offer them as well.
type FetchImplementation = typeof fetch;
const spies: Mock<FetchImplementation>[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

function mockFetch(): Mock<FetchImplementation> {
  const spy = spyOn(globalThis, "fetch");
  spies.push(spy);
  return spy;
}

function fakeSleep(): { sleep: NonNullable<ClientOptions["sleep"]>; waits: number[] } {
  const waits: number[] = [];
  return { waits, sleep: async (ms: number) => void waits.push(ms) };
}

function mockClient(outcomes: Outcome[], options: ClientOptions = {}) {
  const spy = mockFetch();
  const respond = (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const next = outcomes.shift();
    if (next === undefined) return Promise.reject(new Error("fetch was called more often than the test expected"));
    if (next instanceof Error) return Promise.reject(next);
    if (typeof next === "function") return next(init ?? {});
    return Promise.resolve(next);
  };
  spy.mockImplementation(Object.assign(respond, { preconnect: fetch.preconnect }));
  return { spy, api: new OutlineClient(CONNECTION, { sleep: async () => undefined, ...options }) };
}

function callOf(spy: Mock<FetchImplementation>, index = 0): Call {
  const call = spy.mock.calls[index];
  if (call === undefined) throw new Error(`fetch was not called at index ${index}`);
  return call;
}

function headersOf(call: Call): Record<string, string> {
  return Object.fromEntries(new Headers(call[1]?.headers).entries());
}

function bodyOf(call: Call): Record<string, unknown> {
  return JSON.parse(String(call[1]?.body)) as Record<string, unknown>;
}

const failureOf = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught);

const neverSettles = () => new Promise<Response>(() => undefined);
const abortsOnSignal = (init: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
  });
const stallsAfterFirstChunk = () =>
  Promise.resolve(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([123]));
        },
      }),
      { status: 200 },
    ),
  );
const endlessChunks = (chunkBytes: number, onPull: () => void) =>
  new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        onPull();
        controller.enqueue(new Uint8Array(chunkBytes));
      },
    }),
    { status: 200 },
  );

describe("OutlineClient: what goes over the wire", () => {
  const SUBSCRIPTION_INPUT = { name: "n", url: "https://e.example/h", events: ["documents.update"] };
  const REQUESTS: Array<[string, string, Record<string, unknown>, (api: OutlineClient) => Promise<unknown>]> = [
    ["documentsInfo", "documents.info", { id: "doc-id" }, (api) => api.documentsInfo("doc-id")],
    ["documentsList", "documents.list", { collectionId: "col-id", limit: 50, offset: 100 }, (api) => api.documentsList({ collectionId: "col-id", limit: 50, offset: 100 })],
    ["collectionsInfo", "collections.info", { id: "col-id" }, (api) => api.collectionsInfo("col-id")],
    ["collectionsList", "collections.list", { limit: 100, offset: 0 }, (api) => api.collectionsList()],
    ["collectionsDocumentsTree", "collections.documents", { id: "col-id" }, (api) => api.collectionsDocumentsTree("col-id")],
    ["webhookSubscriptionsList", "webhookSubscriptions.list", { limit: 100, offset: 0 }, (api) => api.webhookSubscriptionsList()],
    [
      "webhookSubscriptionsCreate",
      "webhookSubscriptions.create",
      { ...SUBSCRIPTION_INPUT, secret: "ol_whs_x" },
      (api) => api.webhookSubscriptionsCreate({ ...SUBSCRIPTION_INPUT, secret: "ol_whs_x" }),
    ],
    [
      "webhookSubscriptionsUpdate",
      "webhookSubscriptions.update",
      { id: "sub-id", ...SUBSCRIPTION_INPUT, secret: "ol_whs_y" },
      (api) => api.webhookSubscriptionsUpdate({ id: "sub-id", ...SUBSCRIPTION_INPUT, secret: "ol_whs_y" }),
    ],
    ["webhookSubscriptionsDelete", "webhookSubscriptions.delete", { id: "sub-id" }, (api) => api.webhookSubscriptionsDelete("sub-id")],
  ];

  const replies: Record<string, unknown> = {
    "documents.info": { data: DOCUMENT },
    "documents.list": { data: [DOCUMENT], pagination: PAGINATION },
    "collections.info": { data: COLLECTION },
    "collections.list": { data: [COLLECTION], pagination: PAGINATION },
    "collections.documents": { data: [] },
    "webhookSubscriptions.list": { data: [SUBSCRIPTION], pagination: PAGINATION },
    "webhookSubscriptions.create": { data: SUBSCRIPTION },
    "webhookSubscriptions.update": { data: SUBSCRIPTION },
    "webhookSubscriptions.delete": { success: true },
  };

  for (const [name, endpoint, body, invoke] of REQUESTS) {
    test(`${name} POSTs JSON to /api/${endpoint} with a Bearer token`, async () => {
      const { spy, api } = mockClient([Response.json(replies[endpoint])]);
      await invoke(api);
      const [url, init] = callOf(spy);
      expect(url).toBe(`https://outline.example.com/api/${endpoint}`);
      expect(init?.method).toBe("POST");
      expect(bodyOf(callOf(spy))).toEqual(body);
      expect(headersOf(callOf(spy))).toEqual({
        accept: "application/json",
        authorization: `Bearer ${FAKE_KEY}`,
        "content-type": "application/json",
      });
      expect(init?.redirect).toBe("manual");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
    });
  }

  test("no API version is ever requested, so Outline keeps returning markdown text", async () => {
    const { spy, api } = mockClient([Response.json({ data: DOCUMENT })]);
    await api.documentsInfo("doc-id");
    expect(Object.keys(headersOf(callOf(spy))).map((name) => name.toLowerCase())).not.toContain("x-api-version");
    expect(bodyOf(callOf(spy))).toEqual({ id: "doc-id" });
  });

  test("trailing slashes on the base URL never double up", async () => {
    const spy = mockFetch().mockResolvedValue(Response.json({ data: DOCUMENT }));
    await new OutlineClient({ ...CONNECTION, baseUrl: "https://outline.example.com///" }).documentsInfo("doc-id");
    expect(callOf(spy)[0]).toBe("https://outline.example.com/api/documents.info");
  });

  test("list calls ask for 100 items from the start and leave out an absent collectionId", async () => {
    const { spy, api } = mockClient([Response.json({ data: [], pagination: PAGINATION }), Response.json({ data: [], pagination: PAGINATION })]);
    await api.documentsList();
    await api.collectionsList();
    expect(bodyOf(callOf(spy, 0))).toEqual({ limit: 100, offset: 0 });
    expect(bodyOf(callOf(spy, 1))).toEqual({ limit: 100, offset: 0 });
  });

  test("a listing can ask for an order, and leaves both order fields out when it does not", async () => {
    const { spy, api } = mockClient([Response.json({ data: [], pagination: PAGINATION }), Response.json({ data: [], pagination: PAGINATION })]);
    await api.documentsList({ collectionId: "col-id", sort: "createdAt", direction: "ASC" });
    await api.collectionsList();
    expect(bodyOf(callOf(spy, 0))).toEqual({ limit: 100, offset: 0, collectionId: "col-id", sort: "createdAt", direction: "ASC" });
    expect(bodyOf(callOf(spy, 1))).toEqual({ limit: 100, offset: 0 });
  });

  test("an update without a secret leaves the field out, so the stored secret is kept", async () => {
    const { spy, api } = mockClient([Response.json({ data: SUBSCRIPTION })]);
    await api.webhookSubscriptionsUpdate({ id: "sub-id", ...SUBSCRIPTION_INPUT });
    expect(bodyOf(callOf(spy))).toEqual({ id: "sub-id", ...SUBSCRIPTION_INPUT });
  });
});

describe("OutlineClient: bad arguments never reach the network", () => {
  const api = () => new OutlineClient(CONNECTION);
  const bad: Array<[string, () => Promise<unknown>, string]> = [
    ["limit 0", () => api().documentsList({ limit: 0 }), "limit must be a whole number from 1 to 100"],
    ["limit 101", () => api().documentsList({ limit: 101 }), "limit must be a whole number from 1 to 100"],
    ["a fractional limit", () => api().collectionsList({ limit: 1.5 }), "limit must be a whole number from 1 to 100"],
    ["a negative offset", () => api().documentsList({ offset: -1 }), "offset must be a whole number of 0 or more"],
    ["an offset written as text", () => api().collectionsList({ offset: "10" as unknown as number }), "offset must be a whole number of 0 or more"],
    ["a blank id", () => api().documentsInfo("  "), "id is required"],
    ["a blank collection id", () => api().documentsList({ collectionId: "" }), "id is required"],
    ["a blank webhook id", () => api().webhookSubscriptionsDelete(""), "id is required"],
  ];
  for (const [label, run, message] of bad) {
    test(`rejects ${label} before calling fetch`, async () => {
      const spy = mockFetch();
      const error = (await failureOf(run())) as Error;
      expect(error.message).toBe(message);
      expect(spy).not.toHaveBeenCalled();
    });
  }

  test("rejects impossible options instead of retrying forever", () => {
    const impossible: ClientOptions[] = [
      { timeoutMs: 0 },
      { timeoutMs: -5 },
      { timeoutMs: Number.NaN },
      { maxRetries: -1 },
      { maxRetries: 1.5 },
      { retryBaseDelayMs: -1 },
      { maxRetryWaitMs: -1 },
      { maxResponseBytes: 0 },
    ];
    for (const options of impossible) expect(() => new OutlineClient(CONNECTION, options)).toThrow(RangeError);
    expect(() => new OutlineClient(CONNECTION, { maxRetries: 0, timeoutMs: 1, retryBaseDelayMs: 0, maxRetryWaitMs: 0, maxResponseBytes: 1 })).not.toThrow();
  });

  test("refuses an empty API key and a base URL that is not http(s)", () => {
    expect(() => new OutlineClient({ ...CONNECTION, apiKey: "" })).toThrow(TypeError);
    for (const baseUrl of ["ftp://outline.example.com", "outline.example.com", ""]) {
      expect(() => new OutlineClient({ ...CONNECTION, baseUrl })).toThrow(TypeError);
    }
  });
});

describe("OutlineClient: successful responses", () => {
  test("returns a document with only the fields the app uses", async () => {
    const noise = { url: "/doc/x", path: "/doc/x", data: { type: "doc" }, createdBy: { id: "u", name: "Someone" }, fullWidth: false };
    const { api } = mockClient([Response.json({ data: { ...DOCUMENT, ...noise }, policies: [] })]);
    expect(await api.documentsInfo("doc-id")).toEqual(DOCUMENT);
  });

  test("returns a page with its pagination", async () => {
    const { api } = mockClient([
      Response.json({ data: [DOCUMENT, { ...DOCUMENT, id: "other", title: "Second" }], policies: [], pagination: { ...PAGINATION, nextPath: "/api/documents.list?limit=100&offset=100", total: 150 } }),
    ]);
    const params: ListParams = { collectionId: "col-id" };
    const page = await api.documentsList(params);
    expect(page.data.map((document) => document.id)).toEqual([DOCUMENT.id, "other"]);
    expect(page.pagination).toEqual({ limit: 100, offset: 0, total: 150 });
  });

  test("collections.documents returns the nested tree without the decorative fields", async () => {
    const tree = [{ id: "root", title: "Root", url: "/doc/root", icon: "book", children: [{ id: "child", title: "Child", url: "/doc/child", color: "#07f", children: [] }] }];
    const { api } = mockClient([Response.json({ data: tree })]);
    expect(await api.collectionsDocumentsTree("col-id")).toEqual([
      { id: "root", title: "Root", url: "/doc/root", children: [{ id: "child", title: "Child", url: "/doc/child", children: [] }] },
    ]);
  });

  test("a collection keeps the fields the app uses", async () => {
    const { api } = mockClient([Response.json({ data: { ...COLLECTION, url: "/s/21KLjWegl3", sort: "manual", index: "a" }, policies: [] })]);
    expect(await api.collectionsInfo("col-id")).toEqual(COLLECTION);
  });

  test("a webhook subscription carries its secret only when the API sent one", async () => {
    const withSecret = mockClient([Response.json({ data: [{ ...SUBSCRIPTION, secret: "ol_whs_x", createdAt: "2026-01-01T00:00:00.000Z" }], pagination: PAGINATION })]);
    const first = await withSecret.api.webhookSubscriptionsList();
    expect(first.data[0]).toEqual({ ...SUBSCRIPTION, secret: "ol_whs_x" });
    withSecret.spy.mockRestore();

    const without = mockClient([Response.json({ data: [{ ...SUBSCRIPTION, createdById: "u" }], pagination: PAGINATION })]);
    const subscription = (await without.api.webhookSubscriptionsList()).data[0];
    expect(subscription).toEqual(SUBSCRIPTION);
    expect(JSON.stringify(subscription)).not.toContain("secret");
    without.spy.mockRestore();
  });

  test("webhookSubscriptionsDelete resolves on { success: true }", async () => {
    const { api } = mockClient([Response.json({ success: true })]);
    expect(await api.webhookSubscriptionsDelete("sub-id")).toBeUndefined();
  });
});

describe("OutlineClient: HTTP errors become typed errors", () => {
  type FailureClass = new (failure: OutlineFailure) => OutlineError;
  const cases: Array<[string, number, string, FailureClass]> = [
    ["an expired key", 401, "auth", OutlineAuthError],
    ["a key without the needed scope", 403, "auth", OutlineAuthError],
    ["an unknown id", 404, "not-found", OutlineNotFoundError],
    ["a rejected request", 400, "request", OutlineRequestError],
    ["a method the key may not call", 405, "request", OutlineRequestError],
    ["a conflicting request", 409, "request", OutlineRequestError],
  ];
  for (const [label, status, kind, Class] of cases) {
    test(`${label} (HTTP ${status}) is ${Class.name} and is never retried`, async () => {
      const { spy, api } = mockClient([Response.json({ ok: false, error: UPSTREAM_TEXT }, { status })], { maxRetries: 3 });
      const error = (await failureOf(api.documentsList())) as OutlineError;
      expect(error).toBeInstanceOf(Class);
      expect(error).toBeInstanceOf(OutlineError);
      expect(error).toMatchObject({ name: Class.name, kind, method: "documents.list", attempt: 1, status });
      expect(error.retryable).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);
    });
  }

  test("an auth error has the name of its class and a plain description", async () => {
    const { api } = mockClient([Response.json({ ok: false, error: UPSTREAM_TEXT }, { status: 403 })]);
    const error = (await failureOf(api.documentsInfo("doc-id"))) as OutlineAuthError;
    expect(error.name).toBe("OutlineAuthError");
    expect(error.message).toBe("Outline refused documents.info (HTTP 403); check the API key, its scopes and the user's role");
    expect(error.retryable).toBe(false);
  });
});

describe("OutlineClient: retries", () => {
  test("a server error is retried with capped exponential backoff and then reported", async () => {
    const { sleep, waits } = fakeSleep();
    const { spy, api } = mockClient([new Response("x", { status: 503 }), new Response("x", { status: 502 }), new Response("x", { status: 500 }), new Response("x", { status: 500 })], { sleep });
    const error = (await failureOf(api.documentsList())) as OutlineServerError;
    expect(error).toBeInstanceOf(OutlineServerError);
    expect(error).toMatchObject({ method: "documents.list", attempt: 4, status: 500 });
    expect(error.retryable).toBe(true);
    expect(spy).toHaveBeenCalledTimes(4);
    expect(waits).toEqual([500, 1000, 2000]);
  });

  test("backoff never exceeds maxRetryWaitMs", async () => {
    const { sleep, waits } = fakeSleep();
    const unavailable = () => new Response("x", { status: 503 });
    const { api } = mockClient([unavailable(), unavailable(), Response.json({ data: DOCUMENT })], {
      sleep,
      maxRetries: 2,
      retryBaseDelayMs: 900,
      maxRetryWaitMs: 1000,
    });
    expect(await api.documentsInfo("doc-id")).toEqual(DOCUMENT);
    expect(waits).toEqual([900, 1000]);
  });

  test("a server error followed by success recovers on the retry", async () => {
    const { spy, api } = mockClient([new Response("x", { status: 503 }), Response.json({ data: DOCUMENT })], { maxRetries: 2 });
    expect(await api.documentsInfo("doc-id")).toEqual(DOCUMENT);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test("maxRetries 0 makes a server error final at once", async () => {
    const { spy, api } = mockClient([new Response("x", { status: 503 })], { maxRetries: 0 });
    expect(await failureOf(api.documentsInfo("doc-id"))).toBeInstanceOf(OutlineServerError);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("a rate limit without Retry-After is retried with plain backoff, then reported", async () => {
    const { sleep, waits } = fakeSleep();
    const { spy, api } = mockClient([new Response("x", { status: 429 }), new Response("x", { status: 429 }), new Response("x", { status: 429 }), new Response("x", { status: 429 })], { sleep });
    const error = (await failureOf(api.documentsList())) as OutlineRateLimitError;
    expect(error).toBeInstanceOf(OutlineRateLimitError);
    expect(error).toMatchObject({ method: "documents.list", attempt: 4, retryAfterMs: undefined, rateLimit: undefined });
    expect(waits).toEqual([500, 1000, 2000]);
    expect(spy).toHaveBeenCalledTimes(4);
  });

  test("a rate limit with Retry-After waits at least that long before each retry", async () => {
    const { sleep, waits } = fakeSleep();
    const limited = () => new Response("x", { status: 429, headers: { "Retry-After": "3" } });
    const { spy, api } = mockClient([limited(), limited(), limited(), Response.json({ data: DOCUMENT })], { sleep });
    expect(await api.documentsInfo("doc-id")).toEqual(DOCUMENT);
    expect(waits).toEqual([3000, 3000, 3000]);
    expect(spy).toHaveBeenCalledTimes(4);
  });

  test("Retry-After never shortens the backoff below its own floor", async () => {
    const { sleep, waits } = fakeSleep();
    const limited = () => new Response("x", { status: 429, headers: { "Retry-After": "0" } });
    const { api } = mockClient([limited(), limited(), limited(), Response.json({ data: DOCUMENT })], { sleep });
    await api.documentsInfo("doc-id");
    expect(waits).toEqual([500, 1000, 2000]);
  });

  test("a Retry-After longer than the cap is not waited for: the call fails at once with the number", async () => {
    const { sleep, waits } = fakeSleep();
    const { spy, api } = mockClient([new Response("x", { status: 429, headers: { "Retry-After": "120" } })], { sleep, maxRetryWaitMs: 30_000, maxRetries: 3 });
    const error = (await failureOf(api.documentsInfo("doc-id"))) as OutlineRateLimitError;
    expect(error).toBeInstanceOf(OutlineRateLimitError);
    expect(error).toMatchObject({ attempt: 1, retryAfterMs: 120_000 });
    expect(error.retryable).toBe(true);
    expect(waits).toEqual([]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  test("a Retry-After exactly at the cap is honoured", async () => {
    const { sleep, waits } = fakeSleep();
    const { api } = mockClient([new Response("x", { status: 429, headers: { "Retry-After": "2" } }), Response.json({ data: DOCUMENT })], { sleep, maxRetryWaitMs: 2000 });
    await api.documentsInfo("doc-id");
    expect(waits).toEqual([2000]);
  });

  test("the RateLimit-* headers are read as numbers for diagnostics", async () => {
    const { api } = mockClient(
      [new Response("x", { status: 429, headers: { "Retry-After": "7", "RateLimit-Limit": "100", "RateLimit-Remaining": "0", "RateLimit-Reset": "7" } })],
      { maxRetries: 0 },
    );
    const error = (await failureOf(api.documentsList())) as OutlineRateLimitError;
    expect(error.retryAfterMs).toBe(7000);
    expect(error.rateLimit).toEqual({ limit: 100, remaining: 0, resetSeconds: 7 });
    expect(error.message).toBe("Outline rate-limited documents.list (HTTP 429) on attempt 1, Retry-After 7 s");
  });

  test("unparseable Retry-After and RateLimit values are ignored, not guessed", async () => {
    for (const retryAfter of ["soon", "-5", "1e3", "1.5", "", "NaN"]) {
      const { api } = mockClient([new Response("x", { status: 429, headers: { "Retry-After": retryAfter, "RateLimit-Limit": "many", "RateLimit-Remaining": "-1" } })], { maxRetries: 0 });
      const error = (await failureOf(api.documentsInfo("doc-id"))) as OutlineRateLimitError;
      expect(error.retryAfterMs, JSON.stringify(retryAfter)).toBeUndefined();
      expect(error.rateLimit, JSON.stringify(retryAfter)).toBeUndefined();
    }
    const { api } = mockClient([new Response("x", { status: 429, headers: { "Retry-After": " 4 ", "RateLimit-Reset": "4" } })], { maxRetries: 0 });
    await expect((await failureOf(api.documentsInfo("doc-id"))) as OutlineRateLimitError).toMatchObject({ retryAfterMs: 4000, rateLimit: { resetSeconds: 4 } });
  });

  test("a network error is retried, then reported with its cause", async () => {
    const dropped = new TypeError("Unable to connect. Is the computer able to access the url?");
    const { sleep, waits } = fakeSleep();
    const { spy, api } = mockClient([dropped, dropped, dropped, dropped], { sleep });
    const error = (await failureOf(api.collectionsList())) as OutlineNetworkError;
    expect(error).toBeInstanceOf(OutlineNetworkError);
    expect(error).toMatchObject({ kind: "network", method: "collections.list", attempt: 4, status: undefined });
    expect(error.cause).toBe(dropped);
    expect(error.message).toBe("cannot reach Outline for collections.list (attempt 4)");
    expect(waits).toEqual([500, 1000, 2000]);
    expect(spy).toHaveBeenCalledTimes(4);
  });

  test("a network error followed by success recovers on the retry", async () => {
    const { spy, api } = mockClient([new TypeError("socket hang up"), Response.json({ data: COLLECTION })], { maxRetries: 2 });
    expect(await api.collectionsInfo("col-id")).toEqual(COLLECTION);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test("the wait really happens between attempts", async () => {
    const { spy, api } = mockClient([new TypeError("socket hang up"), Response.json({ data: DOCUMENT })], { sleep: undefined, maxRetries: 1, retryBaseDelayMs: 60 });
    const started = performance.now();
    await api.documentsInfo("doc-id");
    expect(performance.now() - started).toBeGreaterThanOrEqual(60);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  test("each retry gets a fresh AbortSignal", async () => {
    const { spy, api } = mockClient([new Response("x", { status: 503 }), Response.json({ data: DOCUMENT })], { maxRetries: 1 });
    await api.documentsInfo("doc-id");
    const first = callOf(spy, 0)[1]?.signal;
    const second = callOf(spy, 1)[1]?.signal;
    expect(first).toBeInstanceOf(AbortSignal);
    expect(second).toBeInstanceOf(AbortSignal);
    expect(first).not.toBe(second);
    expect(first?.aborted).toBe(false);
    expect(second?.aborted).toBe(false);
  });
});

describe("OutlineClient: timeouts", () => {
  test("a server that never answers is aborted at timeoutMs and reported as a timeout", async () => {
    const { spy, api } = mockClient([abortsOnSignal], { timeoutMs: 20, maxRetries: 0 });
    const started = performance.now();
    const error = (await failureOf(api.documentsInfo("doc-id"))) as OutlineTimeoutError;
    expect(error).toBeInstanceOf(OutlineTimeoutError);
    expect(error).toMatchObject({ kind: "timeout", method: "documents.info", attempt: 1, timeoutMs: 20 });
    expect(error.message).toBe("Outline did not answer documents.info within 20 ms (attempt 1)");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(callOf(spy)[1]?.signal?.aborted).toBe(true);
  });

  test("the deadline holds even if the transport ignored the abort signal", async () => {
    const { spy, api } = mockClient([neverSettles], { timeoutMs: 20, maxRetries: 0 });
    expect(await failureOf(api.documentsInfo("doc-id"))).toBeInstanceOf(OutlineTimeoutError);
    expect(callOf(spy)[1]?.signal?.aborted).toBe(true);
  });

  test("the deadline covers reading the body, not only the headers", async () => {
    const { api } = mockClient([stallsAfterFirstChunk], { timeoutMs: 20, maxRetries: 0 });
    const error = (await failureOf(api.documentsInfo("doc-id"))) as OutlineTimeoutError;
    expect(error).toBeInstanceOf(OutlineTimeoutError);
    expect(error.message).toBe("Outline did not answer documents.info within 20 ms (attempt 1)");
  });

  test("a timeout is retried like any other transient failure", async () => {
    const { sleep, waits } = fakeSleep();
    const { spy, api } = mockClient([neverSettles, neverSettles, neverSettles], { timeoutMs: 10, maxRetries: 2, sleep });
    const error = (await failureOf(api.documentsInfo("doc-id"))) as OutlineTimeoutError;
    expect(error).toMatchObject({ attempt: 3 });
    expect(waits).toEqual([500, 1000]);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  test("a fast answer after a slow one is not affected by the earlier timer", async () => {
    const { api } = mockClient([neverSettles, Response.json({ data: DOCUMENT })], { timeoutMs: 20, maxRetries: 1 });
    expect(await api.documentsInfo("doc-id")).toEqual(DOCUMENT);
  });
});

describe("OutlineClient: unexpected replies", () => {
  const invalid = async (outcome: Outcome, options: ClientOptions = {}) => {
    const { spy, api } = mockClient([outcome], { maxRetries: 3, ...options });
    const error = (await failureOf(api.documentsInfo("doc-id"))) as OutlineInvalidResponseError;
    return { error, calls: spy.mock.calls.length };
  };

  test("a body that is not JSON", async () => {
    const { error, calls } = await invalid(new Response("<html>gateway</html>", { status: 200 }));
    expect(error).toBeInstanceOf(OutlineInvalidResponseError);
    expect(error.detail).toBe("body is not valid JSON");
    expect(error.retryable).toBe(false);
    expect(calls).toBe(1);
  });

  test("an empty body", async () => {
    const { error } = await invalid(new Response("", { status: 200 }));
    expect(error.detail).toBe("body is not valid JSON");
  });

  test("JSON without a data field", async () => {
    for (const body of [{}, { ok: true }]) {
      const { error } = await invalid(Response.json(body));
      expect(error, JSON.stringify(body)).toBeInstanceOf(OutlineInvalidResponseError);
      expect(error.detail, JSON.stringify(body)).toBe("data: invalid_type");
    }
  });

  test("a body that is JSON but not an object", async () => {
    for (const body of [[], "text", null, 42, true]) {
      const { error } = await invalid(Response.json(body));
      expect(error, JSON.stringify(body)).toBeInstanceOf(OutlineInvalidResponseError);
      expect(error.detail, JSON.stringify(body)).toBe("body: invalid_type");
    }
  });

  test("a data field of the wrong shape names the first field that failed", async () => {
    const revision = await invalid(Response.json({ data: { ...DOCUMENT, revision: "twelve" } }));
    expect(revision.error.detail).toBe("data.revision: invalid_type");

    const negative = await invalid(Response.json({ data: { ...DOCUMENT, revision: -1 } }));
    expect(negative.error.detail).toBe("data.revision: too_small");

    const { api } = mockClient([
      Response.json({ data: [{ ...DOCUMENT, title: 5 }], pagination: PAGINATION }),
      Response.json({ data: [COLLECTION] }),
    ]);
    const listed = (await failureOf(api.documentsList())) as OutlineInvalidResponseError;
    expect(listed.detail).toBe("data.0.title: invalid_type");
    const unpaged = (await failureOf(api.collectionsList())) as OutlineInvalidResponseError;
    expect(unpaged.detail).toBe("pagination: invalid_type");

    const missing = await invalid(Response.json({ data: { id: "x" } }));
    expect(missing.error.detail).toBe("data.urlId: invalid_type");
  });

  test("a deleted or archived document keeps its dates", async () => {
    const { api } = mockClient([Response.json({ data: { ...DOCUMENT, deletedAt: "2026-12-24T09:58:00.000Z", archivedAt: "2026-12-01T09:00:00.000Z" } })]);
    expect(await api.documentsInfo("doc-id")).toMatchObject({ deletedAt: "2026-12-24T09:58:00.000Z", archivedAt: "2026-12-01T09:00:00.000Z" });
  });

  test("a redirect is not followed", async () => {
    for (const status of [301, 302, 307, 308]) {
      const { error } = await invalid(new Response(null, { status, headers: { location: "https://elsewhere.example/api" } }));
      expect(error, String(status)).toBeInstanceOf(OutlineInvalidResponseError);
      expect(error.detail, String(status)).toBe(`HTTP status ${status}`);
      expect(error.status, String(status)).toBe(status);
    }
  });

  test("a delete that does not say success", async () => {
    const { api } = mockClient([Response.json({ success: false })]);
    const error = (await failureOf(api.webhookSubscriptionsDelete("sub-id"))) as OutlineInvalidResponseError;
    expect(error).toBeInstanceOf(OutlineInvalidResponseError);
    expect(error.detail).toBe("success: invalid_value");
  });

  test("a declared size above the cap is refused before the body is read", async () => {
    // A stream is locked the moment a reader is attached, so this shows whether reading began.
    const declared = new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(32));
        },
      }),
      { status: 200, headers: { "content-length": "9999999" } },
    );
    const { error } = await invalid(declared, { maxResponseBytes: 1024 });
    expect(error).toBeInstanceOf(OutlineInvalidResponseError);
    expect(error.detail).toBe("body larger than 1024 bytes");
    expect(declared.body?.locked).toBe(false);
  });

  test("a body that grows past the cap while streaming is cut off", async () => {
    let pulls = 0;
    const { error, calls } = await invalid(endlessChunks(32, () => void pulls++), { maxResponseBytes: 64 });
    expect(error).toBeInstanceOf(OutlineInvalidResponseError);
    expect(error.detail).toBe("body larger than 64 bytes");
    expect(calls).toBe(1);
    // The stream is endless; the client stopped pulling as soon as the cap was crossed.
    expect(pulls).toBeLessThanOrEqual(4);
  });

  test("a body exactly at the cap is accepted", async () => {
    const payload = JSON.stringify({ data: DOCUMENT });
    const { api } = mockClient([new Response(payload, { status: 200 })], { maxResponseBytes: Buffer.byteLength(payload) });
    expect(await api.documentsInfo("doc-id")).toEqual(DOCUMENT);
  });
});

describe("OutlineClient: nothing from Outline's side leaks into an error", () => {
  const dump = (error: unknown) => {
    const typed = error as OutlineError;
    return JSON.stringify({ ...typed, message: typed.message, stack: typed.stack, cause: String(typed.cause) });
  };

  test("the text of an error body is never kept", async () => {
    const { api } = mockClient([Response.json({ ok: false, error: UPSTREAM_TEXT }, { status: 400 })]);
    const error = await failureOf(api.documentsInfo("doc-id"));
    expect(dump(error)).not.toContain("upstream-leak");
    expect(String((error as OutlineError).message)).not.toContain("ol_api_");
  });

  test("the text of a malformed or mis-shaped body is never kept", async () => {
    for (const body of [`{"data": {"text": "${UPSTREAM_TEXT}"`, `<html>${UPSTREAM_TEXT}</html>`, JSON.stringify({ data: { ...DOCUMENT, text: UPSTREAM_TEXT, revision: "x" } })]) {
      const { api } = mockClient([new Response(body, { status: 200 })]);
      const error = await failureOf(api.documentsInfo("doc-id"));
      expect(error).toBeInstanceOf(OutlineInvalidResponseError);
      expect(dump(error)).not.toContain("upstream-leak");
    }
  });

  test("the API key appears in no error, whatever went wrong", async () => {
    const outcomes: Outcome[] = [
      new TypeError("Unable to connect. Is the computer able to access the url?"),
      Response.json({ ok: false, error: "nope" }, { status: 401 }),
      new Response("not json", { status: 200 }),
      neverSettles,
    ];
    for (const outcome of outcomes) {
      const { api } = mockClient([outcome], { maxRetries: 0, timeoutMs: 10 });
      const error = await failureOf(api.documentsInfo("doc-id"));
      expect(dump(error)).not.toContain(FAKE_KEY.slice(2));
      expect(dump(error)).not.toContain("Bearer");
    }
  });

  test("the thrown error is still an OutlineError after the logger's scrub rebuilt it", async () => {
    const { scrub } = await import("../../src/logging/scrub");
    const { api } = mockClient([Response.json({ ok: false, error: UPSTREAM_TEXT }, { status: 404 })]);
    const error = (await failureOf(api.documentsInfo("doc-id"))) as OutlineNotFoundError;
    const logged = scrub(error);
    expect(logged).toBeInstanceOf(OutlineNotFoundError);
    expect(logged).toMatchObject({ kind: "not-found", status: 404 });
  });
});

describe("OutlineClient: against a real server on this machine", () => {
  async function withServer(handler: (request: Request) => Response | Promise<Response>, run: (port: number) => Promise<void>) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, development: false, fetch: handler });
    const port = server.port;
    if (port === undefined) {
      await server.stop();
      throw new Error("the server did not report its port");
    }
    try {
      await run(port);
    } finally {
      await server.stop();
    }
  }

  test("the server receives exactly the request the client builds", async () => {
    let seen: { url: string; method: string; headers: Record<string, string>; body: string } | undefined;
    await withServer(
      async (request) => {
        seen = { url: request.url, method: request.method, headers: Object.fromEntries(request.headers.entries()), body: await request.text() };
        return Response.json({ data: DOCUMENT });
      },
      async (port) => {
        const api = new OutlineClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: FAKE_KEY });
        expect(await api.documentsInfo("doc-id")).toEqual(DOCUMENT);
      },
    );
    expect(seen).toMatchObject({ method: "POST", body: '{"id":"doc-id"}' });
    expect(seen?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/documents\.info$/);
    expect(seen?.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(seen?.headers["content-type"]).toBe("application/json");
    expect(Object.keys(seen?.headers ?? {}).map((name) => name.toLowerCase())).not.toContain("x-api-version");
  });

  test("a redirect is reported, and the redirect target is never called with the key", async () => {
    let elsewhereHits = 0;
    await withServer(
      (request) => {
        if (new URL(request.url).pathname === "/elsewhere") {
          elsewhereHits++;
          return Response.json({ data: DOCUMENT });
        }
        return new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${new URL(request.url).port}/elsewhere` } });
      },
      async (port) => {
        const api = new OutlineClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: FAKE_KEY }, { maxRetries: 0 });
        await expect(api.documentsInfo("doc-id")).rejects.toBeInstanceOf(OutlineInvalidResponseError);
      },
    );
    expect(elsewhereHits).toBe(0);
  });

  test("a real rate limit with Retry-After is honoured end to end", async () => {
    let calls = 0;
    const started = performance.now();
    await withServer(
      () => {
        calls++;
        return calls === 1 ? new Response("slow down", { status: 429, headers: { "Retry-After": "1", "RateLimit-Remaining": "0" } }) : Response.json({ data: DOCUMENT });
      },
      async (port) => {
        const api = new OutlineClient({ baseUrl: `http://127.0.0.1:${port}`, apiKey: FAKE_KEY }, { maxRetries: 1 });
        expect(await api.documentsInfo("doc-id")).toEqual(DOCUMENT);
      },
    );
    expect(calls).toBe(2);
    expect(performance.now() - started).toBeGreaterThanOrEqual(1000);
  });
});

describe("Transport defaults", () => {
  test("15 s timeout, 3 retries, 500 ms base backoff, 30 s wait cap, 32 MiB response cap", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(15_000);
    expect(DEFAULT_MAX_RETRIES).toBe(3);
    expect(DEFAULT_RETRY_BASE_DELAY_MS).toBe(500);
    expect(DEFAULT_MAX_RETRY_WAIT_MS).toBe(30_000);
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(32 * 1024 * 1024);
  });
});

describe("onResponse", () => {
  test("sees each answer, headers only, with the moment it was asked for", async () => {
    const seen: Array<{ status: number; date: string | null; sentAt: number }> = [];
    const { api } = mockClient([Response.json({ data: [], pagination: PAGINATION }, { headers: { date: "Thu, 24 Dec 2026 10:00:00 GMT" } })], {
      onResponse: (response, sentAt) => void seen.push({ status: response.status, date: response.headers.get("date"), sentAt }),
    });
    const before = Date.now();
    await api.collectionsList();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ status: 200, date: "Thu, 24 Dec 2026 10:00:00 GMT" });
    expect(seen[0]!.sentAt).toBeGreaterThanOrEqual(before);
    expect(seen[0]!.sentAt).toBeLessThanOrEqual(Date.now());
  });
});
