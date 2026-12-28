import fs from "node:fs";
import { describe, expect, test } from "bun:test";
import type { SyncTarget } from "../../src/sync/resolve";
import { useTempDirs } from "../helpers";
import { collection, document, type ApiDocument, type OutlineState } from "../fixtures/outline-api";
import { createRig, delivery, settled, useRigs, type Rig } from "../fixtures/sync-rig";

const PERSONAL = collection(1, "Personal");
const WORK = collection(2, "Work");
const agents = (): ApiDocument => document(1, "Agents.md", PERSONAL.id, "agent body");
const guide = (): ApiDocument => document(2, "Guide", PERSONAL.id, "welcome");
const state = (): OutlineState => ({ collections: [PERSONAL, WORK], documents: [agents(), guide()] });
const whole = (ref: string): SyncTarget => ({ kind: "collection", collection: ref });
const single = (ref: string): SyncTarget => ({ kind: "document", collection: "Personal", document: ref });
const DELETED_AT = "2026-12-24T10:00:00.000Z";

// How a document that is on disk can leave the listing of its collection, with the change in
// Outline that causes it. The pass removes it once documents.info agrees.
const GONE: Array<[string, (r: Rig) => void]> = [
  ["it is deleted in Outline (soft delete, still returned)", (r) => void (r.api.documents[1]!.deletedAt = DELETED_AT)],
  ["it is archived in Outline", (r) => void (r.api.documents[1]!.archivedAt = DELETED_AT)],
  ["it is gone for good (404)", (r) => void r.api.documents.splice(1, 1)],
  ["it is unpublished, a draft", (r) => void (r.api.documents[1]!.publishedAt = null)],
  ["it moved to a collection that is not synced", (r) => void (r.api.documents[1]!.collectionId = WORK.id)],
  [
    "it is in a collection this API key may not read (403)",
    (r) => {
      r.api.omitted = [guide().id];
      r.api.failures = { "documents.info": 403 };
    },
  ],
];

describe("a pass over a collection: what the listing no longer has", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (): Rig => {
    const created = createRig(tmp("absent"), state());
    rigs.push(created);
    return created;
  };
  // Brings both documents in, then makes them look written long ago, so that only the confirmation decides.
  const started = async (r: Rig) => {
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Guide.md"]);
    r.backdate();
    r.api.calls.length = 0;
    return engine;
  };

  test.each(GONE)("is removed once Outline confirms that %s", async (_case, lose) => {
    const r = rig();
    const engine = await started(r);
    lose(r);

    const report = await engine.reconcileAll("interval");

    expect(report).toMatchObject({ docsDeleted: 1, docsWritten: 0, errors: 0 });
    expect(report.targets[0]).toMatchObject({ deleted: 1, unconfirmed: 0, notes: [] });
    expect(r.files()).toEqual(["Personal/Agents.md"]);
    expect(r.api.requests.filter((request) => request.method === "documents.info").map((request) => request.body.id)).toEqual([guide().id]);
  });

  test("asks Outline about that document and about nothing else", async () => {
    const r = rig();
    const engine = await started(r);
    expect(await engine.reconcileAll("interval")).toMatchObject({ errors: 0, docsDeleted: 0 });
    expect(r.api.calls).toEqual(["documents.list"]);
    r.api.omitted = [guide().id];

    await engine.reconcileAll("interval");
    await engine.reconcileAll("interval");

    expect(r.api.calls).toEqual(["documents.list", "documents.list", "documents.info", "documents.list", "documents.info"]);
  });

  test("a document that Outline still has keeps its file, and the pass says so", async () => {
    const r = rig();
    const engine = await started(r);
    r.api.omitted = [guide().id];

    const report = await engine.reconcileAll("interval");

    expect(report).toMatchObject({ docsDeleted: 0, docsWritten: 0, errors: 0 });
    expect(report.targets[0]).toMatchObject({ deleted: 0, unconfirmed: 1, kept: 0 });
    expect(report.targets[0]?.notes).toEqual([expect.stringContaining('"Guide": missing from the listing although Outline still has it')]);
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Guide.md"]);
    expect(r.store.getDocument(guide().id)?.deletedAt).toBeNull();
    const warnings = r.logLines().filter((line) => line.msg === "local file kept: Outline has not confirmed that the document is gone");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.note).toContain("Outline still has it");

    // Once the listing is complete again, nothing is left to report.
    r.api.omitted = [];
    expect((await engine.reconcileAll("interval")).targets[0]).toMatchObject({ unconfirmed: 0, notes: [] });
  });

  test.each([
    ["Outline has nothing to return for it (404)", (r: Rig) => void r.api.documents.splice(1, 1)],
    ["it moved to a collection that is not synced", (r: Rig) => void (r.api.documents[1]!.collectionId = WORK.id)],
  ])("is kept when %s but the file was written moments ago", async (_case, lose) => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    lose(r);

    const report = await engine.reconcileAll("interval");

    expect(report).toMatchObject({ docsDeleted: 0, errors: 0 });
    expect(report.targets[0]).toMatchObject({ unconfirmed: 1 });
    expect(report.targets[0]?.notes).toEqual([expect.stringContaining("written less than a minute ago")]);
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Guide.md"]);

    // A later pass, with the file no longer fresh, removes it if it is still gone.
    r.backdate();
    r.api.documents = r.api.documents.filter((item) => item.id !== guide().id);
    expect(await engine.reconcileAll("interval")).toMatchObject({ docsDeleted: 1, errors: 0 });
    expect(r.files()).toEqual(["Personal/Agents.md"]);
  });

  test("a deletion that Outline reports is acted on at once, fresh file or not", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    r.api.documents[1]!.deletedAt = DELETED_AT;

    const report = await engine.reconcileAll("interval");

    expect(report).toMatchObject({ docsDeleted: 1, errors: 0 });
    expect(report.targets[0]?.unconfirmed).toBe(0);
    expect(r.files()).toEqual(["Personal/Agents.md"]);
  });

  test.each([
    ["Outline fails while answering (503)", 503],
    ["the key is refused altogether (401)", 401],
  ])("is kept, and the failure reported, when %s", async (_case, status) => {
    const r = rig();
    const engine = await started(r);
    r.api.omitted = [guide().id];
    r.api.failures = { "documents.info": status };

    const report = await engine.reconcileAll("interval");

    expect(report).toMatchObject({ docsDeleted: 0, errors: 1 });
    expect(report.targets[0]?.unconfirmed).toBe(0);
    expect(report.targets[0]?.errors[0]).toMatch(/^Outline (failed while handling|refused) documents\.info/);
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Guide.md"]);
    expect(r.store.getDocument(guide().id)?.deletedAt).toBeNull();
  });

  test("a restore that arrives while Outline is being asked wins over the answer", async () => {
    const r = rig();
    const engine = await started(r);
    r.api.documents[1]!.deletedAt = DELETED_AT;
    let release: () => void = () => undefined;
    r.api.hold = { "documents.info": () => new Promise<void>((resolve) => (release = resolve)) };

    const pass = engine.reconcileAll("interval");
    await settled();
    await engine.handler(delivery("documents.restore", { ...guide(), deletedAt: null, text: "restored", revision: 3 }));
    expect(r.read("Personal/Guide.md")).toBe("# Guide\n\nrestored");
    release();
    r.api.hold = {};
    await pass;

    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Guide.md"]);
    expect(r.read("Personal/Guide.md")).toBe("# Guide\n\nrestored");
    expect(r.store.getDocument(guide().id)).toMatchObject({ deletedAt: null, revision: 3 });
  });

  test("with deletion.propagate false a confirmed document is marked and its file kept, as before", async () => {
    const r = rig();
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    r.backdate();
    r.api.documents[1]!.deletedAt = DELETED_AT;

    const report = await engine.reconcileAll("interval");

    expect(report.targets[0]).toMatchObject({ deleted: 0, kept: 1, unconfirmed: 0, errors: [] });
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Guide.md"]);
    expect(r.store.getDocument(guide().id)?.deletedAt).not.toBeNull();
  });
});

describe("a pass over a single document: not found", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();

  test("the file is removed once it is no longer fresh and Outline still has nothing for the document", async () => {
    const r = createRig(tmp("single"), state());
    rigs.push(r);
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([single("Guide")]));
    await engine.reconcileAll("startup");
    expect(r.files()).toEqual(["Personal/Guide.md"]);
    r.api.documents.splice(1, 1);

    const fresh = await engine.reconcileAll("interval");
    expect(fresh).toMatchObject({ docsDeleted: 0, errors: 0 });
    expect(fresh.targets[0]).toMatchObject({ unconfirmed: 1 });
    expect(fresh.targets[0]?.notes).toEqual([expect.stringContaining("written less than a minute ago")]);
    expect(r.files()).toEqual(["Personal/Guide.md"]);

    r.backdate();
    expect(await engine.reconcileAll("interval")).toMatchObject({ docsDeleted: 1, errors: 0 });
    expect(r.files()).toEqual([]);
  });

  test("a document archived in Outline is removed without waiting, and written again once it is back", async () => {
    const r = createRig(tmp("single-state"), state());
    rigs.push(r);
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([single("Guide")]));
    await engine.reconcileAll("startup");
    // Every update in Outline, an archive included, moves the revision on.
    r.api.documents[1]!.archivedAt = DELETED_AT;
    r.api.documents[1]!.revision = 2;
    expect((await engine.reconcileAll("interval")).docsDeleted).toBe(1);
    expect(fs.existsSync(r.file("Personal/Guide.md"))).toBe(false);

    r.api.documents[1]!.archivedAt = null;
    r.api.documents[1]!.revision = 3;
    expect((await engine.reconcileAll("interval")).docsWritten).toBe(1);
    expect(r.read("Personal/Guide.md")).toBe("# Guide\n\nwelcome");
  });
});
