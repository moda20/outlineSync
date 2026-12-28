import type { OutlineClient } from "../outline/client";
import { OutlineAuthError, OutlineError, OutlineNotFoundError, OutlineRequestError } from "../outline/errors";
import type { Collection, NavigationNode } from "../outline/types";
import { targetKey, type Config } from "../config/schema";
import type { TargetBindings } from "../store/store";
import { SyncError } from "./errors";
import { documentFile, fold, joinRelative, pathKey, sanitizeTitle } from "./naming";

export type SyncTarget = Config["sync"]["targets"][number];
export type OutlineReader = Pick<
  OutlineClient,
  "collectionsDocumentsTree" | "collectionsInfo" | "collectionsList" | "documentsInfo" | "documentsList"
>;

export interface CollectionTargetState {
  readonly kind: "collection";
  readonly key: string;
  readonly collectionRef: string;
  collection: Collection;
  dir: string;
  readonly fixedDir: boolean;
}

export interface DocumentTargetState {
  readonly kind: "document";
  readonly key: string;
  readonly collectionRef: string;
  collection: Collection;
  readonly ref: string;
  dir: string;
  readonly path: string | undefined;
  documentId: string | undefined;
  documentTitle: string | undefined;
}

export type ResolvedTarget = CollectionTargetState | DocumentTargetState;

export interface Resolution {
  readonly targets: readonly ResolvedTarget[];
  readonly warnings: readonly string[];
  // A stored binding that no longer fitted and was replaced by a lookup by reference.
  readonly notes: readonly string[];
}

export class TargetResolutionError extends Error {
  readonly problems: readonly string[];

  constructor(problems: readonly string[]) {
    super(problems.join("\n"));
    this.name = "TargetResolutionError";
    this.problems = problems;
  }
}

const PAGE_SIZE = 100;
const MAX_PAGES = 2000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SLUG_WITH_URL_ID = /^[0-9A-Za-z_~-]*-[0-9A-Za-z]{10}$/u;

type CollectionLookup = { readonly found: Collection } | { readonly problem: string };
type DocumentLookup = { readonly found: { readonly id: string; readonly title: string } } | { readonly missing: true } | { readonly problem: string };

export function describeTarget(target: ResolvedTarget): string {
  return target.kind === "collection" ? `collection "${target.collection.name}"` : `document "${target.ref}" in collection "${target.collection.name}"`;
}

function describeSetting(index: number, target: SyncTarget): string {
  const scope = target.kind === "collection" ? `collection "${target.collection}"` : `document "${target.document}" in collection "${target.collection}"`;
  return `sync.targets[${index}] (${scope})`;
}

export function whereTargetWrites(target: ResolvedTarget): string {
  if (target.kind === "collection") return target.dir === "" ? "./" : `${target.dir}/`;
  return target.path ?? joinRelative(target.dir, documentFile(target.documentTitle ?? target.ref));
}

// A collection that Outline does not have, or will not give access to, stops the app: nothing of
// that target could ever be synced. A document that is not there yet is only reported, because it
// may appear later.
//
// With a store, each target is first looked up by the ids stored for it from an earlier start, so
// a document named by its title keeps being followed after it is renamed. A binding that Outline
// no longer answers to is replaced by a lookup by the reference in the config.
export async function resolveTargets(client: OutlineReader, targets: readonly SyncTarget[], bindings?: TargetBindings | undefined): Promise<Resolution> {
  const problems: string[] = [];
  const warnings: string[] = [];
  const resolved: ResolvedTarget[] = [];
  try {
    const lookups = new Lookups(client, bindings);
    const at = (index: number): string => {
      const target = targets[index];
      return target === undefined ? `sync.targets[${index}]` : describeSetting(index, target);
    };
    const collections: Array<Collection | undefined> = [];
    const dirs = new Map<string, string>();
    const firstCollectionTarget = new Map<string, number>();
    for (const [index, target] of targets.entries()) {
      const lookup = await lookups.collection(target.collection, targetKey(target));
      if (!("found" in lookup)) {
        problems.push(`${at(index)}: ${lookup.problem}`);
        collections.push(undefined);
        continue;
      }
      collections.push(lookup.found);
      if (target.kind !== "collection") continue;
      // Two references can name one collection, which the config alone cannot see.
      const first = firstCollectionTarget.get(lookup.found.id);
      if (first === undefined) {
        firstCollectionTarget.set(lookup.found.id, index);
        dirs.set(lookup.found.id, target.path ?? sanitizeTitle(lookup.found.name));
      } else problems.push(`${at(index)}: the same collection as ${at(first)}`);
    }
    await resolveDocuments(lookups, targets, collections, dirs, resolved, problems, warnings, at);
    if (problems.length > 0) throw new TargetResolutionError(problems);
    for (const target of resolved) {
      bindings?.bindTarget({
        key: target.key,
        kind: target.kind,
        collectionRef: target.collectionRef,
        documentRef: target.kind === "document" ? target.ref : null,
        collectionId: target.collection.id,
        documentId: target.kind === "document" ? target.documentId ?? null : null,
      });
    }
    const notes = lookups.stale.flatMap(({ key, reason }) => {
      const index = targets.findIndex((target) => targetKey(target) === key);
      return index === -1 ? [] : [`${at(index)}: ${reason}`];
    });
    return { targets: resolved, warnings, notes };
  } catch (error) {
    if (!(error instanceof OutlineError)) throw error;
    throw new TargetResolutionError([error.message]);
  }
}

export async function locateDocument(client: OutlineReader, target: DocumentTargetState): Promise<{ readonly id: string; readonly title: string } | undefined> {
  const lookup = await new Lookups(client).document(target.collection, target.ref, target.key);
  if ("problem" in lookup) throw new SyncError(`${describeTarget(target)}: ${lookup.problem}`);
  return "found" in lookup ? lookup.found : undefined;
}

async function resolveDocuments(
  lookups: Lookups,
  targets: readonly SyncTarget[],
  collections: readonly (Collection | undefined)[],
  dirs: ReadonlyMap<string, string>,
  resolved: ResolvedTarget[],
  problems: string[],
  warnings: string[],
  at: (index: number) => string,
): Promise<void> {
  const claimed = new Map<string, number>();
  const seen = new Map<string, number>();
  for (const [index, target] of targets.entries()) {
    const collection = collections[index];
    if (collection === undefined) continue;
    const key = targetKey(target);
    if (target.kind === "collection") {
      resolved.push({ kind: "collection", key, collectionRef: target.collection, collection, dir: dirs.get(collection.id) ?? "", fixedDir: target.path !== undefined });
      continue;
    }
    if (target.path !== undefined) {
      if (target.path === ".") problems.push(`${at(index)}: path "." is the sync folder itself; a document needs a file name of its own`);
      else {
        const pathKeyOf = pathKey(target.path);
        const owner = claimed.get(pathKeyOf);
        if (owner === undefined) claimed.set(pathKeyOf, index);
        else problems.push(`${at(index)}: its path "${target.path}" is also the path of ${at(owner)}; two documents cannot share one file`);
      }
    }
    const lookup = await lookups.document(collection, target.document, key);
    if ("problem" in lookup) problems.push(`${at(index)}: ${lookup.problem}`);
    if ("missing" in lookup) warnings.push(`${at(index)}: not in Outline yet; it is synced once it appears`);
    if ("found" in lookup) {
      const owner = seen.get(lookup.found.id);
      if (owner === undefined) seen.set(lookup.found.id, index);
      else problems.push(`${at(index)}: the same document as ${at(owner)}`);
    }
    resolved.push({
      kind: "document",
      key,
      collectionRef: target.collection,
      collection,
      ref: target.document,
      dir: dirs.get(collection.id) ?? sanitizeTitle(collection.name),
      path: target.path,
      documentId: "found" in lookup ? lookup.found.id : undefined,
      documentTitle: "found" in lookup ? lookup.found.title : undefined,
    });
  }
}

class Lookups {
  private readonly client: OutlineReader;
  private readonly bindings: TargetBindings | undefined;
  private listing: Promise<readonly Collection[]> | undefined;
  private readonly byReference = new Map<string, Promise<CollectionLookup>>();
  private readonly byTarget = new Map<string, Promise<CollectionLookup>>();
  private readonly trees = new Map<string, Promise<readonly NavigationNode[]>>();
  // Bindings that no longer fit, each with the key of the target it belongs to.
  readonly stale: Array<{ readonly key: string; readonly reason: string }> = [];

  constructor(client: OutlineReader, bindings?: TargetBindings | undefined) {
    this.client = client;
    this.bindings = bindings;
  }

  collection(ref: string, key: string): Promise<CollectionLookup> {
    let lookup = this.byTarget.get(key);
    if (lookup === undefined) {
      lookup = this.boundCollection(key, ref);
      this.byTarget.set(key, lookup);
    }
    return lookup;
  }

  async document(collection: Collection, ref: string, key: string): Promise<DocumentLookup> {
    const bound = await this.boundDocument(collection, key);
    if (bound !== undefined) return bound;
    return this.documentByReference(collection, ref);
  }

  private async boundCollection(key: string, ref: string): Promise<CollectionLookup> {
    const storedId = this.bindings?.targetBinding(key)?.collectionId;
    if (storedId !== undefined) {
      const bound = await this.storedCollection(storedId);
      if (bound !== undefined && bound.deletedAt === null && bound.archivedAt === null) return { found: bound };
      const state = bound === undefined ? "is not in Outline any more" : bound.deletedAt !== null ? "is deleted in Outline" : "is archived in Outline";
      this.stale.push({ key, reason: `the collection this target was bound to (${storedId}) ${state}; it was looked up as "${ref}" again` });
    }
    let lookup = this.byReference.get(ref);
    if (lookup === undefined) {
      lookup = this.lookupCollection(ref);
      this.byReference.set(ref, lookup);
    }
    return lookup;
  }

  private async boundDocument(collection: Collection, key: string): Promise<DocumentLookup | undefined> {
    const storedId = this.bindings?.targetBinding(key)?.documentId;
    if (storedId == null) return undefined;
    try {
      const document = await this.client.documentsInfo(storedId);
      if (document.collectionId === collection.id) return { found: { id: document.id, title: document.title } };
      this.stale.push({ key, reason: `the document this target was bound to (${storedId}) is in another collection now; it was looked up by its reference again` });
    } catch (error) {
      if (!(isNotFound(error) || error instanceof OutlineAuthError)) throw error;
      this.stale.push({ key, reason: `Outline has nothing to return for the document this target was bound to (${storedId}); it was looked up by its reference again` });
    }
    return undefined;
  }

  private async storedCollection(id: string): Promise<Collection | undefined> {
    try {
      return await this.client.collectionsInfo(id);
    } catch (error) {
      // Whatever keeps Outline from showing the collection, the reference in the config gets the last word.
      if (!(isNotFound(error) || error instanceof OutlineAuthError)) throw error;
      return undefined;
    }
  }

  private async documentByReference(collection: Collection, ref: string): Promise<DocumentLookup> {
    if (isIdentifier(ref)) {
      const direct = await this.directDocument(collection, ref);
      if (direct !== undefined) return direct;
    }
    const nodes = flatten(await this.tree(collection.id));
    const byReference = nodes.filter((node) => node.id === ref || urlIdOf(node.url) === ref);
    const titled = nodes.filter((node) => node.title === ref);
    const folded = nodes.filter((node) => fold(node.title) === fold(ref));
    for (const group of [byReference, titled, folded]) {
      const only = oneOf(group);
      if (only === "several") return { problem: `several documents in "${collection.name}" are called "${ref}": use the urlId or id of the right one` };
      if (only !== undefined) return { found: only };
    }
    return { missing: true };
  }

  private async lookupCollection(ref: string): Promise<CollectionLookup> {
    if (isIdentifier(ref)) {
      const direct = await this.directCollection(ref);
      if (direct !== undefined) return direct;
    }
    const all = await this.list();
    const byId = all.filter((candidate) => candidate.id === ref || candidate.urlId === ref);
    const named = all.filter((candidate) => candidate.name === ref);
    const folded = all.filter((candidate) => fold(candidate.name) === fold(ref));
    for (const [group, how] of [
      [byId, "have the urlId or id"],
      [named, "are named"],
      [folded, "are named"],
    ] as const) {
      const only = oneOf(group);
      if (only === "several") return { problem: `several collections ${how} "${ref}": use the urlId or id of the right one` };
      if (only !== undefined) return usable(only);
    }
    return { problem: `Outline has no collection called "${ref}", and none with that urlId or id` };
  }

  private async directCollection(ref: string): Promise<CollectionLookup | undefined> {
    try {
      return usable(await this.client.collectionsInfo(ref));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  private async directDocument(collection: Collection, ref: string): Promise<DocumentLookup | undefined> {
    try {
      const document = await this.client.documentsInfo(ref);
      return document.collectionId === collection.id
        ? { found: { id: document.id, title: document.title } }
        : { problem: `document "${ref}" is in another collection, not in "${collection.name}"` };
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  }

  private list(): Promise<readonly Collection[]> {
    this.listing ??= this.listAll();
    return this.listing;
  }

  private async listAll(): Promise<Collection[]> {
    const all = new Map<string, Collection>();
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.client.collectionsList({ limit: PAGE_SIZE, offset: page * PAGE_SIZE });
      for (const collection of result.data) all.set(collection.id, collection);
      if (result.data.length < PAGE_SIZE) return [...all.values()];
    }
    throw new SyncError(`Outline did not reach the end of its collection list within ${MAX_PAGES} pages`);
  }

  private tree(collectionId: string): Promise<readonly NavigationNode[]> {
    let tree = this.trees.get(collectionId);
    if (tree === undefined) {
      tree = this.client.collectionsDocumentsTree(collectionId);
      this.trees.set(collectionId, tree);
    }
    return tree;
  }
}

function usable(collection: Collection): CollectionLookup {
  if (collection.deletedAt !== null) return { problem: `collection "${collection.name}" is deleted in Outline: remove the target, or restore the collection` };
  if (collection.archivedAt !== null) return { problem: `collection "${collection.name}" is archived in Outline: remove the target, or unarchive the collection` };
  return { found: collection };
}

// The one match, "several" when a name fits more than one, and undefined when it fits none.
function oneOf<T>(matches: readonly T[]): T | "several" | undefined {
  return matches.length > 1 ? "several" : matches[0];
}

function isNotFound(error: unknown): boolean {
  return error instanceof OutlineNotFoundError || error instanceof OutlineRequestError;
}

// Outline looks an id up by UUID, or by the urlId when the text is "<slug>-<urlId>".
function isIdentifier(ref: string): boolean {
  return UUID.test(ref) || SLUG_WITH_URL_ID.test(ref);
}

function flatten(nodes: readonly NavigationNode[]): NavigationNode[] {
  const flat: NavigationNode[] = [];
  const stack = [...nodes].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    flat.push(node);
    for (let index = node.children.length - 1; index >= 0; index--) {
      const child = node.children[index];
      if (child !== undefined) stack.push(child);
    }
  }
  return flat;
}

function urlIdOf(url: string): string {
  const last = url.slice(url.lastIndexOf("/") + 1);
  const dash = last.lastIndexOf("-");
  return dash === -1 ? last : last.slice(dash + 1);
}
