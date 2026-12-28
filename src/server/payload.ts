import { z } from "zod";

const ID_MESSAGE = "must be a short string without control characters";
const UUID_MESSAGE = "must be a UUID";
const EVENT_MESSAGE = 'must look like "namespace.name"';
const CREATED_AT_MESSAGE = "must be an ISO 8601 date and time with a time zone";
const CREATED_AT_RANGE_MESSAGE = "is too far from the present to be a delivery time";
const PAYLOAD_MESSAGE = "must be an object with an id";
const MODEL_MESSAGE = "must carry a model, even when it is null";
// The same limit the receiver enforces before any handler runs; kept here so the parser is safe on its own.
// A real delivery carries the markdown AND the editor's ProseMirror JSON, so large documents
// measure in megabytes; 16 MB leaves headroom while nothing is parsed before the signature check.
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

const Id = z
  .string({ error: ID_MESSAGE })
  .max(128, { error: ID_MESSAGE })
  .regex(/^[^\u0000-\u001f\u007f]+$/u, { error: ID_MESSAGE });
const Uuid = z.uuid({ error: UUID_MESSAGE });
const EventName = z
  .string({ error: EVENT_MESSAGE })
  .max(64, { error: EVENT_MESSAGE })
  .regex(/^[a-z][A-Za-z0-9]*\.[a-z][a-z0-9_]*$/u, { error: EVENT_MESSAGE });

// Outline serialises createdAt with toISOString. Anything decades away is not a delivery time.
const EARLIEST_CREATED_AT = Date.UTC(2023, 0, 1);
const LATEST_CREATED_AT = Date.UTC(2100, 0, 1);

const CreatedAt = z.iso.datetime({ offset: true, error: CREATED_AT_MESSAGE }).superRefine((value, ctx) => {
  if (ctx.issues.length > 0) return;
  const instant = Date.parse(value);
  if (instant < EARLIEST_CREATED_AT || instant >= LATEST_CREATED_AT) ctx.addIssue({ code: "custom", message: CREATED_AT_RANGE_MESSAGE });
});

// zod reports a missing key in its own words; the sentinel turns that missing key into a
// refusal with the app's wording instead.
const MISSING_MODEL = Symbol("model");
const Payload = z.preprocess(
  (value: unknown) => (isRecord(value) && !("model" in value) ? { ...value, model: MISSING_MODEL } : value),
  z.object({ id: Id, model: z.unknown().refine((model) => model !== MISSING_MODEL, { error: MODEL_MESSAGE }) }, { error: PAYLOAD_MESSAGE }),
);

// Every message above is fixed text, so a problem report never quotes the delivery.
// Unknown keys are dropped rather than refused: Outline may add fields, and a 400 would count
// against the webhook. model is checked by the sync engine, where its meaning lives.
const WebhookEnvelopeSchema = z.object(
  { id: Uuid, actorId: Uuid, webhookSubscriptionId: Uuid, createdAt: CreatedAt, event: EventName, payload: Payload },
  { error: "must be a JSON object" },
);

export type WebhookEnvelope = z.output<typeof WebhookEnvelopeSchema>;

export type EnvelopeParseResult =
  | { readonly ok: true; readonly envelope: WebhookEnvelope }
  | { readonly ok: false; readonly problems: readonly string[] };

export function parseWebhookEnvelope(body: Uint8Array): EnvelopeParseResult {
  if (body.byteLength > MAX_BODY_BYTES) return { ok: false, problems: [`body: is larger than ${MAX_BODY_BYTES / (1024 * 1024)} MB`] };
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return { ok: false, problems: ["body: is not valid JSON"] };
  }
  const parsed = WebhookEnvelopeSchema.safeParse(json);
  if (!parsed.success) return { ok: false, problems: parsed.error.issues.map(describe) };
  return { ok: true, envelope: parsed.data };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describe(issue: z.core.$ZodIssue): string {
  const where = issue.path.map(String).join(".") || "body";
  return `${where}: ${issue.message}`;
}
