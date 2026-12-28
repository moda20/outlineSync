import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { createContext } from "../../src/app/context";
import { loadConfig } from "../../src/config/loader";
import type { Config } from "../../src/config/schema";
import type { SyncTarget } from "../../src/sync/resolve";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, outlineSignature, useCleanSecrets, useTempDirs, waitFor, writeConfig } from "../helpers";
import { collection, document, uuid, type ApiDocument, type OutlineState } from "../fixtures/outline-api";
import { createRig, delivery, settled, useRigs, type Rig } from "../fixtures/sync-rig";

const PERSONAL = collection(1, "Personal");
const WORK = collection(2, "Work");
const OTHER = collection(3, "Other");
const DELETED_AT = "2026-12-24T09:58:00.000Z";
const agents = (): ApiDocument => document(1, "Agents", PERSONAL.id, "agent body");
const guide = (): ApiDocument => document(2, "Onboarding guide", PERSONAL.id, "welcome");
const runbook = (): ApiDocument => document(3, "Runbook", WORK.id, "steps");
const scratch = (): ApiDocument => document(4, "Scratch", OTHER.id, "elsewhere");
const state = (): OutlineState => ({ collections: [PERSONAL, WORK, OTHER], documents: [agents(), guide(), runbook(), scratch()] });

const whole = (ref: string, file?: string): SyncTarget => ({ kind: "collection", collection: ref, ...(file === undefined ? {} : { path: file }) });
const AGENTS_FILE = "Personal/Agents.md";
const first = "# Agents\n\nagent body";

interface EventRow {
  readonly event: string;
  readonly outcome: string | null;
  readonly error: string | null;
}

const outcomes = (r: Rig): Array<[string, string | null]> =>
  r.query<EventRow>("SELECT event, outcome FROM webhook_events ORDER BY rowid").map((row) => [row.event, row.outcome]);
const errors = (r: Rig): Array<string | null> => r.query<EventRow>("SELECT error FROM webhook_events ORDER BY rowid").map((row) => row.error);

// Brings the documents of the targets in, then forgets which calls that took.
async function started(r: Rig, targets: readonly SyncTarget[], propagate = false) {
  r.settings.deletion.propagate = propagate;
  const resolved = await r.resolve(targets);
  const engine = r.engine(resolved);
  await engine.reconcileAll("startup");
  r.api.calls.length = 0;
  return { engine, resolved };
}

// Lets the quiet period end and the work it starts finish.
async function quietPeriodOver(r: Rig): Promise<void> {
  r.scheduler.advance(1500);
  await settled();
}

async function signedPost(port: number, envelope: ReturnType<typeof delivery>, secret = FAKE_SECRET): Promise<Response> {
  const body = JSON.stringify(envelope);
  return fetch(`http://127.0.0.1:${port}/webhook`, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", "outline-signature": outlineSignature(body, secret) },
  });
}

function configFor(r: Rig): Config {
  const loaded = loadConfig({ configPath: writeConfig(r.dir, MINIMAL_YAML), env: ENV_WITH_SECRETS, runtime: { ...MAC, home: r.dir }, cwd: r.dir });
  return {
    ...loaded.config,
    server: { ...loaded.config.server, port: 0 },
    sync: { ...loaded.config.sync, rootDir: r.root },
    storage: { sqlitePath: r.store.path },
    log: { ...loaded.config.log, dir: path.join(r.dir, "log") },
  };
}

describe("SyncEngine: document events", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  useCleanSecrets();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("events"), given);
    rigs.push(created);
    return created;
  };

  test("an update that carries the whole document is written after the quiet period, without a call to Outline", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);

    await engine.handler(delivery("documents.update", { ...agents(), text: "second", revision: 2 }));
    expect(r.read(AGENTS_FILE)).toBe(first);
    r.scheduler.advance(1499);
    await settled();
    expect(r.read(AGENTS_FILE)).toBe(first);

    await quietPeriodOver(r);
    expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nsecond");
    expect(r.api.calls).toEqual([]);
    expect(outcomes(r)).toEqual([["documents.update", "written"]]);
    expect(r.store.getDocument(agents().id)).toMatchObject({ revision: 2, contentHash: createHash("sha256").update("# Agents\n\nsecond").digest("hex") });
  });

  test("several updates inside one quiet period end in one write of the last; the others are recorded as superseded", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);

    await engine.handler(delivery("documents.update", { ...agents(), text: "second", revision: 2 }));
    await engine.handler(delivery("documents.update", { ...agents(), text: "third", revision: 3 }));
    await engine.handler(delivery("documents.title_change", { ...agents(), text: "fourth", revision: 4 }));
    expect(r.scheduler.pending).toBe(1);
    expect(r.read(AGENTS_FILE)).toBe(first);

    await quietPeriodOver(r);
    expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nfourth");
    expect(r.store.getDocument(agents().id)?.revision).toBe(4);
    expect(r.scheduler.pending).toBe(0);
    expect(outcomes(r)).toEqual([
      ["documents.update", "superseded"],
      ["documents.update", "superseded"],
      ["documents.title_change", "written"],
    ]);
    expect(r.store.eventCounts()).toEqual({ pending: 0, byOutcome: { superseded: 2, written: 1 } });
  });

  test("a title change moves the file and removes the old one", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("documents.title_change", { ...agents(), title: "Agent guide", revision: 2 }));
    await quietPeriodOver(r);
    expect(r.files()).toEqual(["Personal/Agent guide.md", "Personal/Onboarding guide.md"]);
    expect(r.read("Personal/Agent guide.md")).toBe("# Agent guide\n\nagent body");
    expect(r.store.getDocument(agents().id)).toMatchObject({ title: "Agent guide", localPath: "Personal/Agent guide.md" });
  });

  test("a title that changes only by case renames the file in place instead of deleting it", async () => {
    const r = rig({ collections: [PERSONAL], documents: [document(1, "notes", PERSONAL.id, "body")] });
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("documents.title_change", { ...r.api.documents[0]!, title: "Notes", revision: 2 }));
    await quietPeriodOver(r);
    expect(r.files()).toEqual(["Personal/Notes.md"]);
    expect(r.read("Personal/Notes.md")).toBe("# Notes\n\nbody");
    expect(r.store.getDocument(r.api.documents[0]!.id)?.localPath).toBe("Personal/Notes.md");
  });

  test("a payload that cannot be written as it is is replaced by one call to documents.info", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    r.api.documents = r.api.documents.map((item) => (item.id === agents().id ? { ...item, text: "from the API", revision: 2 } : item));

    await engine.handler(delivery("documents.update", { id: agents().id, title: "Agents" } as unknown as ApiDocument));
    await quietPeriodOver(r);
    expect(r.api.calls).toEqual(["documents.info"]);
    expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nfrom the API");
    expect(outcomes(r)).toEqual([["documents.update", "written"]]);
  });

  test("a payload whose id is not the id of the delivery is not trusted; Outline is asked about the delivery's id", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    const stranger = uuid(77, "b");
    await engine.handler(delivery("documents.publish", { ...agents(), text: "smuggled", revision: 9 }, stranger));
    expect(r.api.calls).toEqual(["documents.info"]);
    expect(r.read(AGENTS_FILE)).toBe(first);
    expect(outcomes(r)).toEqual([["documents.publish", "ignored"]]);
  });

  test("an event for a document outside every target is ignored without a call", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("documents.update", { ...scratch(), text: "changed", revision: 2 }));
    await engine.handler(delivery("documents.delete", null, scratch().id));
    await quietPeriodOver(r);
    expect(r.api.calls).toEqual([]);
    expect(r.files()).toEqual([AGENTS_FILE, "Personal/Onboarding guide.md"]);
    expect(outcomes(r)).toEqual([
      ["documents.update", "ignored"],
      ["documents.delete", "ignored"],
    ]);
  });

  test("an event the app does not act on is recorded as ignored, costs no call and changes nothing", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("users.signin", { id: "user-1" }));
    await engine.handler(delivery("documents.add_user", { id: "membership-1" }));
    await engine.handler(delivery("documents.unpublish", { ...agents(), revision: 2 }));
    expect(outcomes(r)).toEqual([
      ["users.signin", "ignored"],
      ["documents.add_user", "ignored"],
      ["documents.unpublish", "ignored"],
    ]);
    expect(r.api.calls).toEqual([]);
    expect(r.files()).toEqual([AGENTS_FILE, "Personal/Onboarding guide.md"]);
  });

  test("an event with a revision that is not newer than the synced one is dropped", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("documents.publish", { ...agents(), text: "older", revision: 0 }));
    await engine.handler(delivery("documents.publish", { ...agents(), text: "same revision", revision: 1 }));
    expect(r.read(AGENTS_FILE)).toBe(first);
    expect(outcomes(r)).toEqual([
      ["documents.publish", "stale"],
      ["documents.publish", "stale"],
    ]);
  });

  test("an update that is out of order cannot undo a newer one", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("documents.publish", { ...agents(), text: "newest", revision: 5 }));
    await engine.handler(delivery("documents.publish", { ...agents(), text: "older", revision: 4 }));
    expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nnewest");
    expect(r.store.getDocument(agents().id)?.revision).toBe(5);
  });
});

describe("SyncEngine: a document goes away", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("gone"), given);
    rigs.push(created);
    return created;
  };

  test("a deleted document loses its file only when deletions propagate; otherwise the file stays and is marked", async () => {
    const kept = rig();
    const quiet = await started(kept, [whole("Personal")]);
    await quiet.engine.handler(delivery("documents.delete", { ...agents(), deletedAt: DELETED_AT, revision: 2 }));
    expect(kept.read(AGENTS_FILE)).toBe(first);
    expect(kept.store.getDocument(agents().id)).toMatchObject({ deletedAt: expect.any(String), revision: 2 });
    expect(outcomes(kept)).toEqual([["documents.delete", "kept"]]);
    expect(kept.logLines().some((line) => line.msg === "local file kept: the document is gone from Outline and deletion.propagate is false")).toBe(true);

    const propagated = rig();
    const removing = await started(propagated, [whole("Personal")], true);
    await removing.engine.handler(delivery("documents.delete", { ...agents(), deletedAt: DELETED_AT, revision: 2 }));
    expect(propagated.files()).toEqual(["Personal/Onboarding guide.md"]);
    expect(propagated.store.getDocument(agents().id)).toMatchObject({ deletedAt: expect.any(String), localPath: AGENTS_FILE });
    expect(outcomes(propagated)).toEqual([["documents.delete", "removed"]]);
  });

  test("a permanent delete carries no document: the file is found through the stored path", async () => {
    const removed = rig();
    const removing = await started(removed, [whole("Personal")], true);
    await removing.engine.handler(delivery("documents.permanent_delete", null, agents().id));
    expect(removed.files()).toEqual(["Personal/Onboarding guide.md"]);
    expect(removed.store.getDocument(agents().id)).toBeUndefined();
    expect(outcomes(removed)).toEqual([["documents.permanent_delete", "removed"]]);

    const kept = rig();
    const quiet = await started(kept, [whole("Personal")]);
    await quiet.engine.handler(delivery("documents.permanent_delete", null, agents().id));
    expect(kept.read(AGENTS_FILE)).toBe(first);
    expect(kept.store.getDocument(agents().id)?.deletedAt).toEqual(expect.any(String));
    expect(outcomes(kept)).toEqual([["documents.permanent_delete", "kept"]]);
  });

  test("a model that is null on any event, or one that is deleted or archived, means the file goes", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")], true);
    await engine.handler(delivery("documents.update", null, agents().id));
    expect(r.exists(AGENTS_FILE)).toBe(false);
    await engine.handler(delivery("documents.publish", { ...agents(), revision: 3 }));
    expect(r.read(AGENTS_FILE)).toBe(first);
    await engine.handler(delivery("documents.update", { ...agents(), deletedAt: DELETED_AT, revision: 4 }));
    expect(r.exists(AGENTS_FILE)).toBe(false);
    await engine.handler(delivery("documents.publish", { ...agents(), archivedAt: DELETED_AT, revision: 5 }));
    expect(r.exists(AGENTS_FILE)).toBe(false);
  });

  test("removing the last document of a folder removes the folder; other files in it keep it", async () => {
    const alone = rig({ collections: [PERSONAL], documents: [agents()] });
    const single = await started(alone, [whole("Personal")], true);
    expect(alone.exists("Personal")).toBe(true);
    await single.engine.handler(delivery("documents.delete", { ...agents(), deletedAt: DELETED_AT, revision: 2 }));
    expect(alone.exists("Personal")).toBe(false);
    expect(alone.files()).toEqual([]);

    const shared = rig({ collections: [PERSONAL], documents: [agents()] });
    const withMine = await started(shared, [whole("Personal")], true);
    shared.api.documents.push(document(5, "Draft", PERSONAL.id, "draft"));
    await withMine.engine.handler(delivery("documents.publish", { ...shared.api.documents[1]!, revision: 1 }));
    await withMine.engine.handler(delivery("documents.delete", { ...agents(), deletedAt: DELETED_AT, revision: 2 }));
    expect(shared.files()).toEqual(["Personal/Draft.md"]);
    expect(shared.exists("Personal")).toBe(true);
  });

  test("a file edited by hand is not deleted by a deletion in skip mode", async () => {
    const r = rig();
    r.settings.conflict.mode = "skip";
    const { engine } = await started(r, [whole("Personal")], true);
    fs.writeFileSync(r.file(AGENTS_FILE), "edited by hand\n");
    await engine.handler(delivery("documents.delete", { ...agents(), deletedAt: DELETED_AT, revision: 2 }));
    expect(r.read(AGENTS_FILE)).toBe("edited by hand\n");
    expect(r.store.getDocument(agents().id)?.deletedAt).toEqual(expect.any(String));
    expect(outcomes(r)).toEqual([["documents.delete", "skipped"]]);
  });

  test("a deletion wins over an update that is still waiting", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")], true);
    await engine.handler(delivery("documents.update", { ...agents(), text: "too late", revision: 2 }));
    await engine.handler(delivery("documents.delete", { ...agents(), deletedAt: DELETED_AT, revision: 3 }));
    expect(r.scheduler.pending).toBe(0);
    r.scheduler.advance(60_000);
    await settled();
    expect(r.exists(AGENTS_FILE)).toBe(false);
    expect(outcomes(r)).toEqual([
      ["documents.update", "superseded"],
      ["documents.delete", "removed"],
    ]);
  });

  test("after a deletion a late event cannot bring the file back; a restore does", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")], true);
    await engine.handler(delivery("documents.delete", { ...agents(), deletedAt: DELETED_AT, revision: 2 }));
    await engine.handler(delivery("documents.publish", { ...agents(), revision: 2, text: "late" }));
    await engine.handler(delivery("documents.publish", { ...agents(), revision: 1, text: "later still" }));
    expect(r.exists(AGENTS_FILE)).toBe(false);
    expect(outcomes(r).slice(1)).toEqual([
      ["documents.publish", "stale"],
      ["documents.publish", "stale"],
    ]);

    await engine.handler(delivery("documents.restore", { ...agents(), revision: 3, text: "back" }));
    expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nback");
    expect(r.store.getDocument(agents().id)).toMatchObject({ deletedAt: null, revision: 3 });
  });

  test("an archived document loses its file and gets it back when it is unarchived", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")], true);
    await engine.handler(delivery("documents.archive", { ...agents(), archivedAt: DELETED_AT, revision: 2 }));
    expect(r.exists(AGENTS_FILE)).toBe(false);
    await engine.handler(delivery("documents.unarchive", { ...agents(), revision: 3, text: "again" }));
    expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nagain");
  });
});

describe("SyncEngine: a document moves", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("moving"), given);
    rigs.push(created);
    return created;
  };

  test("a document moved to another target collection is written there and removed here", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal"), whole("Work")], true);
    await engine.handler(delivery("documents.move", { ...agents(), collectionId: WORK.id, revision: 2 }));
    expect(r.files()).toEqual(["Personal/Onboarding guide.md", "Work/Agents.md", "Work/Runbook.md"]);
    expect(r.store.getDocument(agents().id)).toMatchObject({ collectionId: WORK.id, localPath: "Work/Agents.md" });
    expect(outcomes(r)).toEqual([["documents.move", "written"]]);
  });

  test("a move whose payload is unusable asks Outline where the document is now", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal"), whole("Work")], true);
    r.api.documents = r.api.documents.map((item) => (item.id === agents().id ? { ...item, collectionId: WORK.id, revision: 2 } : item));
    await engine.handler(delivery("documents.move", { id: agents().id } as unknown as ApiDocument));
    expect(r.api.calls).toEqual(["documents.info"]);
    expect(r.files()).toEqual(["Personal/Onboarding guide.md", "Work/Agents.md", "Work/Runbook.md"]);
  });

  test("a document moved to a collection that is not a target is removed, or kept and marked", async () => {
    const propagated = rig();
    const removing = await started(propagated, [whole("Personal")], true);
    await removing.engine.handler(delivery("documents.move", { ...agents(), collectionId: OTHER.id, revision: 2 }));
    expect(propagated.files()).toEqual(["Personal/Onboarding guide.md"]);

    const kept = rig();
    const quiet = await started(kept, [whole("Personal")]);
    await quiet.engine.handler(delivery("documents.move", { ...agents(), collectionId: OTHER.id, revision: 2 }));
    expect(kept.read(AGENTS_FILE)).toBe(first);
    expect(kept.store.getDocument(agents().id)?.deletedAt).toEqual(expect.any(String));
  });

  test("a move inside one collection changes nothing on disk", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")], true);
    await engine.handler(delivery("documents.move", { ...agents(), parentDocumentId: guide().id, revision: 2 }));
    expect(r.files()).toEqual([AGENTS_FILE, "Personal/Onboarding guide.md"]);
    expect(r.store.getDocument(agents().id)?.revision).toBe(2);
  });
});

describe("SyncEngine: collection events", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("collections"), given);
    rigs.push(created);
    return created;
  };

  test("a deleted collection loses its folder when deletions propagate, and the records are dropped", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal"), whole("Work")], true);
    await engine.handler(delivery("collections.delete", { ...PERSONAL, deletedAt: DELETED_AT }));
    expect(r.exists("Personal")).toBe(false);
    expect(r.files()).toEqual(["Work/Runbook.md"]);
    expect(r.store.getDocument(agents().id)).toBeUndefined();
    expect(r.store.getDocument(guide().id)).toBeUndefined();
    expect(r.store.getDocument(runbook().id)).toBeDefined();
    expect(outcomes(r)).toEqual([["collections.delete", "removed"]]);
  });

  test("a deleted collection with no model is handled the same way", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")], true);
    await engine.handler(delivery("collections.delete", null, PERSONAL.id));
    expect(r.files()).toEqual([]);
  });

  test("a deleted or archived collection keeps its files when deletions do not propagate", async () => {
    const deleted = rig();
    const quiet = await started(deleted, [whole("Personal")]);
    await quiet.engine.handler(delivery("collections.delete", { ...PERSONAL, deletedAt: DELETED_AT }));
    expect(deleted.files()).toEqual([AGENTS_FILE, "Personal/Onboarding guide.md"]);
    expect(deleted.store.getDocument(agents().id)?.deletedAt).toEqual(expect.any(String));
    expect(outcomes(deleted)).toEqual([["collections.delete", "kept"]]);

    const archived = rig();
    const quietToo = await started(archived, [whole("Personal")]);
    await quietToo.engine.handler(delivery("collections.archive", { ...PERSONAL, archivedAt: DELETED_AT }));
    expect(archived.files()).toEqual([AGENTS_FILE, "Personal/Onboarding guide.md"]);
    expect(archived.store.docCounts()).toEqual({ total: 2, active: 0, deleted: 2 });
  });

  test("an archived collection loses its folder when deletions propagate", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal"), whole("Work")], true);
    await engine.handler(delivery("collections.archive", { ...PERSONAL, archivedAt: DELETED_AT }));
    expect(r.files()).toEqual(["Work/Runbook.md"]);
  });

  test("a restored collection is synced again: one pass for that collection only, after the quiet period", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal"), whole("Work")], true);
    await engine.handler(delivery("collections.delete", { ...PERSONAL, deletedAt: DELETED_AT }));
    r.api.calls.length = 0;

    await engine.handler(delivery("collections.restore", PERSONAL));
    expect(r.files()).toEqual(["Work/Runbook.md"]);
    expect(outcomes(r)).toEqual([
      ["collections.delete", "removed"],
      ["collections.restore", "triggered"],
    ]);
    await quietPeriodOver(r);
    expect(r.files()).toEqual([AGENTS_FILE, "Personal/Onboarding guide.md", "Work/Runbook.md"]);
    expect(r.api.calls).toEqual(["documents.list"]);
    expect(r.store.getDocument(agents().id)?.deletedAt).toBeNull();
    expect(r.store.latestSyncRun()).toMatchObject({ trigger: "webhook:collections.restore", docsWritten: 2 });
  });

  test("a renamed collection takes its folder with it, unless the config fixes the folder", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal"), whole("Work")]);
    await engine.handler(delivery("collections.update", { ...PERSONAL, name: "Private" }));
    await quietPeriodOver(r);
    expect(r.exists("Personal")).toBe(false);
    expect(r.files()).toEqual(["Private/Agents.md", "Private/Onboarding guide.md", "Work/Runbook.md"]);
    expect(r.store.getDocument(agents().id)?.localPath).toBe("Private/Agents.md");
    expect(r.store.latestSyncRun()).toMatchObject({ trigger: "webhook:collections.update", docsWritten: 2, docsDeleted: 0 });

    const pinned = rig();
    const fixed = await started(pinned, [whole("Personal", "mine"), whole("Work")]);
    await fixed.engine.handler(delivery("collections.update", { ...PERSONAL, name: "Private" }));
    await quietPeriodOver(pinned);
    expect(pinned.files()).toEqual(["Work/Runbook.md", "mine/Agents.md", "mine/Onboarding guide.md"]);
    expect(pinned.store.getDocument(agents().id)?.localPath).toBe("mine/Agents.md");
  });

  test("several collection events inside one quiet period cause one pass", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("collections.update", PERSONAL));
    await engine.handler(delivery("collections.move", PERSONAL));
    await engine.handler(delivery("collections.restore", PERSONAL));
    expect(r.scheduler.pending).toBe(1);
    await quietPeriodOver(r);
    expect(outcomes(r)).toEqual([
      ["collections.update", "triggered"],
      ["collections.move", "triggered"],
      ["collections.restore", "triggered"],
    ]);
    expect(r.query<{ trigger: string }>('SELECT "trigger" FROM sync_runs')).toEqual([{ trigger: "startup" }, { trigger: "webhook:collections.restore" }]);
  });

  test("a collection event for a collection that is not a target is ignored", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("collections.delete", { ...OTHER, deletedAt: DELETED_AT }, OTHER.id));
    await engine.handler(delivery("collections.update", OTHER, OTHER.id));
    await quietPeriodOver(r);
    expect(r.files()).toEqual([AGENTS_FILE, "Personal/Onboarding guide.md"]);
    expect(outcomes(r)).toEqual([
      ["collections.delete", "ignored"],
      ["collections.update", "ignored"],
    ]);
  });
});

describe("SyncEngine: a pass and the events race", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("race"), given);
    rigs.push(created);
    return created;
  };

  test("a deletion that arrives while a pass is still reading its listing is not undone by that listing", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal")]));
    let release: () => void = () => undefined;
    r.api.hold = { "documents.list": () => new Promise<void>((resolve) => (release = resolve)) };

    const pass = engine.reconcileAll("startup");
    await settled();
    await engine.handler(delivery("documents.permanent_delete", null, agents().id));
    expect(r.exists(AGENTS_FILE)).toBe(false);
    release();
    r.api.hold = {};

    const report = await pass;
    expect(report.docsWritten).toBe(1);
    expect(r.files()).toEqual(["Personal/Onboarding guide.md"]);
    expect(r.store.getDocument(agents().id)).toBeUndefined();
  });

  test("an update that arrives while a pass is reading keeps what the event wrote", async () => {
    const r = rig();
    const engine = r.engine(await r.resolve([whole("Personal")]));
    let release: () => void = () => undefined;
    r.api.hold = { "documents.list": () => new Promise<void>((resolve) => (release = resolve)) };

    const pass = engine.reconcileAll("startup");
    await settled();
    await engine.handler(delivery("documents.publish", { ...agents(), text: "from the event", revision: 2 }));
    release();
    r.api.hold = {};
    await pass;

    expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nfrom the event");
    expect(r.store.getDocument(agents().id)?.revision).toBe(2);
    expect((await engine.reconcileAll("interval")).docsWritten).toBe(0);
  });

  test("when Outline fails during a pass the error is counted and reported, and the pass is not abandoned for other targets", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal"), whole("Work")]);
    r.api.documents = r.api.documents.map((item) => (item.id === runbook().id ? { ...item, text: "v2", revision: 2 } : item));
    r.api.failures = { "documents.list": 500 };
    const report = await engine.reconcileAll("interval");
    expect(report).toMatchObject({ docsWritten: 0, docsDeleted: 0, errors: 2 });
    expect(report.targets[0]?.errors[0]).toContain("cannot list the documents of \"Personal\"");
    expect(report.targets[0]?.errors[0]).toContain("HTTP 500");
    expect(r.store.latestSyncRun()).toMatchObject({ trigger: "interval", errors: 2, finishedAt: expect.any(String) });
    expect(r.logLines().filter((line) => line.msg === "document could not be synced")).toHaveLength(2);
  });
});

describe("SyncEngine: failures, the log, and stopping", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("safety"), given);
    rigs.push(created);
    return created;
  };

  test("when Outline fails while a payload is replaced, the event is recorded as failed and nothing is thrown", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    r.api.failures = { "documents.info": 403 };
    await expect(engine.handler(delivery("documents.publish", { id: agents().id } as unknown as ApiDocument))).resolves.toBeUndefined();
    expect(outcomes(r)).toEqual([["documents.publish", "failed"]]);
    expect(errors(r)[0]).toContain("HTTP 403");
    expect(r.read(AGENTS_FILE)).toBe(first);
    expect(r.logLines().some((line) => line.msg === "webhook event failed")).toBe(true);
  });

  test("an event after the engine stopped is not recorded and does nothing", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.shutdown(1000);
    await engine.handler(delivery("documents.publish", { ...agents(), text: "late", revision: 2 }));
    expect(r.read(AGENTS_FILE)).toBe(first);
    expect(outcomes(r)).toEqual([]);
  });

  test("stopping writes what was still waiting", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("documents.update", { ...agents(), text: "last words", revision: 2 }));
    await engine.shutdown(1000);
    expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nlast words");
    expect(r.scheduler.pending).toBe(0);
    expect(outcomes(r)).toEqual([["documents.update", "written"]]);
  });

  test("the log names files and outcomes, never the text of a document or a secret", async () => {
    const r = rig();
    const { engine } = await started(r, [whole("Personal")]);
    await engine.handler(delivery("documents.publish", { ...agents(), text: "BEGIN PRIVATE KEY zw4j5", revision: 2 }));
    await engine.reconcileAll("interval");
    const log = r.logText();
    expect(log).toContain("document written");
    expect(log).not.toContain("BEGIN PRIVATE KEY");
    expect(log).not.toContain(FAKE_KEY.slice(2));
    expect(log).not.toContain(FAKE_SECRET.slice(2));
    expect(log).not.toContain("authorization");
  });

  test("the start-up pass runs on its own, and the interval pass follows when the clock moves", async () => {
    const r = rig();
    r.settings.reconcileIntervalSeconds = 60;
    const engine = r.engine(await r.resolve([whole("Personal")]));
    const startup = engine.reconcileAll("startup");
    engine.start();
    r.scheduler.advance(60_000);
    await settled();
    await startup;
    expect(r.query<{ trigger: string }>('SELECT "trigger" FROM sync_runs ORDER BY id')).toEqual([{ trigger: "startup" }, { trigger: "interval" }]);
    await engine.shutdown(1000);
    expect(r.scheduler.pending).toBe(0);
    r.scheduler.advance(120_000);
    expect(r.query<{ trigger: string }>('SELECT "trigger" FROM sync_runs')).toHaveLength(2);
  });
});

describe("SyncEngine behind the webhook receiver", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  useCleanSecrets();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("receiver"), given);
    rigs.push(created);
    return created;
  };

  test("a signed delivery ends in a file; a forged one is refused; the log holds neither", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal"), whole("Work")]));
    const config = configFor(r);
    const context = await createContext(config, { onEvent: engine.handler, resources: { config, logger: r.logger, store: r.store, client: r.client, close: () => undefined } });
    try {
      const accepted = await signedPost(context.server.port, delivery("documents.publish", { ...agents(), text: "BEGIN PRIVATE KEY zzz", revision: 2 }));
      expect(accepted.status).toBe(200);
      expect(await accepted.json()).toEqual({ ok: true });
      await waitFor(() => r.exists(AGENTS_FILE), "the delivered document to be written");
      expect(r.read(AGENTS_FILE)).toBe("# Agents\n\nBEGIN PRIVATE KEY zzz");

      const forged = await signedPost(context.server.port, delivery("documents.publish", { ...guide(), text: "forged", revision: 2 }), FAKE_KEY);
      expect(forged.status).toBe(401);
      const unsigned = await fetch(`http://127.0.0.1:${context.server.port}/webhook`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
      expect(unsigned.status).toBe(401);

      expect(r.exists("Personal/Onboarding guide.md")).toBe(false);
      expect(outcomes(r)).toEqual([["documents.publish", "written"]]);
      const log = r.logText();
      expect(log).toContain("webhook receiver listening");
      expect(log).toContain("webhook accepted");
      expect(log).not.toContain("BEGIN PRIVATE KEY");
      expect(log).not.toContain(FAKE_SECRET.slice(2));
      expect(log).not.toContain(FAKE_KEY.slice(2));
    } finally {
      await context.stop();
    }
  });
});
