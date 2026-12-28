import { describe, expect, test } from "bun:test";
import { WEBHOOK_EVENTS, isKnownEvent } from "../../src/outline/events";
import { parseWebhookEnvelope, MAX_BODY_BYTES, type WebhookEnvelope } from "../../src/server/payload";

const DELIVERY_ID = "7d3e2c1b-9a8f-4e5d-b6c7-0f1e2d3c4b5a";
const ACTOR_ID = "0a9c8f3e-6c1d-4b2e-8f4a-1b2c3d4e5f60";
const SUBSCRIPTION_ID = "5f2b6a4e-0d55-4c43-9a0b-3c8f0f1f6a11";
const DOC_ID = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
const COLLECTION_ID = "11111111-2222-3333-4444-555555555555";
const USER = { id: ACTOR_ID, name: "Someone", avatarUrl: null, color: "#123456", email: "someone@example.com", role: "member", isSuspended: false };
// Text that must never appear in a problem report.
const MARKER = "ol_api_marker-0123456789abcdefghijklmnopqrstuvwxyz";

const DOCUMENT_MODEL = {
  id: DOC_ID,
  url: "/doc/onboarding-guide-hDYep1TPAM",
  path: "/doc/onboarding-guide-hDYep1TPAM",
  urlId: "hDYep1TPAM",
  title: "Onboarding guide",
  data: { type: "doc", content: [] },
  text: "Markdown body without the title line",
  icon: null,
  color: null,
  tasks: { completed: 0, total: 0 },
  language: "en",
  createdAt: "2026-12-01T09:00:00.000Z",
  createdBy: USER,
  updatedAt: "2026-12-24T09:59:00.000Z",
  updatedBy: USER,
  publishedAt: "2026-12-01T09:05:00.000Z",
  archivedAt: null,
  deprecatedReason: null,
  deletedAt: null,
  collaboratorIds: [ACTOR_ID],
  ownerIds: [],
  revision: 12,
  stateGeneration: 0,
  fullWidth: false,
  preferences: null,
  collectionId: COLLECTION_ID,
  parentDocumentId: null,
  isCollectionDeleted: false,
  backlinkIds: [],
  ownerId: null,
  templateId: null,
  insightsEnabled: false,
  popularityScore: 0,
};

type Draft = Record<string, unknown>;

function envelope(event: string, payload: unknown = { id: DOC_ID, model: DOCUMENT_MODEL }, extra: Draft = {}): Draft {
  return { id: DELIVERY_ID, actorId: ACTOR_ID, webhookSubscriptionId: SUBSCRIPTION_ID, createdAt: "2026-12-24T10:00:00.000Z", event, payload, ...extra };
}

const parse = (value: unknown) => parseWebhookEnvelope(value instanceof Uint8Array ? value : new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)));
const accepted = (value: unknown): WebhookEnvelope => {
  const result = parse(value);
  if (!result.ok) throw new Error(`expected the envelope to be accepted, got ${JSON.stringify(result.problems)}`);
  return result.envelope;
};
const problemsOf = (value: unknown): readonly string[] => {
  const result = parse(value);
  if (result.ok) throw new Error(`expected the envelope to be rejected, got ${JSON.stringify(result.envelope)}`);
  expect(Object.keys(result)).toEqual(["ok", "problems"]);
  return result.problems;
};

describe("known events", () => {
  test("the app knows exactly the document and collection events it subscribes to", () => {
    expect(WEBHOOK_EVENTS).toEqual([
      "documents.create",
      "documents.publish",
      "documents.unpublish",
      "documents.archive",
      "documents.unarchive",
      "documents.restore",
      "documents.move",
      "documents.update",
      "documents.title_change",
      "documents.delete",
      "documents.permanent_delete",
      "collections.create",
      "collections.update",
      "collections.delete",
      "collections.archive",
      "collections.restore",
      "collections.move",
    ]);
    for (const name of WEBHOOK_EVENTS) expect(isKnownEvent(name), name).toBe(true);
  });

  test("other events Outline sends are well-formed but unknown", () => {
    for (const name of [
      "documents.add_user",
      "documents.remove_group",
      "collections.add_user",
      "collections.permission_changed",
      "users.signin",
      "revisions.create",
      "comments.delete",
      "views.create",
      "teams.update",
      "documents",
      "documents.update.delayed",
      "*",
      "",
      "Documents.update",
    ]) {
      expect(isKnownEvent(name), JSON.stringify(name)).toBe(false);
    }
  });
});

describe("parseWebhookEnvelope: the payloads Outline sends", () => {
  test("documents.update carries the whole document, passed through untouched", () => {
    const parsed = accepted(envelope("documents.update"));
    expect(parsed).toEqual({
      id: DELIVERY_ID,
      actorId: ACTOR_ID,
      webhookSubscriptionId: SUBSCRIPTION_ID,
      createdAt: "2026-12-24T10:00:00.000Z",
      event: "documents.update",
      payload: { id: DOC_ID, model: DOCUMENT_MODEL },
    });
    expect((parsed.payload.model as Draft).text).toBe(DOCUMENT_MODEL.text);
  });

  test("documents.delete carries the deleted document with deletedAt set", () => {
    const model = { ...DOCUMENT_MODEL, deletedAt: "2026-12-24T09:58:00.000Z", deprecatedReason: "Out of date", deletedBy: USER };
    const parsed = accepted(envelope("documents.delete", { id: DOC_ID, model }));
    expect(parsed.event).toBe("documents.delete");
    expect(parsed.payload.model).toEqual(model);
  });

  test("documents.permanent_delete has no model; its payload id is the only key", () => {
    const parsed = accepted(envelope("documents.permanent_delete", { id: DOC_ID, model: null }));
    expect(parsed.payload).toEqual({ id: DOC_ID, model: null });
  });

  test("collections.delete is one event for the whole collection", () => {
    const collection = { id: COLLECTION_ID, url: "/s/21KLjWegl3", urlId: "21KLjWegl3", name: "Personal", deletedAt: "2026-12-24T10:00:00.000Z", archivedAt: null, sort: "manual" };
    const parsed = accepted(envelope("collections.delete", { id: COLLECTION_ID, model: collection }));
    expect(parsed.payload.id).toBe(COLLECTION_ID);
    expect(parsed.payload.model).toEqual(collection);
  });

  test("archive, restore and move events parse the same way", () => {
    const models: Array<[string, Draft]> = [
      ["documents.archive", { ...DOCUMENT_MODEL, archivedAt: "2026-12-24T10:00:00.000Z" }],
      ["documents.unarchive", DOCUMENT_MODEL],
      ["documents.restore", DOCUMENT_MODEL],
      ["documents.move", { ...DOCUMENT_MODEL, collectionId: "99999999-2222-3333-4444-555555555555", parentDocumentId: "parent-doc" }],
      ["documents.title_change", { ...DOCUMENT_MODEL, title: "Agents.md" }],
    ];
    for (const [event, model] of models) {
      expect(accepted(envelope(event, { id: DOC_ID, model })).payload.model, event).toEqual(model);
    }
  });

  test("fields Outline adds later, and the extra keys of membership events, are dropped", () => {
    const draft = envelope("documents.add_user", { id: "membership-id", model: { userId: ACTOR_ID, permission: "read" }, document: DOCUMENT_MODEL, user: USER }, {
      teamId: "team",
      deliveryAttempt: 2,
    });
    expect(accepted(draft)).toEqual({
      id: DELIVERY_ID,
      actorId: ACTOR_ID,
      webhookSubscriptionId: SUBSCRIPTION_ID,
      createdAt: "2026-12-24T10:00:00.000Z",
      event: "documents.add_user",
      payload: { id: "membership-id", model: { userId: ACTOR_ID, permission: "read" } },
    });
  });

  test("an event the app does not know is accepted as long as it is well-formed", () => {
    for (const event of ["users.signin", "collections.add_group", "fileOperations.create", "webhookSubscriptions.update", "documents.some_future_event", "newNamespace.new_event"]) {
      expect(accepted(envelope(event)).event, event).toBe(event);
    }
  });

  test("createdAt may carry an offset or omit milliseconds", () => {
    for (const createdAt of ["2026-12-24T10:00:00Z", "2026-12-24T10:00:00.5Z", "2026-12-24T11:00:00.000+01:00", "2026-12-24T09:00:00.000-01:00", "2023-01-01T00:00:00.000Z", "2099-12-31T23:59:59.999Z"]) {
      expect(accepted(envelope("documents.update", undefined, { createdAt })).createdAt, createdAt).toBe(createdAt);
    }
  });

  test("a payload id need not be a UUID", () => {
    for (const id of [DOC_ID, "hDYep1TPAM", "doc_123", "a".repeat(128), "id with spaces", "id/with/slashes", "标识符"]) {
      expect(accepted(envelope("documents.update", { id, model: null })).payload.id, id).toBe(id);
    }
  });

  test("a byte-order mark or invalid UTF-8 inside does not break parsing", () => {
    const text = JSON.stringify(envelope("documents.update"));
    const json = new TextEncoder().encode(text);
    expect(parseWebhookEnvelope(new Uint8Array([0xef, 0xbb, 0xbf, ...json])).ok).toBe(true);
    const broken = new Uint8Array(json);
    broken[text.indexOf("Onboarding")] = 0xff;
    const result = parseWebhookEnvelope(broken);
    expect(result.ok).toBe(true);
    expect((accepted(broken).payload.model as Draft).title).toBe("\uFFFDnboarding guide");
  });
});

describe("parseWebhookEnvelope: what is refused", () => {
  test("a body that is not JSON", () => {
    for (const body of ["", "   ", "not json", "{", "{\"id\":}", "[1, 2", "<html></html>", "{}{}", "undefined", "{\"a\":1,}"]) {
      expect(problemsOf(body), JSON.stringify(body)).toEqual(["body: is not valid JSON"]);
    }
  });

  test("a body that is valid JSON but not an object", () => {
    for (const body of ["null", "42", '"text"', "true", "[]", '["x"]']) {
      expect(problemsOf(body), body).toEqual(["body: must be a JSON object"]);
    }
  });

  const missing = (path: string[]) => {
    const draft = envelope("documents.update");
    let node: Draft = draft;
    for (const key of path.slice(0, -1)) node = node[key] as Draft;
    delete node[path.at(-1) ?? ""];
    return draft;
  };

  test("a missing required field", () => {
    expect(problemsOf(missing(["id"]))).toEqual(["id: must be a UUID"]);
    expect(problemsOf(missing(["actorId"]))).toEqual(["actorId: must be a UUID"]);
    expect(problemsOf(missing(["webhookSubscriptionId"]))).toEqual(["webhookSubscriptionId: must be a UUID"]);
    expect(problemsOf(missing(["createdAt"]))).toEqual(["createdAt: must be an ISO 8601 date and time with a time zone"]);
    expect(problemsOf(missing(["event"]))).toEqual(['event: must look like "namespace.name"']);
    expect(problemsOf(missing(["payload"]))).toEqual(["payload: must be an object with an id"]);
    expect(problemsOf(missing(["payload", "id"]))).toEqual(["payload.id: must be a short string without control characters"]);
    expect(problemsOf(missing(["payload", "model"]))).toEqual(["payload.model: must carry a model, even when it is null"]);
  });

  test("ids that are not UUIDs", () => {
    for (const bad of [MARKER, "", 42, null, "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5", "b1c2d3e4f5a64b7c8d9e0f1a2b3c4d5e", `{${DOC_ID}}`]) {
      expect(problemsOf(envelope("documents.update", undefined, { id: bad })), JSON.stringify(bad)).toEqual(["id: must be a UUID"]);
      expect(problemsOf(envelope("documents.update", undefined, { actorId: bad })), JSON.stringify(bad)).toEqual(["actorId: must be a UUID"]);
      expect(problemsOf(envelope("documents.update", undefined, { webhookSubscriptionId: bad })), JSON.stringify(bad)).toEqual(["webhookSubscriptionId: must be a UUID"]);
    }
    expect(accepted(envelope("documents.update", undefined, { id: DELIVERY_ID.toUpperCase() })).id).toBe(DELIVERY_ID.toUpperCase());
  });

  test("a createdAt that is not an ISO date and time with a time zone", () => {
    const message = "createdAt: must be an ISO 8601 date and time with a time zone";
    for (const createdAt of [MARKER, "yesterday", "2026-12-24", "2026-12-24 10:00:00", "2026-12-24T10:00:00", "2026-12-24T10:00:00.000", 1792500000000, null, true]) {
      expect(problemsOf(envelope("documents.update", undefined, { createdAt })), JSON.stringify(createdAt)).toEqual([message]);
    }
  });

  test("a createdAt decades away from now is not a delivery time", () => {
    const message = "createdAt: is too far from the present to be a delivery time";
    for (const createdAt of ["1970-01-01T00:00:00.000Z", "2022-12-31T23:59:59.999Z", "2100-01-01T00:00:00.000Z", "9999-12-31T23:59:59.999Z"]) {
      expect(problemsOf(envelope("documents.update", undefined, { createdAt })), createdAt).toEqual([message]);
    }
  });

  test("an event name that is not namespace.name", () => {
    const message = 'event: must look like "namespace.name"';
    for (const event of [MARKER, "", "documents", ".update", "documents.", "Documents.update", "documents.Update", "documents.update ", " documents.update", "documents..update", "documents.up date", "documents.update\n", "documents.update-x", "a".repeat(65) + ".b", 42, null, ["documents.update"], "*"]) {
      expect(problemsOf(envelope(event as string)), JSON.stringify(event)).toEqual([message]);
    }
  });

  test("an event name at the length limit is accepted and one over is not", () => {
    const longest = `${"a".repeat(31)}.${"b".repeat(32)}`;
    expect(longest).toHaveLength(64);
    expect(accepted(envelope(longest)).event).toBe(longest);
    expect(problemsOf(envelope(`${longest}b`))).toEqual(['event: must look like "namespace.name"']);
  });

  test("a payload that is not an object, or has no usable id", () => {
    for (const payload of [null, "text", 42, []]) {
      expect(problemsOf(envelope("documents.update", payload)), JSON.stringify(payload)).toEqual(["payload: must be an object with an id"]);
    }
    expect(problemsOf(envelope("documents.update", {}))).toEqual([
      "payload.id: must be a short string without control characters",
      "payload.model: must carry a model, even when it is null",
    ]);
    expect(problemsOf(envelope("documents.update", { id: DOC_ID }))).toEqual(["payload.model: must carry a model, even when it is null"]);
    const message = "payload.id: must be a short string without control characters";
    for (const id of ["", "a".repeat(129), "line\nbreak", "tab\tid", 42, null]) {
      expect(problemsOf(envelope("documents.update", { id, model: null })), JSON.stringify(id)).toEqual([message]);
    }
    expect(problemsOf(envelope("documents.update", { id: 42, model: null }))).toEqual([message]);
    expect(accepted(envelope("documents.update", { id: " ".repeat(128), model: null })).payload.id).toHaveLength(128);
  });

  test("every problem is reported at once, in field order", () => {
    const draft = envelope("nonsense", { model: null }, { id: MARKER, createdAt: MARKER, actorId: "not-a-uuid" });
    expect(problemsOf(draft)).toEqual([
      "id: must be a UUID",
      "actorId: must be a UUID",
      "createdAt: must be an ISO 8601 date and time with a time zone",
      'event: must look like "namespace.name"',
      "payload.id: must be a short string without control characters",
    ]);
  });

  test("no problem ever quotes the delivery", () => {
    const drafts: Array<Draft | string> = [
      envelope(MARKER, { id: MARKER, model: null }, { id: MARKER, createdAt: MARKER, actorId: MARKER, webhookSubscriptionId: MARKER }),
      `{${MARKER}}`,
      `{"id":"${MARKER}","createdAt":"${MARKER} at noon"}`,
      envelope("documents.update", { id: `line\n${MARKER}`, model: null }),
      envelope("documents.update", { id: DOC_ID, model: null }, { createdAt: `2026-12-24T10:00:00.000Z${MARKER}` }),
      envelope(`documents.${MARKER}`, { id: DOC_ID, model: null }),
    ];
    for (const draft of drafts) {
      const problems = problemsOf(draft);
      expect(problems.length, JSON.stringify(draft)).toBeGreaterThan(0);
      const report = JSON.stringify(problems);
      expect(report).not.toContain(MARKER);
      expect(report).not.toContain("ol_api_");
      for (const problem of problems) expect(problem, problem).toMatch(/^[A-Za-z.]+: .+$/);
    }
  });

  test("a body over the cap is refused without being parsed; one of exactly the cap is not", () => {
    const json = JSON.stringify(envelope("documents.update"));
    const target = MAX_BODY_BYTES;
    const overCap = `body: is larger than ${target / (1024 * 1024)} MB`;
    const padded = json + " ".repeat(target - json.length);
    expect(new TextEncoder().encode(padded)).toHaveLength(target);
    expect(parseWebhookEnvelope(new TextEncoder().encode(padded)).ok).toBe(true);
    expect(parseWebhookEnvelope(new TextEncoder().encode(`${padded} `))).toEqual({ ok: false, problems: [overCap] });
    expect(parseWebhookEnvelope(new TextEncoder().encode(`{${"x".repeat(target)}}`))).toEqual({ ok: false, problems: [overCap] });
  });

  test("a key named __proto__ cannot reach the result or the prototypes", () => {
    const text = `{"id":"${DELIVERY_ID}","__proto__":{"polluted":true},"actorId":"${ACTOR_ID}","webhookSubscriptionId":"${SUBSCRIPTION_ID}","createdAt":"2026-12-24T10:00:00.000Z","event":"documents.update","payload":{"id":"${DOC_ID}","model":{"__proto__":{"polluted":true},"title":"x"}}}`;
    const parsed = accepted(text);
    expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
    expect(Object.hasOwn(parsed.payload.model as object, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(parsed.payload.model as object)).toBe(Object.prototype);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
