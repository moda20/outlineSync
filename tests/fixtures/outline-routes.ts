import { spyOn, type Mock } from "bun:test";
import { API_ORIGIN } from "./outline-api";

// Captured before any test replaces globalThis.fetch, so that other origins keep the real network stack.
const realFetch = globalThis.fetch;

export interface Recorded {
  readonly method: string;
  readonly body: Record<string, unknown>;
  readonly headers: Record<string, string>;
}

export interface Subscription {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly enabled: boolean;
  readonly secret?: string | undefined;
}

export const SUBSCRIPTION_ID = "33333333-2222-3333-4444-555555555555";

export function subscription(overrides: Partial<Subscription> = {}): Subscription {
  return { id: SUBSCRIPTION_ID, name: "outlineSync", url: "http://192.168.100.29:48127/webhook", events: ["documents.update"], enabled: true, ...overrides };
}

type FetchImplementation = typeof fetch;

// Stands in for Outline's webhook and collection routes; every call is recorded. A route without
// an answer is a 404.
export function outlineRoutes(handler: (method: string, body: Record<string, unknown>) => Response | undefined): { calls: Recorded[]; restore: () => void } {
  const calls: Recorded[] = [];
  const spy = spyOn(globalThis, "fetch");
  const respond = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== API_ORIGIN) return realFetch(input, init);
    const method = url.pathname.replace(/^\/api\//u, "");
    const body = parseBody(init?.body);
    calls.push({ method, body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return handler(method, body) ?? Response.json({ ok: false, error: "scripted failure" }, { status: 404 });
  };
  spy.mockImplementation(Object.assign(respond, { preconnect: realFetch.preconnect }) as FetchImplementation);
  return {
    calls,
    restore: () => void (spy as Mock<FetchImplementation>).mockRestore(),
  };
}

export const page = (data: unknown, extraHeaders: Record<string, string> = {}) => Response.json({ data, pagination: { limit: 100, offset: 0, total: (data as unknown[]).length } }, { headers: extraHeaders });

function parseBody(body: unknown): Record<string, unknown> {
  if (typeof body !== "string") return {};
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return {};
  }
}
