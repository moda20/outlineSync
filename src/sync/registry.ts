import type { Store } from "../store/store";
import { inspectFile } from "./files";
import { pathKey } from "./naming";

type Records = Pick<Store, "getDocument" | "listDocuments">;

// Which document owns which file name, compared without regard to case: two names that differ
// only by case are one file on macOS and Windows.
export class PathRegistry {
  private readonly store: Records;
  private readonly resolveFile: (relative: string) => string;
  private readonly owners = new Map<string, string>();

  constructor(store: Records, resolveFile: (relative: string) => string) {
    this.store = store;
    this.resolveFile = resolveFile;
    for (const record of store.listDocuments()) this.owners.set(pathKey(record.localPath), record.id);
  }

  owner(path: string): string | undefined {
    return this.owners.get(pathKey(path));
  }

  // The live document, other than the given one, that owns a path.
  holder(path: string, documentId: string): string | undefined {
    const owner = this.owner(path);
    return owner !== undefined && owner !== documentId && this.isLive(owner) ? owner : undefined;
  }

  // A path from the config is reserved for its document, unless a live document already owns it.
  reserve(path: string, documentId: string): void {
    if (this.holder(path, documentId) === undefined) this.owners.set(pathKey(path), documentId);
  }

  claim(path: string, documentId: string, previous: string | undefined): void {
    if (previous !== undefined && this.owner(previous) === documentId) this.owners.delete(pathKey(previous));
    this.owners.set(pathKey(path), documentId);
  }

  release(path: string, documentId: string): void {
    if (this.owner(path) === documentId) this.owners.delete(pathKey(path));
  }

  // A name is taken by another live document, or by the kept copy of a deleted one still on disk.
  freeFor(path: string, documentId: string): boolean {
    const key = pathKey(path);
    const owner = this.owners.get(key);
    if (owner === undefined || owner === documentId) return true;
    const record = this.store.getDocument(owner);
    if (record === undefined || record.deletedAt === null) return false;
    if (inspectFile(this.resolveFile(record.localPath)).kind !== "missing") return false;
    this.owners.delete(key);
    return true;
  }

  private isLive(documentId: string): boolean {
    return this.store.getDocument(documentId)?.deletedAt === null;
  }
}
