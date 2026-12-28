import { OutlineAuthError, OutlineNotFoundError, OutlineRequestError } from "../outline/errors";
import type { Document } from "../outline/types";
import type { DocumentRecord } from "../store/store";
import type { OutlineReader } from "./resolve";

// How long after a write the file is trusted over an answer of Outline that no longer has the
// document: a lagging read replica can still lack a document that was created or written moments ago.
export const RECENTLY_WRITTEN_MS = 60_000;
export const TOO_RECENT_NOTE =
  "no longer in Outline, but written less than a minute ago; the file stays until a later pass finds it gone as well";

export type Absence = { readonly removal: true; readonly reason: string } | { readonly removal: false; readonly note: string };

// Asks Outline about a document that the listing of its collection no longer has, before anything
// is removed. A listing can be incomplete or stale: a document deleted between two pages shifts
// the next page by one, and a read replica lags behind.
export async function confirmAbsence(
  client: OutlineReader,
  stored: DocumentRecord,
  collectionId: string,
  recentlyWritten: boolean,
): Promise<Absence> {
  let document: Document;
  try {
    document = await client.documentsInfo(stored.id);
  } catch (error) {
    if (error instanceof OutlineNotFoundError || error instanceof OutlineRequestError) {
      return withoutDocument(recentlyWritten, "Outline has nothing to return for it");
    }
    if (error instanceof OutlineAuthError && error.status === 403) {
      // It is there, but this key may no longer read it: for the sync it has left.
      return withoutDocument(recentlyWritten, "Outline no longer lets this API key read it");
    }
    // A failure is not an answer. The caller reports it, and the file stays.
    throw error;
  }
  if (document.deletedAt !== null) return { removal: true, reason: "it is deleted in Outline" };
  if (document.archivedAt !== null) return { removal: true, reason: "it is archived in Outline" };
  if (document.collectionId === collectionId && document.publishedAt !== null) {
    return { removal: false, note: "missing from the listing although Outline still has it; the file was kept (the listing was incomplete or stale)" };
  }
  // A draft, or a document that moved away: the listing leaves it out on purpose.
  const reason = document.collectionId === collectionId ? "it is unpublished, a draft, which the listing leaves out" : "it has moved to another collection";
  return withoutDocument(recentlyWritten, reason);
}

function withoutDocument(recentlyWritten: boolean, reason: string): Absence {
  return recentlyWritten ? { removal: false, note: TOO_RECENT_NOTE } : { removal: true, reason };
}
