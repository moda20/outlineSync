import { OutlineNotFoundError } from "../outline/errors";
import type { Document } from "../outline/types";
import type { DocumentRecord } from "../store/store";
import { confirmAbsence, TOO_RECENT_NOTE } from "./absence";
import { SyncError } from "./errors";
import type { RemoveResult, TargetCounts, WriteResult } from "./report";
import type { DocumentTargetState, OutlineReader, ResolvedTarget } from "./resolve";

const PAGE_SIZE = 100;
const MAX_PAGES = 2000;

// What a pass needs from the engine. Every decision about files and the store stays with the engine.
export interface Reconciler {
  apply(document: Document, target: ResolvedTarget): WriteResult;
  removeStored(documentId: string): RemoveResult;
  coverage(document: Document): ResolvedTarget | undefined;
  activeDocuments(collectionId: string): readonly DocumentRecord[];
  locate(target: DocumentTargetState): Promise<{ readonly id: string; readonly title: string } | undefined>;
  changedSince(documentId: string, collectionId: string, sequence: number): boolean;
  recentlyWritten(documentId: string): boolean;
}

// One pass over one target. What the listing no longer has is removed only once Outline confirms
// that the document is gone, and only when the whole listing arrived, because half a listing would
// look like deletions.
export async function reconcileTarget(client: OutlineReader, target: ResolvedTarget, engine: Reconciler, since: number): Promise<TargetCounts> {
  const counts: TargetCounts = { written: 0, deleted: 0, kept: 0, skipped: 0, unchanged: 0, unconfirmed: 0, errors: [], notes: [] };
  if (target.kind === "collection") await reconcileCollection(client, target, engine, since, counts);
  else await reconcileDocument(client, target, engine, since, counts);
  return counts;
}

async function reconcileCollection(client: OutlineReader, target: ResolvedTarget, engine: Reconciler, since: number, counts: TargetCounts): Promise<void> {
  const collectionId = target.collection.id;
  let listed: Map<string, Document>;
  try {
    listed = await listCollection(client, collectionId);
  } catch (error) {
    counts.errors.push(`cannot list the documents of "${target.collection.name}": ${failure(error)}`);
    return;
  }
  for (const document of listed.values()) {
    if (engine.changedSince(document.id, collectionId, since)) continue;
    try {
      countWrite(counts, engine.apply(document, engine.coverage(document) ?? target));
    } catch (error) {
      counts.errors.push(`"${document.title}": ${failure(error)}`);
    }
  }
  for (const stored of engine.activeDocuments(collectionId)) {
    if (listed.has(stored.id) || engine.changedSince(stored.id, collectionId, since)) continue;
    try {
      const absence = await confirmAbsence(client, stored, collectionId, engine.recentlyWritten(stored.id));
      // A webhook handled while Outline was thinking knows better than the answer.
      if (engine.changedSince(stored.id, collectionId, since)) continue;
      if (absence.removal) countRemove(counts, engine.removeStored(stored.id));
      else keptUnconfirmed(counts, stored.title, absence.note);
    } catch (error) {
      counts.errors.push(failure(error));
    }
  }
}

async function reconcileDocument(client: OutlineReader, target: DocumentTargetState, engine: Reconciler, since: number, counts: TargetCounts): Promise<void> {
  const documentId = target.documentId ?? (await engine.locate(target))?.id;
  if (documentId === undefined) return;
  let document: Document;
  try {
    document = await client.documentsInfo(documentId);
  } catch (error) {
    if (!(error instanceof OutlineNotFoundError)) throw error;
    // The answer may be older than a restore that arrived while it was on its way.
    if (engine.changedSince(documentId, target.collection.id, since)) return;
    if (engine.recentlyWritten(documentId)) {
      keptUnconfirmed(counts, target.documentTitle ?? target.ref, TOO_RECENT_NOTE);
      return;
    }
    countRemove(counts, engine.removeStored(documentId));
    return;
  }
  if (engine.changedSince(documentId, target.collection.id, since)) return;
  const left = document.deletedAt !== null || document.archivedAt !== null || document.collectionId !== target.collection.id;
  if (left) countRemove(counts, engine.removeStored(documentId));
  else countWrite(counts, engine.apply(document, target));
}

// Sorted by creation time, which never changes: pages keep their place while documents are edited
// during the pass. The default order, by update time, would move a document between pages and
// make it look absent from the listing.
async function listCollection(client: OutlineReader, collectionId: string): Promise<Map<string, Document>> {
  const listed = new Map<string, Document>();
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await client.documentsList({ collectionId, limit: PAGE_SIZE, offset: page * PAGE_SIZE, sort: "createdAt", direction: "ASC" });
    for (const document of result.data) listed.set(document.id, document);
    if (result.data.length < PAGE_SIZE) return listed;
  }
  throw new SyncError(`Outline did not reach the end of the document list of collection ${collectionId} within ${MAX_PAGES} pages`);
}

function countWrite(counts: TargetCounts, result: WriteResult): void {
  if (result.outcome === "written") counts.written += 1;
  else if (result.outcome === "skipped") counts.skipped += 1;
  else counts.unchanged += 1;
}

function countRemove(counts: TargetCounts, result: RemoveResult): void {
  if (result.outcome === "removed") counts.deleted += 1;
  else if (result.outcome === "kept") counts.kept += 1;
  else if (result.outcome === "skipped") counts.skipped += 1;
  else counts.unchanged += 1;
}

function keptUnconfirmed(counts: TargetCounts, title: string, note: string): void {
  counts.unconfirmed += 1;
  counts.notes.push(`"${title}": ${note}`);
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
