// An in-memory stand-in for the five Outline API methods the app reads. It uses nothing from the
// test runner, so it also serves as a fetch replacement inside a child process.
export const API_ORIGIN = "https://outline.example.com";

export interface ApiDocument {
  id: string;
  urlId: string;
  title: string;
  text: string;
  collectionId: string | null;
  parentDocumentId: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
  archivedAt: string | null;
  // null marks a draft, which Outline's listing leaves out; absent means published.
  publishedAt?: string | null;
}

export interface ApiCollection {
  id: string;
  urlId: string;
  name: string;
  deletedAt: string | null;
  archivedAt: string | null;
}

export interface OutlineState {
  readonly collections: readonly ApiCollection[];
  readonly documents: readonly ApiDocument[];
}

interface Identified {
  readonly id: string;
  readonly urlId: string;
  readonly deletedAt: string | null;
}

interface Reply {
  readonly status: number;
  readonly json: unknown;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
// Outline accepts a UUID, or "<slug>-<urlId>"; a bare urlId is not an identifier to its API.
const SLUG_WITH_URL_ID = /^[0-9A-Za-z_~-]*-[0-9A-Za-z]{10}$/u;
const MAX_PAGE = 100;
const NOT_FOUND: Reply = { status: 404, json: { ok: false, error: "Not found" } };
const INVALID_ID: Reply = { status: 400, json: { ok: false, error: "Must be a valid UUID or slug" } };
// Captured before any test replaces globalThis.fetch, so that other origins keep the real network stack.
const realFetch = globalThis.fetch;

export function uuid(number: number, kind: "a" | "b" | "c" = "a"): string {
  return `${kind.repeat(8)}-${kind.repeat(4)}-4${kind.repeat(3)}-8${kind.repeat(3)}-${number.toString(16).padStart(12, "0")}`;
}

export const slugOf = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function collection(number: number, name: string, overrides: Partial<ApiCollection> = {}): ApiCollection {
  return { id: uuid(number, "a"), urlId: `c${number.toString(36).padStart(9, "0")}`, name, deletedAt: null, archivedAt: null, ...overrides };
}

export function document(number: number, title: string, collectionId: string, text = "", overrides: Partial<ApiDocument> = {}): ApiDocument {
  const at = `2026-12-${String((number % 28) + 1).padStart(2, "0")}T10:00:00.000Z`;
  return {
    id: uuid(number, "b"),
    urlId: `d${number.toString(36).padStart(9, "0")}`,
    title,
    text,
    collectionId,
    parentDocumentId: null,
    revision: 1,
    createdAt: at,
    updatedAt: at,
    deletedAt: null,
    archivedAt: null,
    ...overrides,
  };
}

export class OutlineApi {
  collections: ApiCollection[];
  documents: ApiDocument[];
  readonly calls: string[] = [];
  readonly requests: { readonly method: string; readonly body: Record<string, unknown> }[] = [];
  // A status to answer a method with, whatever the request says.
  failures: Readonly<Record<string, number>> = {};
  // A promise to wait for before a method answers, to hold a request open.
  hold: Readonly<Record<string, () => Promise<void>>> = {};
  // Documents the listing leaves out although they exist: an incomplete or stale listing.
  omitted: readonly string[] = [];

  constructor(state: OutlineState) {
    this.collections = [...state.collections];
    this.documents = [...state.documents];
  }

  // Only calls to the Outline origin are answered; anything else, such as the app's own webhook
  // receiver, goes to the real fetch.
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== API_ORIGIN) return realFetch(input, init);
    const method = url.pathname.replace(/^\/api\//u, "");
    await this.hold[method]?.();
    const body = parseBody(init?.body);
    this.requests.push({ method, body });
    const reply = this.handle(method, body);
    return Response.json(reply.json, { status: reply.status });
  };

  handle(method: string, body: Record<string, unknown>): Reply {
    this.calls.push(method);
    const failure = this.failures[method];
    if (failure !== undefined) return { status: failure, json: { ok: false, error: "scripted failure" } };
    switch (method) {
      case "collections.info":
        return this.info(this.collections, text(body, "id"), false);
      case "collections.list":
        return this.page(this.collections.filter((item) => item.deletedAt === null && item.archivedAt === null), body);
      case "collections.documents":
        return this.tree(text(body, "id"));
      case "documents.info":
        // A trashed document is still returned, so that it can be restored.
        return this.info(this.documents, text(body, "id"), true);
      case "documents.list":
        return this.list(body);
      default:
        return NOT_FOUND;
    }
  }

  private info<T extends Identified>(items: T[], ref: string, includeDeleted: boolean): Reply {
    const found = find(items, ref);
    if (found === "invalid") return INVALID_ID;
    if (found === undefined || (!includeDeleted && found.deletedAt !== null)) return NOT_FOUND;
    return { status: 200, json: { data: found } };
  }

  private page<T>(items: T[], body: Record<string, unknown>): Reply {
    const limit = body.limit;
    const offset = body.offset;
    if (typeof limit !== "number" || limit < 1 || limit > MAX_PAGE || typeof offset !== "number" || offset < 0) {
      return { status: 400, json: { ok: false, error: "Pagination limit is too large (max 100)" } };
    }
    return { status: 200, json: { data: items.slice(offset, offset + limit), pagination: { limit, offset, total: items.length } } };
  }

  // Only what Outline lists by default: published, not archived, not deleted.
  private list(body: Record<string, unknown>): Reply {
    const collectionId = body.collectionId;
    if (typeof collectionId !== "string" || !UUID.test(collectionId)) return INVALID_ID;
    const sort = String(body.sort ?? "updatedAt");
    const direction = body.direction === "ASC" ? 1 : -1;
    const items = this.documents
      .filter(
        (item) =>
          item.collectionId === collectionId && item.deletedAt === null && item.archivedAt === null && item.publishedAt !== null && !this.omitted.includes(item.id),
      )
      .sort(
        (left, right) =>
          direction * compare(String(left[sort as keyof ApiDocument]), String(right[sort as keyof ApiDocument])) || direction * compare(left.id, right.id),
      );
    return this.page(items, body);
  }

  private tree(ref: string): Reply {
    const found = find(this.collections, ref);
    if (found === "invalid" || found === undefined || found.deletedAt !== null) return NOT_FOUND;
    const nodes = this.documents
      .filter((item) => item.collectionId === found.id && item.deletedAt === null && item.archivedAt === null)
      .map((item) => ({ id: item.id, title: item.title, url: `/doc/${slugOf(item.title)}-${item.urlId}`, children: [] }));
    return { status: 200, json: { data: nodes } };
  }
}

function find<T extends Identified>(items: T[], ref: string): T | "invalid" | undefined {
  if (UUID.test(ref)) return items.find((item) => item.id === ref);
  if (SLUG_WITH_URL_ID.test(ref)) return items.find((item) => item.urlId === ref.slice(ref.lastIndexOf("-") + 1));
  return "invalid";
}

function text(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  return typeof value === "string" ? value : "";
}

function parseBody(body: unknown): Record<string, unknown> {
  if (typeof body !== "string") return {};
  try {
    return JSON.parse(body) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
