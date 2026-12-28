import { CollectionSchema, DocumentSchema, type Collection, type Document } from "../outline/types";
import type { WebhookEnvelope } from "../server/payload";

// The receiver checks the envelope; the model inside is checked here, where its meaning lives.
// A model that fails is not an error: the caller asks the API for the document instead.
export function payloadDocument(envelope: WebhookEnvelope): Document | undefined {
  const model = envelope.payload.model;
  if (!isModel(model, envelope.payload.id)) return undefined;
  const parsed = DocumentSchema.safeParse(model);
  return parsed.success ? parsed.data : undefined;
}

export function payloadCollection(envelope: WebhookEnvelope): Collection | undefined {
  const model = envelope.payload.model;
  if (!isModel(model, envelope.payload.id)) return undefined;
  const parsed = CollectionSchema.safeParse(model);
  return parsed.success ? parsed.data : undefined;
}

export function isRemovalEvent(event: string, document: Document | undefined): boolean {
  if (event === "documents.delete" || event === "documents.permanent_delete" || event === "documents.archive") return true;
  return document !== undefined && (document.deletedAt !== null || document.archivedAt !== null);
}

export function isPermanentDeletion(event: string): boolean {
  return event === "documents.permanent_delete";
}

export function isDebouncedEvent(event: string): boolean {
  return event === "documents.update" || event === "documents.title_change";
}

// The document events that change a file. An unpublish is left to the next pass, which no longer
// lists the document; membership events change nothing on disk.
const ACTED_ON: ReadonlySet<string> = new Set([
  "documents.create",
  "documents.publish",
  "documents.archive",
  "documents.unarchive",
  "documents.restore",
  "documents.move",
  "documents.update",
  "documents.title_change",
  "documents.delete",
  "documents.permanent_delete",
]);

export function isActedOn(event: string): boolean {
  return ACTED_ON.has(event);
}

function isModel(model: unknown, id: string): model is Record<string, unknown> {
  return typeof model === "object" && model !== null && !Array.isArray(model) && (model as { id?: unknown }).id === id;
}
