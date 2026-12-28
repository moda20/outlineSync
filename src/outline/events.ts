// The events outlineSync subscribes to. They are the names Outline's delivery task switches on
// for documents and collections; anything else it sends is well-formed but ignored by the app.
export const WEBHOOK_EVENTS = [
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
] as const;

export type WebhookEventName = (typeof WEBHOOK_EVENTS)[number];

const KNOWN_EVENTS: ReadonlySet<string> = new Set(WEBHOOK_EVENTS);

export function isKnownEvent(name: string): boolean {
  return KNOWN_EVENTS.has(name);
}
