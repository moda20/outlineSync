import path from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { targetKey } from "../../src/config/schema";
import { OutlineClient } from "../../src/outline/client";
import { SyncError } from "../../src/sync/errors";
import {
  locateDocument,
  resolveTargets,
  TargetResolutionError,
  whereTargetWrites,
  type DocumentTargetState,
  type ResolvedTarget,
  type SyncTarget,
} from "../../src/sync/resolve";
import { Store } from "../../src/store/store";
import { FAKE_KEY, useTempDirs } from "../helpers";
import { createRig, useRigs } from "../fixtures/sync-rig";
import { API_ORIGIN, collection, document, OutlineApi, slugOf, type OutlineState } from "../fixtures/outline-api";

type FetchImplementation = typeof fetch;
const REAL = globalThis.fetch;
const spies: ReturnType<typeof spyOn>[] = [];

function outline(state: OutlineState) {
  const api = new OutlineApi(state);
  const spy = spyOn(globalThis, "fetch");
  spy.mockImplementation(Object.assign(api.fetch, { preconnect: REAL.preconnect }) as FetchImplementation);
  spies.push(spy);
  return { api, client: new OutlineClient({ baseUrl: API_ORIGIN, apiKey: FAKE_KEY }, { sleep: async () => undefined }) };
}

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

const PERSONAL = collection(1, "Personal");
const WORK = collection(2, "Work");
const ARCHIVED = collection(3, "Archive", { archivedAt: "2026-12-01T00:00:00.000Z" });
const SPACED = collection(4, "AI Researches");
const agents = () => document(1, "Agents.md", PERSONAL.id, "agent body");
const runbook = () => document(2, "Runbook", WORK.id);
const state = (): OutlineState => ({ collections: [PERSONAL, WORK, ARCHIVED, SPACED], documents: [agents(), runbook()] });

const whole = (ref: string, path?: string): SyncTarget => ({ kind: "collection", collection: ref, ...(path === undefined ? {} : { path }) });
const single = (document: string, ref: string, path?: string): SyncTarget => ({ kind: "document", collection: ref, document, ...(path === undefined ? {} : { path }) });

const documentIdOf = (target: ResolvedTarget | undefined) => (target?.kind === "document" ? target.documentId : undefined);

async function failure(targets: readonly SyncTarget[], given: OutlineState = state()): Promise<TargetResolutionError> {
  return resolveTargets(outline(given).client, targets).catch((caught: unknown) => caught) as Promise<TargetResolutionError>;
}

describe("resolveTargets: collections", () => {
  test("a collection is found by name, and the folder is its name", async () => {
    const { client } = outline(state());
    const { targets, warnings } = await resolveTargets(client, [whole("Personal")]);
    expect(targets).toEqual([expect.objectContaining({ kind: "collection", dir: "Personal", fixedDir: false, collection: expect.objectContaining({ id: PERSONAL.id, name: "Personal" }) })]);
    expect(warnings).toEqual([]);
  });

  test("by UUID it is asked for directly, with one call and no listing", async () => {
    const { api, client } = outline(state());
    const { targets } = await resolveTargets(client, [whole(PERSONAL.id)]);
    expect(targets[0]?.collection.id).toBe(PERSONAL.id);
    expect(api.calls).toEqual(["collections.info"]);
  });

  test("by urlId it is found in the listing; as <slug>-<urlId> it is asked for directly", async () => {
    const listed = outline(state());
    expect((await resolveTargets(listed.client, [whole(PERSONAL.urlId)])).targets[0]?.collection.id).toBe(PERSONAL.id);
    expect(listed.api.calls).toEqual(["collections.list"]);

    const direct = outline(state());
    expect((await resolveTargets(direct.client, [whole(`${slugOf(PERSONAL.name)}-${PERSONAL.urlId}`)])).targets[0]?.collection.id).toBe(PERSONAL.id);
    expect(direct.api.calls).toEqual(["collections.info"]);
  });

  test("a name is matched without regard to case and surrounding space", async () => {
    const { client } = outline(state());
    expect((await resolveTargets(client, [whole(" personal ")])).targets[0]?.collection.id).toBe(PERSONAL.id);
    expect((await resolveTargets(client, [whole("AI Researches")])).targets[0]).toMatchObject({ dir: "AI Researches" });
  });

  test("the listing is read once for several targets that name collections", async () => {
    const { api, client } = outline(state());
    await resolveTargets(client, [whole("Personal"), whole("Work"), whole(SPACED.name)]);
    expect(api.calls).toEqual(["collections.list"]);
  });

  test("a collection Outline does not have is an error that says which target and what was looked for", async () => {
    const caught = await failure([whole("Nope")]);
    expect(caught).toBeInstanceOf(TargetResolutionError);
    expect(caught.problems).toEqual(['sync.targets[0] (collection "Nope"): Outline has no collection called "Nope", and none with that urlId or id']);
  });

  test("every unresolvable target is listed in one error", async () => {
    const caught = await failure([whole("Personal"), whole("Nope"), whole("Gone")]);
    expect(caught.problems).toEqual([
      'sync.targets[1] (collection "Nope"): Outline has no collection called "Nope", and none with that urlId or id',
      'sync.targets[2] (collection "Gone"): Outline has no collection called "Gone", and none with that urlId or id',
    ]);
  });

  test("an archived collection is refused by its id: its documents would only be removed again", async () => {
    const caught = await failure([whole(ARCHIVED.id)]);
    expect(caught.problems).toEqual([`sync.targets[0] (collection "${ARCHIVED.id}"): collection "Archive" is archived in Outline: remove the target, or unarchive the collection`]);
  });

  test("two collections with one name are ambiguous; an exact name still wins over a twin that differs by case", async () => {
    const twins = { collections: [collection(1, "Notes"), collection(2, "notes")], documents: [] };
    expect((await resolveTargets(outline(twins).client, [whole("Notes")])).targets[0]?.collection.id).toBe(collection(1, "").id);
    const caught = await failure([whole("NOTES")], twins);
    expect(caught.problems).toEqual(['sync.targets[0] (collection "NOTES"): several collections are named "NOTES": use the urlId or id of the right one']);
  });

  test("two targets that name the same collection through different references is an error", async () => {
    const caught = await failure([whole("Personal"), whole(PERSONAL.id)]);
    expect(caught.problems).toEqual(['sync.targets[1] (collection "' + PERSONAL.id + '"): the same collection as sync.targets[0] (collection "Personal")']);
  });

  test("when Outline refuses or fails, its message is the problem, and it is not repeated per target", async () => {
    const { client, api } = outline(state());
    api.failures = { "collections.info": 401 };
    const caught = (await resolveTargets(client, [whole(PERSONAL.id), whole("Personal")]).catch((error: unknown) => error)) as TargetResolutionError;
    expect(caught.problems).toHaveLength(1);
    expect(caught.problems[0]).toContain("HTTP 401");
  });

  test("a path given for a collection is its folder", async () => {
    const { client } = outline(state());
    const { targets } = await resolveTargets(client, [whole("Personal", "mine/notes")]);
    expect(targets[0]).toMatchObject({ dir: "mine/notes", fixedDir: true });
    expect(whereTargetWrites(targets[0]!)).toBe("mine/notes/");
  });
});

describe("resolveTargets: documents", () => {
  test("a document is found by its title through the collection's tree, not by its content", async () => {
    const { api, client } = outline(state());
    const { targets, warnings } = await resolveTargets(client, [single("Agents.md", "Personal")]);
    expect(targets).toEqual([expect.objectContaining({ kind: "document", documentId: agents().id, documentTitle: "Agents.md", dir: "Personal", path: undefined })]);
    expect(warnings).toEqual([]);
    expect(api.calls).toEqual(["collections.list", "collections.documents"]);
  });

  test("a title that is not an identifier is never sent to documents.info, which would refuse it", async () => {
    const { api, client } = outline(state());
    await resolveTargets(client, [single("Agents.md", "Personal")]);
    expect(api.calls).not.toContain("documents.info");
  });

  test("by UUID it is asked for directly, and must be in the collection the target names", async () => {
    const { api, client } = outline(state());
    expect(documentIdOf((await resolveTargets(client, [single(agents().id, "Personal")])).targets[0])).toBe(agents().id);
    expect(api.calls).toEqual(["collections.list", "documents.info"]);

    const caught = await failure([single(agents().id, "Work")]);
    expect(caught.problems).toEqual([`sync.targets[0] (document "${agents().id}" in collection "Work"): document "${agents().id}" is in another collection, not in "Work"`]);
  });

  test("by urlId it is found in the tree; as <slug>-<urlId> it is asked for directly", async () => {
    const byUrlId = outline(state());
    expect(documentIdOf((await resolveTargets(byUrlId.client, [single(agents().urlId, "Personal")])).targets[0])).toBe(agents().id);
    expect(byUrlId.api.calls).toEqual(["collections.list", "collections.documents"]);

    const direct = outline(state());
    expect(documentIdOf((await resolveTargets(direct.client, [single(`${slugOf("Agents.md")}-${agents().urlId}`, "Personal")])).targets[0])).toBe(agents().id);
    expect(direct.api.calls).toEqual(["collections.list", "documents.info"]);
  });

  test("a document that is not there yet is a warning, never an error, and is left unresolved", async () => {
    const { client } = outline(state());
    const { targets, warnings } = await resolveTargets(client, [single("Later", "Personal")]);
    expect(targets).toEqual([expect.objectContaining({ kind: "document", documentId: undefined, documentTitle: undefined })]);
    expect(warnings).toEqual(['sync.targets[0] (document "Later" in collection "Personal"): not in Outline yet; it is synced once it appears']);
    expect(whereTargetWrites(targets[0]!)).toBe("Personal/Later.md");
  });

  test("two documents with one title are ambiguous: the app will not guess", async () => {
    const caught = await failure([single("Notes", "Personal")], {
      collections: [PERSONAL],
      documents: [document(1, "Notes", PERSONAL.id), document(2, "Notes", PERSONAL.id)],
    });
    expect(caught.problems).toEqual(['sync.targets[0] (document "Notes" in collection "Personal"): several documents in "Personal" are called "Notes": use the urlId or id of the right one']);
  });

  test("two targets that point at one document is an error", async () => {
    const caught = await failure([single("Agents.md", "Personal"), single(agents().id, "Personal")]);
    expect(caught.problems).toEqual(['sync.targets[1] (document "' + agents().id + '" in collection "Personal"): the same document as sync.targets[0] (document "Agents.md" in collection "Personal")']);
  });

  test("a path given for a document names its file; two documents cannot share one, whatever the case", async () => {
    const { client } = outline(state());
    const { targets } = await resolveTargets(client, [single("Agents.md", "Personal", "Pinned/agent-notes.md")]);
    expect(targets[0]).toMatchObject({ path: "Pinned/agent-notes.md", dir: "Personal" });
    expect(whereTargetWrites(targets[0]!)).toBe("Pinned/agent-notes.md");

    const shared = await failure([single("Agents.md", "Personal", "one.md"), single(runbook().id, "Work", "ONE.md")]);
    expect(shared.problems).toEqual([
      `sync.targets[1] (document "${runbook().id}" in collection "Work"): its path "ONE.md" is also the path of sync.targets[0] (document "Agents.md" in collection "Personal"); two documents cannot share one file`,
    ]);

    // The config turns "a/.." into "." before the resolver sees it.
    const root = await failure([single("Agents.md", "Personal", ".")]);
    expect(root.problems).toEqual(['sync.targets[0] (document "Agents.md" in collection "Personal"): path "." is the sync folder itself; a document needs a file name of its own']);
  });

  test("a document in a collection that is also a target goes into that collection's folder", async () => {
    const { client } = outline(state());
    const { targets } = await resolveTargets(client, [whole("Personal", "Pinned"), single("Agents.md", "Personal")]);
    expect(targets.map((target) => whereTargetWrites(target))).toEqual(["Pinned/", "Pinned/Agents.md"]);
  });
});

describe("stored bindings", () => {
  const tmp = useTempDirs();
  const bindingKey = targetKey(single("Agents.md", "Personal"));

  function withStore(given: OutlineState) {
    const store = new Store(path.join(tmp("bindings"), "state.sqlite"));
    const { api, client } = outline(given);
    return { store, api, client };
  }

  test("a target is bound to what it resolved to, by what the config says", async () => {
    const { store, api, client } = withStore(state());
    const resolution = await resolveTargets(client, [whole("Personal"), single("Agents.md", "Personal")], store);
    expect(resolution.notes).toEqual([]);
    expect(store.targetBinding(bindingKey)).toMatchObject({ kind: "document", collectionRef: "Personal", documentRef: "Agents.md", collectionId: PERSONAL.id, documentId: agents().id });
    expect(store.targetBinding(targetKey(whole("Personal")))).toMatchObject({ kind: "collection", collectionRef: "Personal", documentRef: null, collectionId: PERSONAL.id, documentId: null });
    expect(api.calls).toEqual(["collections.list", "collections.documents"]);
    store.close();
  });

  test("a document named by its title is found again by its stored id after it was renamed, with no tree to search", async () => {
    const { store, api, client } = withStore(state());
    await resolveTargets(client, [single("Agents.md", "Personal")], store);
    api.documents = [{ ...agents(), title: "Agent guide", revision: 4 }];
    api.calls.length = 0;

    const resolution = await resolveTargets(client, [single("Agents.md", "Personal")], store);

    expect(resolution.notes).toEqual([]);
    expect(resolution.warnings).toEqual([]);
    expect(resolution.targets[0]).toMatchObject({ kind: "document", ref: "Agents.md", documentId: agents().id, documentTitle: "Agent guide" });
    expect(api.calls).toEqual(["collections.info", "documents.info"]);
    expect(api.requests.slice(-2).map((request) => request.body.id)).toEqual([PERSONAL.id, agents().id]);
    store.close();
  });

  test("a collection named in the config is found again by its stored id after it was renamed", async () => {
    const { store, api, client } = withStore(state());
    await resolveTargets(client, [whole("Personal")], store);
    api.collections = [{ ...PERSONAL, name: "Work notes" }];
    api.calls.length = 0;

    const resolution = await resolveTargets(client, [whole("Personal")], store);

    expect(resolution.notes).toEqual([]);
    expect(resolution.targets[0]).toMatchObject({ kind: "collection", dir: "Work notes", collection: expect.objectContaining({ id: PERSONAL.id, name: "Work notes" }) });
    expect(api.calls).toEqual(["collections.info"]);
    store.close();
  });

  test("a binding Outline no longer answers for is replaced by a lookup by the reference, and that is noted", async () => {
    const { store, api, client } = withStore(state());
    await resolveTargets(client, [single("Agents.md", "Personal")], store);
    api.documents = [document(7, "Agents.md", PERSONAL.id, "a new document with the old title"), runbook()];
    api.calls.length = 0;

    const resolution = await resolveTargets(client, [single("Agents.md", "Personal")], store);

    expect(resolution.notes).toEqual([
      `sync.targets[0] (document "Agents.md" in collection "Personal"): Outline has nothing to return for the document this target was bound to (${agents().id}); it was looked up by its reference again`,
    ]);
    expect(resolution.warnings).toEqual([]);
    expect(resolution.targets[0]).toMatchObject({ kind: "document", documentId: document(7, "", "").id });
    expect(api.calls).toEqual(["collections.info", "documents.info", "collections.documents"]);
    // Bound to the new document now.
    expect(store.targetBinding(bindingKey)?.documentId).toBe(document(7, "", "").id);
    store.close();
  });

  test("a document that is not there yet clears the binding, and is bound once it appears", async () => {
    const { store, api, client } = withStore({ collections: [PERSONAL], documents: [runbook()] });
    const first = await resolveTargets(client, [single("Later", "Personal")], store);
    expect(first.warnings).toEqual(['sync.targets[0] (document "Later" in collection "Personal"): not in Outline yet; it is synced once it appears']);
    expect(store.targetBinding(targetKey(single("Later", "Personal")))).toMatchObject({ collectionId: PERSONAL.id, documentId: null });

    api.documents.push(document(9, "Later", PERSONAL.id));
    const second = await resolveTargets(client, [single("Later", "Personal")], store);
    expect(second.warnings).toEqual([]);
    expect(store.targetBinding(targetKey(single("Later", "Personal")))?.documentId).toBe(document(9, "", "").id);
    store.close();
  });

  test("a document that moved to another collection is looked up by its reference again, and the app is told", async () => {
    const { store, api, client } = withStore(state());
    await resolveTargets(client, [single("Agents.md", "Personal")], store);
    api.documents = [{ ...agents(), collectionId: WORK.id }, runbook()];

    const resolution = await resolveTargets(client, [single("Agents.md", "Personal")], store);

    expect(resolution.notes).toEqual([
      `sync.targets[0] (document "Agents.md" in collection "Personal"): the document this target was bound to (${agents().id}) is in another collection now; it was looked up by its reference again`,
    ]);
    expect(resolution.warnings).toEqual([expect.stringContaining("not in Outline yet")]);
    expect(store.targetBinding(bindingKey)?.documentId).toBeNull();
    store.close();
  });

  test("a collection that was deleted is looked up by its name again, which then reports it as missing", async () => {
    const { store, api, client } = withStore(state());
    await resolveTargets(client, [whole("Personal")], store);
    api.collections = [{ ...PERSONAL, deletedAt: "2026-12-24T10:00:00.000Z" }];

    const caught = await resolveTargets(client, [whole("Personal")], store).catch((error: unknown) => error);

    expect(caught).toBeInstanceOf(TargetResolutionError);
    expect((caught as TargetResolutionError).problems).toEqual(['sync.targets[0] (collection "Personal"): Outline has no collection called "Personal", and none with that urlId or id']);
    store.close();
  });

  test("nothing is bound when a target does not resolve", async () => {
    const { store, client } = withStore(state());
    await resolveTargets(client, [whole("Personal"), whole("Nope")], store).catch(() => undefined);
    expect(store.targetBinding(targetKey(whole("Personal")))).toBeUndefined();
    store.close();
  });

  test("without a store nothing is bound, and the lookup is as before", async () => {
    const { api, client } = outline(state());
    const resolution = await resolveTargets(client, [single("Agents.md", "Personal")]);
    expect(resolution.notes).toEqual([]);
    expect(api.calls).toEqual(["collections.list", "collections.documents"]);
  });
});

describe("a document target across a rename and a restart", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();

  test("follows the document by the binding, so the file takes the new title", async () => {
    const r = createRig(tmp("restart"), { collections: [PERSONAL], documents: [agents()] });
    rigs.push(r);
    const targets = [single("Agents.md", "Personal")];
    await r.engine((await resolveTargets(r.client, targets, r.store)).targets).reconcileAll("startup");
    expect(r.files()).toEqual(["Personal/Agents.md"]);

    // Renamed in Outline while no copy was running.
    r.api.documents = [{ ...agents(), title: "Agent guide", text: "renamed body", revision: 5 }];

    // A restart: the config still names the old title.
    const restarted = r.engine((await resolveTargets(r.client, targets, r.store)).targets);
    const report = await restarted.reconcileAll("startup");

    expect(report).toMatchObject({ docsWritten: 1, errors: 0 });
    expect(r.files()).toEqual(["Personal/Agent guide.md"]);
    expect(r.read("Personal/Agent guide.md")).toBe("# Agent guide\n\nrenamed body");
    expect(r.store.getDocument(agents().id)).toMatchObject({ title: "Agent guide", localPath: "Personal/Agent guide.md" });
  });

  test("a document that appeared after the start is bound when the pass finds it", async () => {
    const r = createRig(tmp("late"), { collections: [PERSONAL], documents: [] });
    rigs.push(r);
    const targets = [single("Later", "Personal")];
    const engine = r.engine((await resolveTargets(r.client, targets, r.store)).targets);
    await engine.reconcileAll("startup");
    expect(r.store.targetBinding(targetKey(targets[0]!))?.documentId).toBeNull();

    r.api.documents.push(document(9, "Later", PERSONAL.id, "now here"));
    expect((await engine.reconcileAll("interval")).docsWritten).toBe(1);
    expect(r.store.targetBinding(targetKey(targets[0]!))).toMatchObject({ documentId: document(9, "", "").id, documentRef: "Later" });
    expect(r.read("Personal/Later.md")).toBe("# Later\n\nnow here");
  });
});

describe("locateDocument", () => {
  // A target as the engine holds it after a start at which the document was not there yet.
  const pending = (ref: string): DocumentTargetState => ({
    kind: "document",
    key: targetKey({ kind: "document", collection: PERSONAL.name, document: ref }),
    collectionRef: PERSONAL.name,
    collection: PERSONAL,
    ref,
    dir: "Personal",
    path: undefined,
    documentId: undefined,
    documentTitle: undefined,
  });

  test("finds a document that appeared after the app started, or says that it is still not there", async () => {
    const { api, client } = outline({ collections: [PERSONAL], documents: [] });
    const target = pending("Later");
    expect(await locateDocument(client, target)).toBeUndefined();
    api.documents.push(document(9, "Later", PERSONAL.id));
    expect(await locateDocument(client, target)).toEqual(expect.objectContaining({ id: document(9, "", "").id, title: "Later" }));
  });

  test("a title that became ambiguous is an error rather than a guess", async () => {
    const { client } = outline({
      collections: [PERSONAL],
      documents: [document(1, "Notes", PERSONAL.id), document(2, "Notes", PERSONAL.id)],
    });
    const target = pending("Notes");
    await expect(locateDocument(client, target)).rejects.toBeInstanceOf(SyncError);
    await expect(locateDocument(client, target)).rejects.toThrow('document "Notes" in collection "Personal": several documents in "Personal" are called "Notes"');
  });
});
