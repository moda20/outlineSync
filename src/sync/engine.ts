import type { Logger } from "pino";
import path from "node:path";
import type { Config } from "../config/schema";
import { OutlineNotFoundError, OutlineRequestError } from "../outline/errors";
import type { Document } from "../outline/types";
import type { WebhookEnvelope } from "../server/payload";
import type { WebhookHandler } from "../server/server";
import type { DocumentRecord, EventRecord, Store } from "../store/store";
import { RECENTLY_WRITTEN_MS } from "./absence";
import { LinkedDirectoryError, SyncError, UnsafePathError } from "./errors";
import { isActedOn, isDebouncedEvent, isPermanentDeletion, isRemovalEvent, payloadCollection, payloadDocument } from "./events";
import { atomicWrite, dirInside, fileInside, inspectFile, removeDirIfEmpty, removeFile, renameEntry, resolveSyncRoot, sha256 } from "./files";
import {
  baseOf,
  COLLISION_HASH_LENGTHS,
  collisionFile,
  documentFile,
  fileMatchesTitle,
  joinRelative,
  parentOf,
  pathKey,
  sanitizeTitle,
} from "./naming";
import {
  emptyCounts,
  type EventOutcome,
  type RemoveOutcome,
  type RemoveResult,
  type RunReport,
  type TargetReport,
  type WriteResult,
} from "./report";
import { reconcileTarget, type Reconciler } from "./reconcile";
import { PathRegistry } from "./registry";
import {
  describeTarget,
  locateDocument,
  type CollectionTargetState,
  type DocumentTargetState,
  type OutlineReader,
  type ResolvedTarget,
} from "./resolve";

export interface Scheduler {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface EngineOptions {
  readonly rootDir: string;
  readonly store: Store;
  readonly client: OutlineReader;
  readonly logger: Logger;
  readonly targets: readonly ResolvedTarget[];
  readonly sync: Config["sync"];
  readonly scheduler?: Scheduler | undefined;
  readonly now?: (() => Date) | undefined;
  readonly onRunFinished?: ((report: RunReport) => void) | undefined;
}

interface EventResult {
  readonly outcome: EventOutcome | "pending";
  readonly documentId: string | undefined;
  readonly collectionId: string | undefined;
  readonly error: string | undefined;
}

interface Outcome {
  id: string;
  event: string;
  documentId: string | undefined;
  collectionId: string | undefined;
  outcome: string;
  error: string | null;
}

interface PendingDelivery {
  readonly envelope: WebhookEnvelope;
  readonly documentId: string | undefined;
  readonly collectionId: string | undefined;
  handle: unknown;
}

interface PendingPass {
  readonly targets: readonly ResolvedTarget[];
  readonly trigger: string;
  handle: unknown;
}

interface WriteAttempt {
  readonly document: Document;
  readonly path: string;
  readonly file: string;
  readonly content: string;
  readonly hash: string;
  readonly stored: DocumentRecord | undefined;
}

type Timer = ReturnType<typeof setTimeout>;
const SYSTEM_SCHEDULER: Scheduler = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as Timer),
  setInterval: (callback, ms) => setInterval(callback, ms),
  clearInterval: (handle) => clearInterval(handle as Timer),
};
const LINE_BREAKS = /[\r\n\u0085\u2028\u2029]+/gu;
// Each waiting change keeps its whole delivery, a document's text included.
const MAX_PENDING_DELIVERIES = 2000;
// What a webhook changed since the last pass. A sender that holds the webhook secret can send
// events for any id, so the list gives up its oldest entries past this size.
const MAX_TRACKED_CHANGES = 10_000;

export class SyncEngine implements Reconciler {
  readonly handler: WebhookHandler;

  private readonly rootDir: string;
  private readonly store: Store;
  private readonly client: OutlineReader;
  private readonly logger: Logger;
  private readonly targets: readonly ResolvedTarget[];
  private readonly includeHeading: boolean;
  private readonly propagate: boolean;
  private readonly skipConflicts: boolean;
  private readonly debounceMs: number;
  private readonly intervalSeconds: number;
  private readonly scheduler: Scheduler;
  private readonly clock: () => Date;
  private readonly onRunFinished: ((report: RunReport) => void) | undefined;
  private readonly registry: PathRegistry;
  private readonly collectionIds = new Set<string>();
  private readonly collectionTargets = new Map<string, CollectionTargetState>();
  private readonly documentTargets = new Map<string, DocumentTargetState>();
  private readonly deliveries = new Map<string, PendingDelivery>();
  private readonly passes = new Map<string, PendingPass>();
  private readonly work = new Set<Promise<void>>();
  // What a webhook changed, with the counter value at the time. A pass that started earlier holds
  // an older view of these and leaves them alone.
  private readonly touchedDocuments = new Map<string, number>();
  private readonly touchedCollections = new Map<string, number>();
  private sequence = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private interval: unknown;
  private draining = false;
  private stopped = false;

  constructor(options: EngineOptions) {
    this.rootDir = resolveSyncRoot(options.rootDir);
    this.store = options.store;
    this.client = options.client;
    this.logger = options.logger;
    this.targets = options.targets;
    this.includeHeading = options.sync.includeTitleHeading;
    this.propagate = options.sync.deletion.propagate;
    this.skipConflicts = options.sync.conflict.mode === "skip";
    this.debounceMs = options.sync.debounceMs;
    this.intervalSeconds = options.sync.reconcileIntervalSeconds;
    this.scheduler = options.scheduler ?? SYSTEM_SCHEDULER;
    this.clock = options.now ?? (() => new Date());
    this.onRunFinished = options.onRunFinished;
    this.registry = new PathRegistry(options.store, (relative) => this.resolveFile(relative));
    for (const target of options.targets) {
      this.collectionIds.add(target.collection.id);
      if (target.kind === "collection") this.collectionTargets.set(target.collection.id, target);
      else this.remember(target);
    }
    this.handler = (envelope) => this.process(envelope, false);
  }

  start(): void {
    if (this.intervalSeconds === 0) return;
    this.interval = this.scheduler.setInterval(() => void this.reconcileAll("interval"), this.intervalSeconds * 1000);
  }

  reconcileAll(trigger: string): Promise<RunReport> {
    return this.pass(trigger, this.targets);
  }

  async shutdown(graceMs: number): Promise<void> {
    this.draining = true;
    if (this.interval !== undefined) {
      this.scheduler.clearInterval(this.interval);
      this.interval = undefined;
    }
    for (const [collectionId, pending] of [...this.passes]) {
      this.passes.delete(collectionId);
      this.scheduler.clearTimeout(pending.handle);
      this.launch(() => this.pass(pending.trigger, pending.targets).then(() => undefined));
    }
    for (const [documentId, delivery] of [...this.deliveries]) {
      this.deliveries.delete(documentId);
      this.scheduler.clearTimeout(delivery.handle);
      this.launch(() => this.process(delivery.envelope, true));
    }
    let deadline: unknown;
    const timeIsUp = new Promise<void>((resolve) => {
      deadline = this.scheduler.setTimeout(resolve, graceMs);
    });
    try {
      await Promise.race([Promise.allSettled([...this.work, this.queue]), timeIsUp]);
    } finally {
      this.scheduler.clearTimeout(deadline);
      this.stopped = true;
    }
  }

  apply(document: Document, target: ResolvedTarget): WriteResult {
    const stored = this.store.getDocument(document.id);
    // A deleted document keeps its last revision, so nothing with that revision or an older one comes back.
    if (stored !== undefined && (stored.revision > document.revision || (stored.deletedAt !== null && stored.revision === document.revision))) {
      this.logger.debug({ documentId: document.id, revision: document.revision, synced: stored.revision }, "document left as it is: its revision is not newer than the one already synced");
      return { outcome: "stale", path: stored.localPath, renamedFrom: undefined };
    }
    const path = target.kind === "document" && target.path !== undefined ? target.path : this.choosePath(document, target.dir);
    const file = this.resolveFile(path);
    const other = this.registry.holder(path, document.id) ?? this.store.getDocumentByPath(path)?.id;
    if (other !== undefined && other !== document.id) {
      throw new SyncError(`${JSON.stringify(path)} already belongs to another synced document (${other}); give this target a path of its own`);
    }
    const content = render(document, this.includeHeading);
    return this.write({ document, path, file, content, hash: sha256(content), stored });
  }

  removeStored(documentId: string, permanent: boolean = false): RemoveResult {
    const stored = this.store.getDocument(documentId);
    if (stored === undefined) return { outcome: "unknown", path: undefined };
    const file = this.resolveFile(stored.localPath);
    const disk = inspectFile(file);
    let outcome: RemoveOutcome;
    if (disk.kind === "missing") outcome = "missing";
    else if (!this.propagate) {
      outcome = "kept";
      this.logger.info({ path: stored.localPath, documentId }, "local file kept: the document is gone from Outline and deletion.propagate is false");
    } else if (this.skipConflicts && !(disk.kind === "content" && disk.hash === stored.contentHash)) {
      outcome = "skipped";
      this.logger.warn({ path: stored.localPath, documentId }, "local file kept: it changed locally, so it is not deleted while conflict.mode is skip");
    } else {
      removeFile(file);
      outcome = "removed";
      this.sweep(parentOf(stored.localPath));
      this.logger.debug({ path: stored.localPath, documentId }, "local file removed");
    }
    if (permanent && (outcome === "removed" || outcome === "missing")) {
      // Only a file that is really gone lets go of its record; a kept copy stays known.
      this.store.deleteDocument(documentId);
      this.registry.release(stored.localPath, documentId);
    } else if (stored.deletedAt === null) this.store.markDeleted(documentId, this.now());
    return { outcome, path: stored.localPath };
  }

  coverage(document: Document): ResolvedTarget | undefined {
    const collectionId = document.collectionId;
    if (collectionId === null) return undefined;
    const explicit = this.documentTargets.get(document.id);
    if (explicit !== undefined && explicit.collection.id === collectionId) return explicit;
    return this.collectionTargets.get(collectionId);
  }

  activeDocuments(collectionId: string): readonly DocumentRecord[] {
    return this.store.listDocuments(collectionId).filter((record) => record.deletedAt === null);
  }

  async locate(target: DocumentTargetState): Promise<{ readonly id: string; readonly title: string } | undefined> {
    if (target.documentId !== undefined) return { id: target.documentId, title: target.documentTitle ?? target.ref };
    const found = await locateDocument(this.client, target);
    if (found === undefined) return undefined;
    target.documentId = found.id;
    target.documentTitle = found.title;
    this.remember(target);
    // Found by its reference at last: the next start finds it by its id, whatever it is called then.
    this.store.bindTarget({ key: target.key, kind: "document", collectionRef: target.collectionRef, documentRef: target.ref, collectionId: target.collection.id, documentId: found.id });
    return found;
  }

  changedSince(documentId: string, collectionId: string, sequence: number): boolean {
    return (this.touchedDocuments.get(documentId) ?? 0) > sequence || (this.touchedCollections.get(collectionId) ?? 0) > sequence;
  }

  recentlyWritten(documentId: string): boolean {
    const stored = this.store.getDocument(documentId);
    return stored !== undefined && Date.parse(this.now()) - Date.parse(stored.lastSyncedAt) < RECENTLY_WRITTEN_MS;
  }

  get trackedChanges(): number {
    return this.touchedDocuments.size + this.touchedCollections.size;
  }

  private write(attempt: WriteAttempt): WriteResult {
    const { document, path, file, content, hash, stored } = attempt;
    if (document.collectionId === null) throw new SyncError(`document ${document.id} belongs to no collection`);
    const key = pathKey(path);
    // ours: this document was the last writer of this file, whatever the case of its name.
    const ours = stored !== undefined && pathKey(stored.localPath) === key ? stored : undefined;
    const disk = inspectFile(file);
    const identical = disk.kind === "content" && disk.hash === hash;
    const current = ours !== undefined && ours.contentHash === hash && ours.revision === document.revision;
    if (identical && current && ours?.deletedAt === null) {
      this.registry.claim(path, document.id, undefined);
      return { outcome: "unchanged", path, renamedFrom: undefined };
    }
    const unmodified = disk.kind === "content" && ours !== undefined && ours.contentHash === disk.hash;
    if (!identical && disk.kind !== "missing" && !unmodified && this.skipConflicts) {
      this.logger.warn({ path, documentId: document.id }, "document not written: the local file changed after the last sync and conflict.mode is skip");
      return { outcome: "skipped", path, renamedFrom: undefined };
    }
    const previous = stored === undefined || pathKey(stored.localPath) === key ? undefined : stored.localPath;
    const oldOwner = previous === undefined ? undefined : this.registry.owner(previous);
    // The same file under another case: the entry is renamed, or the disk would keep showing the old title.
    if (stored !== undefined && previous === undefined && stored.localPath !== path) renameEntry(this.resolveFile(stored.localPath), file);
    if (!identical) atomicWrite(file, content);
    this.store.upsertDocument({
      id: document.id,
      collectionId: document.collectionId,
      urlId: document.urlId,
      title: document.title,
      localPath: path,
      contentHash: hash,
      revision: document.revision,
      updatedAt: document.updatedAt,
      deletedAt: null,
      lastSyncedAt: this.now(),
    });
    this.registry.claim(path, document.id, previous);
    // Only a document that changed its path leaves an earlier copy behind.
    const renamedFrom = previous === undefined ? undefined : this.retirePrevious(stored, oldOwner !== undefined && oldOwner !== document.id);
    if (!identical) this.logger.debug({ path, renamedFrom, documentId: document.id }, "document written");
    return { outcome: identical ? "unchanged" : "written", path, renamedFrom };
  }

  private async process(envelope: WebhookEnvelope, immediate: boolean): Promise<void> {
    if (this.stopped) return;
    const outcome: Outcome = { id: envelope.id, event: envelope.event, documentId: undefined, collectionId: undefined, outcome: "ignored", error: null };
    try {
      const result = isActedOn(envelope.event)
        ? await this.onDocument(envelope, immediate)
        : envelope.event.startsWith("collections.")
          ? await this.onCollection(envelope)
          : undefined;
      if (result?.outcome === "pending") return;
      if (result === undefined) {
        this.logger.debug({ eventId: envelope.id, event: envelope.event }, "webhook event ignored: the app does not act on this event");
      } else {
        outcome.outcome = result.outcome;
        outcome.documentId = result.documentId;
        outcome.collectionId = result.collectionId;
        outcome.error = result.error ?? null;
      }
    } catch (error) {
      outcome.outcome = "failed";
      outcome.error = failureMessage(error);
      this.reportFailure(error, { eventId: envelope.id, event: envelope.event }, "webhook event failed");
    }
    this.record(outcome);
  }

  private async onDocument(envelope: WebhookEnvelope, immediate: boolean): Promise<EventResult | undefined> {
    const event = envelope.event;
    const documentId = envelope.payload.id;
    const stored = this.store.getDocument(documentId);
    const model = payloadDocument(envelope);
    let document = model;
    let collectionId: string | undefined = model?.collectionId ?? stored?.collectionId;
    let removal = envelope.payload.model === null || isRemovalEvent(event, model);
    if (!removal && document === undefined && !immediate && isDebouncedEvent(event)) {
      // What the payload lacks is fetched once, when the quiet period ends, not for every change in the burst.
      this.touch(documentId);
      return this.debounce(envelope, documentId, collectionId);
    }
    if (!removal && document === undefined) {
      const outOfScope = collectionId !== undefined && !this.collectionIds.has(collectionId) && (stored === undefined || stored.deletedAt !== null);
      if (outOfScope) return undefined;
      try {
        document = await this.client.documentsInfo(documentId);
      } catch (error) {
        // A 400 says the id is not one Outline knows how to look up: there is no such document either.
        if (!(error instanceof OutlineNotFoundError || error instanceof OutlineRequestError)) throw error;
      }
      if (document === undefined) removal = true;
      else {
        collectionId = document.collectionId ?? undefined;
        removal = document.deletedAt !== null || document.archivedAt !== null;
      }
    }
    if (removal || document === undefined) return this.remove(documentId, event, collectionId, model ?? document, stored);
    const target = this.coverage(document);
    if (target === undefined) {
      // It left every target, typically for a collection that is not synced: its local copy goes with it.
      if (stored !== undefined && stored.deletedAt === null) return this.remove(documentId, event, collectionId, document, stored);
      return undefined;
    }
    this.touch(documentId);
    if (isDebouncedEvent(event) && !immediate) return this.debounce(envelope, documentId, collectionId);
    const known = this.store.getDocument(documentId);
    if (known !== undefined && document.revision <= known.revision) {
      this.logger.debug({ documentId, event, revision: document.revision, synced: known.revision }, "webhook event dropped: the revision is not newer than the one already synced");
      return { outcome: "stale", documentId, collectionId, error: undefined };
    }
    const result = this.apply(document, target);
    return { outcome: result.outcome, documentId, collectionId, error: undefined };
  }

  private remove(documentId: string, event: string, collectionId: string | undefined, model: Document | undefined, stored: DocumentRecord | undefined): EventResult | undefined {
    // Noted even for a document the app does not know: a pass that is reading its listing may be about to write it.
    this.touch(documentId);
    this.cancelPending(documentId, event);
    if (stored === undefined && (collectionId === undefined || !this.collectionIds.has(collectionId))) return undefined;
    const result = this.removeStored(documentId, isPermanentDeletion(event));
    if (model !== undefined) {
      const after = this.store.getDocument(model.id);
      if (after !== undefined && model.revision > after.revision) {
        this.store.upsertDocument({ ...after, urlId: after.urlId ?? model.urlId, title: model.title, revision: model.revision });
      }
    }
    return { outcome: result.outcome, documentId, collectionId, error: undefined };
  }

  private async onCollection(envelope: WebhookEnvelope): Promise<EventResult | undefined> {
    const event = envelope.event;
    const collectionId = envelope.payload.id;
    const targets = this.targets.filter((target) => target.collection.id === collectionId);
    if (targets.length === 0) return undefined;
    let model = payloadCollection(envelope);
    if (model === undefined && event !== "collections.delete") {
      try {
        model = await this.client.collectionsInfo(collectionId);
      } catch (error) {
        if (!(error instanceof OutlineNotFoundError)) throw error;
      }
    }
    if (model === undefined || event === "collections.delete" || event === "collections.archive" || model.deletedAt !== null || model.archivedAt !== null) {
      return this.removeCollection(collectionId, event === "collections.delete");
    }
    this.touchCollection(collectionId);
    // A folder named after the collection follows a rename; a path given in the config stays.
    const folder = this.collectionTargets.get(collectionId);
    if (folder !== undefined && !folder.fixedDir) folder.dir = sanitizeTitle(model.name);
    for (const target of targets) {
      target.collection = model;
      if (target.kind === "document" || !target.fixedDir) target.dir = folder === undefined ? sanitizeTitle(model.name) : folder.dir;
    }
    if (!this.scheduleReconcile(collectionId, targets, `webhook:${event}`)) return undefined;
    this.logger.info({ collectionId, event }, "collection changed in Outline: its targets are synced again");
    return { outcome: "triggered", documentId: undefined, collectionId, error: undefined };
  }

  private removeCollection(collectionId: string, permanent: boolean): EventResult {
    this.touchCollection(collectionId);
    let removed = 0;
    let kept = 0;
    const errors: string[] = [];
    for (const stored of this.store.listDocuments(collectionId)) {
      if (stored.deletedAt !== null && !this.propagate) continue;
      try {
        if (this.removeStored(stored.id, permanent).outcome === "removed") removed += 1;
        else kept += 1;
      } catch (error) {
        errors.push(failureMessage(error));
      }
    }
    const folder = this.collectionTargets.get(collectionId);
    if (this.propagate && folder !== undefined) this.sweep(folder.dir);
    this.logger.info({ collectionId, removed, kept, errors: errors.length }, permanent ? "collection deleted in Outline: its local copies were handled" : "collection archived in Outline: its local copies were handled");
    return { outcome: this.propagate ? "removed" : "kept", documentId: undefined, collectionId, error: errors.length === 0 ? undefined : errors.join("; ") };
  }

  private scheduleReconcile(collectionId: string, targets: readonly ResolvedTarget[], trigger: string): boolean {
    if (this.draining) return false;
    const previous = this.passes.get(collectionId);
    if (previous !== undefined) this.scheduler.clearTimeout(previous.handle);
    const pending: PendingPass = { targets, trigger, handle: undefined };
    pending.handle = this.scheduler.setTimeout(() => {
      this.passes.delete(collectionId);
      this.launch(() => this.pass(trigger, targets).then(() => undefined));
    }, this.debounceMs);
    this.passes.set(collectionId, pending);
    return true;
  }

  private debounce(envelope: WebhookEnvelope, documentId: string, collectionId: string | undefined): EventResult {
    const previous = this.deliveries.get(documentId);
    // More documents changed in one quiet period than are worth holding on to: this one is handled now.
    if (previous === undefined && this.deliveries.size >= MAX_PENDING_DELIVERIES) {
      this.launch(() => this.process(envelope, true));
      return { outcome: "pending", documentId, collectionId, error: undefined };
    }
    if (previous !== undefined) {
      this.scheduler.clearTimeout(previous.handle);
      this.record({ id: previous.envelope.id, event: previous.envelope.event, documentId, collectionId: previous.collectionId, outcome: "superseded", error: "a newer change to the same document arrived" });
    }
    const pending: PendingDelivery = { envelope, documentId, collectionId, handle: undefined };
    pending.handle = this.scheduler.setTimeout(() => {
      this.deliveries.delete(documentId);
      this.launch(() => this.process(envelope, true));
    }, this.debounceMs);
    this.deliveries.set(documentId, pending);
    return { outcome: "pending", documentId, collectionId, error: undefined };
  }

  private cancelPending(documentId: string, event: string): void {
    const pending = this.deliveries.get(documentId);
    if (pending === undefined) return;
    this.deliveries.delete(documentId);
    this.scheduler.clearTimeout(pending.handle);
    this.record({ id: pending.envelope.id, event: pending.envelope.event, documentId, collectionId: pending.collectionId, outcome: "superseded", error: `superseded by ${event}` });
  }

  private choosePath(document: Document, dir: string): string {
    const stored = this.store.getDocument(document.id);
    // A document keeps the name it was given, so names do not change from one run to the next.
    if (stored !== undefined && stored.deletedAt === null && parentOf(stored.localPath) === dir && fileMatchesTitle(baseOf(stored.localPath), document.title, document.id)) {
      return stored.localPath;
    }
    const plain = joinRelative(dir, documentFile(document.title));
    if (this.registry.freeFor(plain, document.id)) return plain;
    for (const length of COLLISION_HASH_LENGTHS) {
      const candidate = joinRelative(dir, collisionFile(document.title, document.id, length));
      if (this.registry.freeFor(candidate, document.id)) return candidate;
    }
    throw new SyncError(`every file name derived from the title of document ${document.id} is taken`);
  }

  private retirePrevious(stored: DocumentRecord | undefined, oldTaken: boolean): string | undefined {
    if (stored === undefined) return undefined;
    const previous = this.resolveFile(stored.localPath);
    if (oldTaken) return stored.localPath;
    const disk = inspectFile(previous);
    if (disk.kind === "missing") return stored.localPath;
    if (this.skipConflicts && !(disk.kind === "content" && disk.hash === stored.contentHash)) {
      this.logger.warn({ path: stored.localPath, documentId: stored.id }, "earlier copy kept: it changed locally and conflict.mode is skip");
      return stored.localPath;
    }
    removeFile(previous);
    this.sweep(parentOf(stored.localPath));
    return stored.localPath;
  }

  private remember(target: DocumentTargetState): void {
    if (target.documentId === undefined) return;
    this.documentTargets.set(target.documentId, target);
    if (target.path !== undefined) this.registry.reserve(target.path, target.documentId);
  }

  private touch(documentId: string): void {
    note(this.touchedDocuments, documentId, ++this.sequence);
  }

  private touchCollection(collectionId: string): void {
    note(this.touchedCollections, collectionId, ++this.sequence);
  }

  private launch(work: () => Promise<void>): void {
    const running = work()
      .catch((error: unknown) => this.reportFailure(error, {}, "background sync work failed"))
      .finally(() => {
        this.work.delete(running);
      });
    this.work.add(running);
  }

  private pass(trigger: string, targets: readonly ResolvedTarget[]): Promise<RunReport> {
    const run = this.queue.catch(() => undefined).then(() => this.execute(trigger, targets));
    this.queue = run;
    void run.catch((error: unknown) => this.reportFailure(error, { trigger }, "sync pass could not run"));
    return run;
  }

  private async execute(trigger: string, targets: readonly ResolvedTarget[]): Promise<RunReport> {
    const since = this.sequence;
    const startedAt = this.now();
    const run = this.store.beginSyncRun(trigger);
    const reports: TargetReport[] = [];
    for (const target of targets) {
      const counts = await reconcileTarget(this.client, target, this, since).catch((error: unknown) => {
        const failed = emptyCounts();
        failed.errors.push(failureMessage(error));
        this.reportFailure(error, { target: describeTarget(target) }, "target could not be synced");
        return failed;
      });
      for (const message of counts.errors) this.logger.warn({ target: describeTarget(target), message }, "document could not be synced");
      for (const note of counts.notes) this.logger.warn({ target: describeTarget(target), note }, "local file kept: Outline has not confirmed that the document is gone");
      reports.push({ target, ...counts });
    }
    const docsWritten = reports.reduce((sum, report) => sum + report.written, 0);
    const docsDeleted = reports.reduce((sum, report) => sum + report.deleted, 0);
    const errors = reports.reduce((sum, report) => sum + report.errors.length, 0);
    this.store.finishSyncRun(run, { docsWritten, docsDeleted, errors });
    this.touchedDocuments.clear();
    this.touchedCollections.clear();
    const finishedAt = this.now();
    const report: RunReport = { trigger, startedAt, finishedAt, docsWritten, docsDeleted, errors, targets: reports };
    this.logger.info({ trigger, docsWritten, docsDeleted, errors, durationMs: Date.parse(finishedAt) - Date.parse(startedAt) }, errors === 0 ? "sync finished" : "sync finished with errors");
    if (this.onRunFinished !== undefined) {
      try {
        this.onRunFinished(report);
      } catch (error) {
        this.reportFailure(error, { trigger }, "the result of the last sync could not be recorded");
      }
    }
    return report;
  }

  private sweep(dir: string): void {
    if (dir === "" || dir === ".") return;
    try {
      const folder = dirInside(this.rootDir, dir);
      // A collection can write straight into the sync folder, which is not that collection's to remove.
      if (folder !== path.resolve(this.rootDir)) removeDirIfEmpty(folder);
    } catch (error) {
      if (!(error instanceof UnsafePathError)) throw error;
    }
  }

  private resolveFile(relative: string): string {
    try {
      return fileInside(this.rootDir, relative);
    } catch (error) {
      if (error instanceof LinkedDirectoryError) throw new SyncError(`refusing to touch ${JSON.stringify(relative)}: ${error.message}`, { cause: error });
      if (!(error instanceof UnsafePathError)) throw error;
      throw new SyncError(`refusing to touch ${JSON.stringify(relative)}: it is not a file inside the sync root`, { cause: error });
    }
  }

  private record(outcome: Outcome): void {
    if (this.stopped) return;
    const record: EventRecord = {
      id: outcome.id,
      event: outcome.event,
      documentId: outcome.documentId ?? null,
      collectionId: outcome.collectionId ?? null,
      receivedAt: this.now(),
      outcome: outcome.outcome,
      error: outcome.error,
    };
    try {
      this.store.recordEvent(record);
    } catch (error) {
      if (!this.stopped) throw error;
    }
  }

  private reportFailure(error: unknown, context: Record<string, unknown>, message: string): void {
    if (this.stopped) {
      this.logger.debug({ err: error, ...context }, `${message} (while stopping)`);
      return;
    }
    this.logger.error({ err: error, ...context }, message);
  }

  private now(): string {
    return this.clock().toISOString();
  }
}

function render(document: Document, includeHeading: boolean): string {
  if (!includeHeading) return document.text;
  return `# ${document.title.replace(LINE_BREAKS, " ")}\n\n${document.text}`;
}

function note(map: Map<string, number>, key: string, sequence: number): void {
  map.set(key, sequence);
  if (map.size <= MAX_TRACKED_CHANGES) return;
  const oldest = map.keys().next();
  if (oldest.done !== true) map.delete(oldest.value);
}

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
