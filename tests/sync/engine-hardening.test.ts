import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { SyncTarget } from "../../src/sync/resolve";
import { useTempDirs } from "../helpers";
import { collection, document, uuid, type ApiDocument, type OutlineState } from "../fixtures/outline-api";
import { createRig, delivery, settled, useRigs, type Rig } from "../fixtures/sync-rig";

const PERSONAL = collection(1, "Personal");
const WORK = collection(2, "Work");
const agents = (): ApiDocument => document(1, "Agents.md", PERSONAL.id, "agent body");
const guide = (): ApiDocument => document(2, "Guide", PERSONAL.id, "welcome");
const state = (): OutlineState => ({ collections: [PERSONAL, WORK], documents: [agents(), guide()] });

const whole = (ref: string): SyncTarget => ({ kind: "collection", collection: ref });
const single = (ref: string, file?: string): SyncTarget => ({ kind: "document", collection: "Personal", document: ref, ...(file === undefined ? {} : { path: file }) });

describe("SyncEngine: linked folders", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState = state()): Rig => {
    const created = createRig(tmp("linked"), given);
    rigs.push(created);
    return created;
  };
  const outside = (): string => tmp("outside");

  test("a document is never written through a folder inside the sync root that is a link; the error names the path", async () => {
    const r = rig();
    const elsewhere = outside();
    fs.mkdirSync(r.root, { recursive: true });
    const linked = path.join(r.root, "Personal");
    fs.symlinkSync(elsewhere, linked);

    const report = await r.engine(await r.resolve([whole("Personal")])).reconcileAll("startup");

    expect(report.errors).toBe(2);
    expect(report.targets[0]?.errors).toEqual([
      expect.stringContaining('refusing to touch "Personal/Agents.md"'),
      expect.stringContaining('refusing to touch "Personal/Guide.md"'),
    ]);
    for (const message of report.targets[0]?.errors ?? []) {
      expect(message).toContain("is a symbolic link to a folder");
      expect(message).toContain(linked);
    }
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    expect(r.store.docCounts().active).toBe(0);
    expect(r.logText()).toContain("document could not be synced");
  });

  test("a link deeper down is refused too, and only for the documents that go through it", async () => {
    const r = rig();
    const elsewhere = outside();
    const deep = path.join(r.root, "deep");
    fs.mkdirSync(deep, { recursive: true });
    fs.symlinkSync(elsewhere, path.join(deep, "linked"));
    const targets = await r.resolve([whole("Personal"), single("Agents.md", "deep/linked/Agents.md")]);

    const report = await r.engine(targets).reconcileAll("startup");

    // The document is met in the collection's pass and in its own, and refused both times.
    expect(report.errors).toBe(2);
    expect(report.targets.map((line) => line.errors[0])).toEqual([
      expect.stringContaining('refusing to touch "deep/linked/Agents.md"'),
      expect.stringContaining('refusing to touch "deep/linked/Agents.md"'),
    ]);
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    // The walk of the folder sees the link itself as one entry, not as what it points to.
    expect(r.files()).toEqual(["Personal/Guide.md", "deep/linked"]);
  });

  test("a removal through a folder that became a link is refused, and the file behind the link is left alone", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const targets = await r.resolve([whole("Personal")]);
    await r.engine(targets).reconcileAll("startup");
    const elsewhere = outside();
    const keep = path.join(elsewhere, "Agents.md");
    fs.writeFileSync(keep, "someone else's file");
    fs.rmSync(r.file("Personal"), { recursive: true });
    fs.symlinkSync(elsewhere, r.file("Personal"));
    const restarted = r.engine(targets);

    await restarted.handler(delivery("documents.delete", { ...agents(), deletedAt: "2026-12-24T10:00:00.000Z", revision: 2 }));
    expect(fs.readFileSync(keep, "utf8")).toBe("someone else's file");
    expect(r.store.eventCounts()).toMatchObject({ byOutcome: { failed: 1 } });
    expect(r.store.getDocument(agents().id)?.deletedAt).toBeNull();

    // Both documents are still listed, and both go through the link.
    const report = await restarted.reconcileAll("interval");
    expect(report.errors).toBe(2);
    expect(report.targets[0]?.errors?.[0]).toContain('refusing to touch "Personal/Agents.md"');
    expect(fs.readFileSync(keep, "utf8")).toBe("someone else's file");
    expect(fs.readdirSync(elsewhere)).toEqual(["Agents.md"]);
  });

  test("the sync root itself may be a link to another place; it is resolved once and written through", async () => {
    const r = rig({ collections: [PERSONAL], documents: [agents()] });
    const elsewhere = outside();
    fs.symlinkSync(elsewhere, r.root);

    const engine = r.engine(await r.resolve([whole("Personal")]));
    expect((await engine.reconcileAll("startup")).errors).toBe(0);
    expect(fs.readFileSync(path.join(elsewhere, "Personal", "Agents.md"), "utf8")).toBe("# Agents.md\n\nagent body");

    // A link below the linked root is still a link inside the sync root.
    fs.rmSync(path.join(elsewhere, "Personal"), { recursive: true });
    fs.symlinkSync(r.dir, path.join(elsewhere, "Personal"));
    const report = await engine.reconcileAll("interval");
    expect(report.errors).toBe(1);
    expect(fs.existsSync(path.join(r.dir, "Agents.md"))).toBe(false);
  });
});

describe("SyncEngine: names the disk refuses or cannot hold", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();

  test("titles with code points APFS refuses become names with a placeholder, and are written", async () => {
    const created = createRig(tmp("plane-end"), {
      collections: [PERSONAL],
      documents: [
        document(1, "Bad\ufffeName", PERSONAL.id, "one"),
        document(2, `End\u{10ffff}`, PERSONAL.id, "two"),
        document(3, `Lone\uD800half`, PERSONAL.id, "three"),
      ],
    });
    rigs.push(created);
    const report = await created.engine(await created.resolve([whole("Personal")])).reconcileAll("startup");

    expect(report.errors).toBe(0);
    expect(created.files()).toEqual(["Personal/Bad_Name.md", "Personal/End_.md", "Personal/Lone_half.md"]);
    // The file name is corrected; the text keeps the title as Outline has it.
    expect(created.read("Personal/End_.md")).toBe(`# End\u{10ffff}\n\ntwo`);
  });

  test("eight documents with one title of 200 bytes each get a name that a file system accepts", async () => {
    const title = "x".repeat(200);
    const many = Array.from({ length: 8 }, (_, index) => document(index + 1, title, PERSONAL.id, `body ${index + 1}`));
    const created = createRig(tmp("long-names"), { collections: [PERSONAL], documents: many });
    rigs.push(created);
    const report = await created.engine(await created.resolve([whole("Personal")])).reconcileAll("startup");

    expect(report.errors).toBe(0);
    expect(report.docsWritten).toBe(8);
    const files = created.files();
    expect(files).toHaveLength(8);
    expect(new Set(files).size).toBe(8);
    for (const file of files) {
      expect(file.startsWith(`Personal/${title.slice(0, 187)}`)).toBe(true);
      expect(Buffer.byteLength(file.slice("Personal/".length))).toBeLessThanOrEqual(255);
    }
    // The name each one got stays with it.
    expect((await created.engine(await created.resolve([whole("Personal")])).reconcileAll("interval")).docsWritten).toBe(0);
    expect(created.files()).toEqual(files);
  });
});

describe("SyncEngine: what a webhook notes", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  // The engine keeps at most this many notes; a sender that holds the webhook secret cannot grow them past it.
  const CAP = 10_000;

  test("junk ids beyond the cap do not grow the list of changes since the last pass", async () => {
    const created = createRig(tmp("junk"), { collections: [PERSONAL], documents: [agents()] });
    rigs.push(created);
    const engine = created.engine(await created.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    expect(engine.trackedChanges).toBe(0);

    for (let index = 1; index <= CAP + 500; index++) {
      void engine.handler(delivery("documents.permanent_delete", null, uuid(index, "c")));
    }
    await settled();

    expect(engine.trackedChanges).toBe(CAP);
    expect(created.files()).toEqual(["Personal/Agents.md"]);
  });

  test("the notes are cleared by a pass, and a document a webhook changed while no pass ran is still noted", async () => {
    const created = createRig(tmp("notes"), { collections: [PERSONAL], documents: [agents()] });
    rigs.push(created);
    const engine = created.engine(await created.resolve([whole("Personal")]));
    await engine.reconcileAll("startup");
    await engine.handler(delivery("documents.permanent_delete", null, agents().id));
    expect(engine.trackedChanges).toBe(1);
    await engine.reconcileAll("interval");
    expect(engine.trackedChanges).toBe(0);
  });
});
