import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { SyncTarget } from "../../src/sync/resolve";
import { useTempDirs } from "../helpers";
import { collection, document, type ApiDocument, type OutlineState } from "../fixtures/outline-api";
import { createRig, delivery, useRigs, type Rig } from "../fixtures/sync-rig";

const PERSONAL = collection(1, "Personal");
const WORK = collection(2, "Work");
const OTHER = collection(3, "Other");
const agents = (): ApiDocument => document(1, "Agents.md", PERSONAL.id, "agent body");
const guide = (): ApiDocument => document(2, "Onboarding guide", PERSONAL.id, "welcome");
const runbook = (): ApiDocument => document(3, "Runbook", WORK.id, "steps");
const scratch = (): ApiDocument => document(4, "Scratch", OTHER.id, "not synced");
const state = (): OutlineState => ({ collections: [PERSONAL, WORK, OTHER], documents: [agents(), guide(), runbook(), scratch()] });

const whole = (ref: string): SyncTarget => ({ kind: "collection", collection: ref });
const single = (ref: string, collection: string, file?: string): SyncTarget => ({ kind: "document", collection, document: ref, ...(file === undefined ? {} : { path: file }) });
const hashOf = (id: string) => createHash("sha256").update(id, "utf8").digest("hex");
const mode = (target: string) => fs.statSync(target).mode & 0o777;

describe("SyncEngine: what ends up on disk", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("engine"), given);
    rigs.push(created);
    return created;
  };

  test("a first pass writes every listed document into the collection's folder, with its title as the heading", async () => {
    const r = rig();
    const report = await r.engine(await r.resolve([whole("Personal"), whole("Work")])).reconcileAll("startup");

    expect(report).toMatchObject({ trigger: "startup", docsWritten: 3, docsDeleted: 0, errors: 0 });
    expect(report.targets.map((line) => [line.target.collection.name, line.written, line.unchanged, line.errors])).toEqual([
      ["Personal", 2, 0, []],
      ["Work", 1, 0, []],
    ]);
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Onboarding guide.md", "Work/Runbook.md"]);
    expect(r.read("Personal/Agents.md")).toBe("# Agents.md\n\nagent body");
    expect(mode(r.file("Personal"))).toBe(0o700);
    expect(mode(r.file("Personal/Agents.md"))).toBe(0o600);
    expect(r.store.getDocument(agents().id)).toMatchObject({
      id: agents().id,
      localPath: "Personal/Agents.md",
      title: "Agents.md",
      collectionId: PERSONAL.id,
      urlId: agents().urlId,
      revision: 1,
      deletedAt: null,
      contentHash: hashOf("# Agents.md\n\nagent body"),
    });
    expect(r.store.latestSyncRun()).toMatchObject({ trigger: "startup", docsWritten: 3, docsDeleted: 0, errors: 0, finishedAt: expect.any(String) });
    expect(r.store.docCounts()).toEqual({ total: 3, active: 3, deleted: 0 });
  });

  test("a document outside every target is never written, and nothing is fetched for it", async () => {
    const r = rig();
    await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Onboarding guide.md"]);
    expect(r.store.getDocument(scratch().id)).toBeUndefined();
    expect(r.api.requests.map((request) => request.method)).toEqual(["collections.list", "documents.list"]);
  });

  test("a second pass writes nothing when hash, path and revision are the same; a file that vanished is written again", async () => {
    const r = rig();
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    const file = r.file("Personal/Agents.md");
    const inode = fs.statSync(file).ino;

    const again = await engine.reconcileAll("interval");
    expect(again).toMatchObject({ docsWritten: 0, docsDeleted: 0, errors: 0 });
    expect(again.targets[0]).toMatchObject({ written: 0, unchanged: 2 });
    expect(fs.statSync(file).ino).toBe(inode);

    fs.rmSync(file);
    expect((await engine.reconcileAll("interval")).docsWritten).toBe(1);
    expect(r.read("Personal/Agents.md")).toBe("# Agents.md\n\nagent body");
  });

  test("a new revision with the same text updates the record but leaves the file alone", async () => {
    const r = rig();
    r.settings.includeTitleHeading = false;
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    const inode = fs.statSync(r.file("Personal/Agents.md")).ino;
    r.api.documents = r.api.documents.map((item) => (item.id === agents().id ? { ...item, revision: 7, urlId: "newurlid01" } : item));

    const report = await engine.reconcileAll("interval");
    expect(report.docsWritten).toBe(0);
    expect(report.targets[0]).toMatchObject({ unchanged: 2 });
    expect(fs.statSync(r.file("Personal/Agents.md")).ino).toBe(inode);
    expect(r.store.getDocument(agents().id)).toMatchObject({ revision: 7, urlId: "newurlid01" });
  });

  test("without the title heading the file is the text alone; a title with a line break still makes one heading line", async () => {
    const r = rig({
      collections: [PERSONAL],
      documents: [agents(), document(2, "Two\nlines", PERSONAL.id, "body")],
    });
    r.settings.includeTitleHeading = false;
    await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    expect(r.read("Personal/Agents.md")).toBe("agent body");
    expect(r.read("Personal/Two_lines.md")).toBe("body");

    r.settings.includeTitleHeading = true;
    await r.engine(await r.resolve([whole("Personal")])).reconcileAll("interval");
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Two_lines.md"]);
    expect(r.read("Personal/Two_lines.md")).toBe("# Two lines\n\nbody");
  });

  test("titles cannot leave the collection folder and never produce a reserved or empty name", async () => {
    const r = rig({
      collections: [PERSONAL],
      documents: [
        document(1, "../../etc/evil", PERSONAL.id, "a"),
        document(2, "CON", PERSONAL.id, "b"),
        document(3, "..", PERSONAL.id, "c"),
        document(4, "a/b\\c", PERSONAL.id, "d"),
      ],
    });
    const report = await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    expect(report.errors).toBe(0);
    expect(r.files()).toEqual(["Personal/.._.._etc_evil.md", "Personal/_CON.md", "Personal/_untitled.md", "Personal/a_b_c.md"]);
    expect(fs.readdirSync(r.root)).toEqual(["Personal"]);
    expect(fs.existsSync(path.join(r.dir, "etc"))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(r.dir), "etc"))).toBe(false);
  });

  test("a document target with a path of its own is written there, once, whatever else covers it; its title changing does not move it", async () => {
    const r = rig();
    const targets = await r.resolve([whole("Personal"), single("Agents.md", "Personal", "Pinned/agent.md")]);
    const engine = r.engine(targets);
    const report = await engine.reconcileAll("startup");
    expect(report.docsWritten).toBe(2);
    expect(r.files()).toEqual(["Personal/Onboarding guide.md", "Pinned/agent.md"]);
    expect(report.targets[1]).toMatchObject({ written: 0, unchanged: 1 });

    r.api.documents = r.api.documents.map((item) => (item.id === agents().id ? { ...item, title: "Renamed", revision: 2 } : item));
    await engine.reconcileAll("interval");
    expect(r.files()).toEqual(["Personal/Onboarding guide.md", "Pinned/agent.md"]);
    expect(r.read("Pinned/agent.md")).toBe("# Renamed\n\nagent body");
  });

  test("a path from the config that another live document owns, even differing only by case, is refused and never replaces it", async () => {
    const r = rig();
    await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    const before = r.read("Personal/Agents.md");

    const reconfigured = r.engine(await r.resolve([whole("Personal"), single("Onboarding guide", "Personal", "Personal/agents.md")]));
    const report = await reconfigured.reconcileAll("manual");
    // The document is met in the collection's pass and in its own, and refused both times.
    expect(report.errors).toBe(2);
    expect(report.targets.map((line) => line.errors[0])).toEqual([
      expect.stringContaining('"Personal/agents.md" already belongs to another synced document'),
      expect.stringContaining('"Personal/agents.md" already belongs to another synced document'),
    ]);
    expect(r.files()).toEqual(["Personal/Agents.md", "Personal/Onboarding guide.md"]);
    expect(r.read("Personal/Agents.md")).toBe(before);
    expect(r.store.getDocument(guide().id)?.localPath).toBe("Personal/Onboarding guide.md");
  });

  test("a document target for a document that is not there yet is written by the first pass after it appears", async () => {
    const r = rig({ collections: [PERSONAL], documents: [guide()] });
    const engine = r.engine(await r.resolve([single("Later", "Personal")]));
    expect((await engine.reconcileAll("startup")).docsWritten).toBe(0);
    expect(r.files()).toEqual([]);

    r.api.documents.push(document(9, "Later", PERSONAL.id, "now here"));
    expect((await engine.reconcileAll("interval")).docsWritten).toBe(1);
    expect(r.read("Personal/Later.md")).toBe("# Later\n\nnow here");
    const lookups = r.api.calls.filter((call) => call === "collections.documents").length;
    await engine.reconcileAll("interval");
    expect(r.api.calls.filter((call) => call === "collections.documents")).toHaveLength(lookups);
  });

  test("large collections are read page by page, oldest first, so a document edited meanwhile cannot slip between pages", async () => {
    const many = Array.from({ length: 250 }, (_, index) => document(index + 1, `Doc ${index + 1}`, PERSONAL.id, `body ${index + 1}`));
    const r = rig({ collections: [PERSONAL], documents: many });
    const report = await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    expect(report.docsWritten).toBe(250);
    expect(r.api.requests.filter((request) => request.method === "documents.list").map((request) => [request.body.offset, request.body.limit, request.body.sort, request.body.direction])).toEqual([
      [0, 100, "createdAt", "ASC"],
      [100, 100, "createdAt", "ASC"],
      [200, 100, "createdAt", "ASC"],
    ]);
  });
});

describe("SyncEngine: two documents, one name", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();

  test("the second gets a short stable hash after the title, and keeps it across runs and after the first is gone", async () => {
    const notes = [document(1, "Notes", PERSONAL.id, "first"), document(2, "notes", PERSONAL.id, "second")];
    const r = createRig(tmp("collision"), { collections: [PERSONAL], documents: notes });
    rigs.push(r);
    r.settings.deletion.propagate = true;
    const targets = await r.resolve([whole("Personal")]);
    const suffixed = `Personal/notes.${hashOf(notes[1]!.id).slice(0, 4)}.md`;
    await r.engine(targets).reconcileAll("startup");
    expect(r.files()).toEqual(["Personal/Notes.md", suffixed]);
    expect(r.read("Personal/Notes.md")).toBe("# Notes\n\nfirst");
    expect(r.read(suffixed)).toBe("# notes\n\nsecond");

    const restarted = r.engine(targets);
    expect((await restarted.reconcileAll("startup")).docsWritten).toBe(0);
    expect(r.files()).toEqual(["Personal/Notes.md", suffixed]);

    // Gone without a trace in a later pass; a file written moments ago is given the benefit of the doubt.
    r.backdate();
    r.api.documents = [{ ...notes[1]!, revision: 4 }];
    const after = await restarted.reconcileAll("interval");
    expect(after).toMatchObject({ docsDeleted: 1, docsWritten: 0, errors: 0 });
    expect(r.files()).toEqual([suffixed]);
  });

  test("a kept copy of a deleted document still holds its name, so a new document with that title gets another", async () => {
    const r = createRig(tmp("kept"), { collections: [PERSONAL], documents: [document(1, "Notes", PERSONAL.id, "old")] });
    rigs.push(r);
    const targets = await r.resolve([whole("Personal")]);
    const engine = r.engine(targets);
    await engine.reconcileAll("startup");

    const second = `Personal/Notes.${hashOf(document(2, "", "").id).slice(0, 4)}.md`;
    r.api.documents = [{ ...document(1, "", ""), deletedAt: "2026-12-20T10:00:00.000Z", revision: 2 }, document(2, "Notes", PERSONAL.id, "new")];
    await engine.reconcileAll("interval");
    expect(r.files()).toEqual([second, "Personal/Notes.md"]);
    expect(r.read("Personal/Notes.md")).toBe("# Notes\n\nold");
    expect(r.read(second)).toBe("# Notes\n\nnew");

    // A name that was given stays, also after the kept copy is removed by hand.
    fs.rmSync(r.file("Personal/Notes.md"));
    await r.engine(targets).reconcileAll("interval");
    expect(r.files()).toEqual([second]);
  });

  test("a new document never takes the file of an older revision that differs only by case", async () => {
    const r = createRig(tmp("case"), {
      collections: [PERSONAL],
      documents: [document(1, "README", PERSONAL.id, "upper"), document(2, "readme", PERSONAL.id, "lower")],
    });
    rigs.push(r);
    await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    expect(r.files()).toEqual(["Personal/README.md", `Personal/readme.${hashOf(document(2, "", "").id).slice(0, 4)}.md`]);
    expect(r.read("Personal/README.md")).toBe("# README\n\nupper");
  });
});

describe("SyncEngine: files changed or left behind", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("conflict"), given);
    rigs.push(created);
    return created;
  };
  const edit = (r: Rig, file: string) => fs.writeFileSync(r.file(file), "written by hand\n");

  test("a file edited by hand is replaced in overwrite mode, which is the default", async () => {
    const r = rig();
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    edit(r, "Personal/Agents.md");
    r.api.documents = r.api.documents.map((item) => (item.id === agents().id ? { ...item, text: "second", revision: 2 } : item));

    const report = await engine.reconcileAll("interval");
    expect(report.docsWritten).toBe(1);
    expect(r.read("Personal/Agents.md")).toBe("# Agents.md\n\nsecond");
  });

  test("in skip mode a file edited by hand is left alone and reported; the record keeps what was really synced", async () => {
    const r = rig();
    r.settings.conflict.mode = "skip";
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    edit(r, "Personal/Agents.md");
    r.api.documents = r.api.documents.map((item) => (item.id === agents().id ? { ...item, text: "second", revision: 2 } : item));

    const report = await engine.reconcileAll("interval");
    expect(report.targets[0]).toMatchObject({ written: 0, skipped: 1, unchanged: 1 });
    expect(r.read("Personal/Agents.md")).toBe("written by hand\n");
    expect(r.store.getDocument(agents().id)).toMatchObject({ revision: 1, contentHash: hashOf("# Agents.md\n\nagent body") });
    expect(r.logLines().some((line) => line.msg === "document not written: the local file changed after the last sync and conflict.mode is skip")).toBe(true);

    // Once the hand-made edit is gone, Outline's change is written after all.
    fs.writeFileSync(r.file("Personal/Agents.md"), "# Agents.md\n\nagent body");
    expect((await engine.reconcileAll("interval")).docsWritten).toBe(1);
    expect(r.read("Personal/Agents.md")).toBe("# Agents.md\n\nsecond");
  });

  test("a file that was there before the first sync is replaced in overwrite mode", async () => {
    const r = rig();
    fs.mkdirSync(r.file("Personal"), { recursive: true });
    fs.writeFileSync(r.file("Personal/Agents.md"), "someone else's file\n");
    await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    expect(r.read("Personal/Agents.md")).toBe("# Agents.md\n\nagent body");
  });

  test("in skip mode a file from before the first sync is kept unless it already has the right content", async () => {
    const r = rig();
    r.settings.conflict.mode = "skip";
    fs.mkdirSync(r.file("Personal"), { recursive: true });
    fs.writeFileSync(r.file("Personal/Agents.md"), "someone else's file\n");
    fs.writeFileSync(r.file("Personal/Onboarding guide.md"), "# Onboarding guide\n\nwelcome");

    const report = await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    expect(report).toMatchObject({ docsWritten: 0, errors: 0 });
    expect(report.targets[0]).toMatchObject({ skipped: 1, unchanged: 1 });
    expect(r.read("Personal/Agents.md")).toBe("someone else's file\n");
    expect(r.store.getDocument(agents().id)).toBeUndefined();
    expect(r.store.getDocument(guide().id)).toMatchObject({ localPath: "Personal/Onboarding guide.md", revision: 1 });
  });

  test("a folder where a file should go is an error for that document only", async () => {
    const r = rig();
    fs.mkdirSync(r.file("Personal/Agents.md"), { recursive: true });
    const report = await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");
    expect(report).toMatchObject({ docsWritten: 1, errors: 1 });
    expect(report.targets[0]?.errors).toHaveLength(1);
    expect(report.targets[0]?.errors[0]).toContain('"Agents.md"');
    expect(r.read("Personal/Onboarding guide.md")).toBe("# Onboarding guide\n\nwelcome");
    expect(r.store.latestSyncRun()).toMatchObject({ docsWritten: 1, errors: 1 });
    expect(r.logLines().some((line) => line.msg === "document could not be synced")).toBe(true);
  });

  test("applying a document whose record is already marked deleted at that revision leaves it deleted", async () => {
    const r = rig();
    const targets = await r.resolve([whole("Personal")]);
    const engine = r.engine(targets);
    await engine.reconcileAll("startup");
    await engine.handler(delivery("documents.delete", { ...agents(), deletedAt: "2026-12-24T09:58:00.000Z", revision: 2 }));
    expect(r.store.getDocument(agents().id)).toMatchObject({ deletedAt: expect.any(String), revision: 2 });

    const result = engine.apply({ ...agents(), deletedAt: "2026-12-24T09:58:00.000Z", revision: 2 }, targets[0]!);
    expect(result.outcome).toBe("stale");
    expect(r.store.getDocument(agents().id)).toMatchObject({ deletedAt: expect.any(String), revision: 2 });
    expect(r.read("Personal/Agents.md")).toBe("# Agents.md\n\nagent body");
  });

  test("a stored path that now points outside the sync folder is refused, reported, and never touched", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    const outside = path.join(r.dir, "escaped.md");
    const row = r.store.getDocument(agents().id)!;
    r.store.upsertDocument({ ...row, localPath: "../escaped.md" });
    fs.writeFileSync(outside, "untouched\n");

    await engine.handler(delivery("documents.delete", { ...agents(), deletedAt: "2026-12-24T10:00:00.000Z", revision: 2 }));
    expect(r.store.eventCounts()).toEqual({ pending: 0, byOutcome: { failed: 1 } });
    expect(r.read("Personal/Agents.md")).toBe("# Agents.md\n\nagent body");
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched\n");
    expect(r.logText()).toContain("refusing to touch");

    const after = await engine.reconcileAll("interval");
    expect(after.errors).toBe(1);
    expect(fs.readFileSync(outside, "utf8")).toBe("untouched\n");
    expect(fs.readdirSync(r.dir).filter((name) => name.startsWith("escaped"))).toEqual(["escaped.md"]);
  });
});
