import fs from "node:fs";
import path from "node:path";
import { SqliteDatabase as Database } from "../../src/store/driver";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { runSync } from "../../src/app/run";
import { loadConfig } from "../../src/config/loader";
import { removeStaleTemporaryFiles } from "../../src/sync/files";
import { collisionFile, pathKey } from "../../src/sync/naming";
import type { SyncTarget } from "../../src/sync/resolve";
import { ENV_WITH_SECRETS, MAC, useCleanSecrets, useTempDirs, waitFor, writeConfig } from "../helpers";
import { API_ORIGIN, OutlineApi, collection, document, uuid, type OutlineState } from "../fixtures/outline-api";
import { createRig, delivery, settled, useRigs, type Rig } from "../fixtures/sync-rig";

// Names that a disk matching by Unicode case folding (APFS) finds as one file.
const ONE_NAME: string[][] = [
  ["ss", "SS", "ß", "ẞ"],
  ["σ", "Σ", "ς"],
  ["fi", "FI", "ﬁ"],
  ["ff", "FF", "ﬀ"],
  ["μ", "Μ", "µ"],
  ["s", "S", "ſ"],
  ["s\u0307", "ṡ", "Ṡ", "ẛ"],
  ["θ", "Θ", "ϑ"],
  ["ἀι", "ᾀ", "ᾈ"],
  ["ǆ", "Ǆ", "ǅ"],
  ["e\u0301", "é", "É"],
];
// A disk keeps these apart, although a wider folding would not.
const APART: string[][] = [
  ["ı", "i"],
  ["ı", "I"],
  ["İ", "i"],
  ["①", "1"],
  ["²", "2"],
  ["Ǆ", "DŽ"],
  ["ǅ", "Dž"],
];

const REAL_FETCH = globalThis.fetch;
const PERSONAL = collection(1, "Personal");
const whole = (ref: string, file?: string): SyncTarget => ({ kind: "collection", collection: ref, ...(file === undefined ? {} : { path: file }) });
const single = (ref: string, collection: string): SyncTarget => ({ kind: "document", collection, document: ref });
// Larger than any process number, so nothing answers for it.
const DEAD_PID = 2147483646;
const leftover = (pid: number | string = DEAD_PID): string => `.${pid}.0123456789ab.tmp`;
const DELETED_AT = "2026-12-24T10:00:00.000Z";

describe("pathKey", () => {
  const tmp = useTempDirs();

  test.each(ONE_NAME)("gives one key to every spelling the disk finds as one file: %j", (...names: string[]) => {
    expect(names.map((name) => pathKey(`Personal/${name}.md`)).every((key) => key === pathKey(`Personal/${names[0]}.md`))).toBe(true);
  });

  test.each(APART)("keeps names apart that the disk keeps apart: %j", (...names: string[]) => {
    expect(new Set(names.map((name) => pathKey(`Personal/${name}.md`))).size).toBe(names.length);
  });

  test("agrees with the disk itself on what is one file name", () => {
    const root = tmp("fold");
    const file = (name: string) => path.join(root, `${name}.md`);
    const inode = (name: string) => fs.statSync(file(name)).ino;
    const create = (name: string) => fs.writeFileSync(file(name), name);
    create("A");
    create("a");
    // A case-sensitive disk keeps every name apart, and a disk with simple folding keeps "ss" and "ß" apart.
    if (inode("A") !== inode("a")) return;
    create("ss");
    create("ß");
    if (inode("ss") !== inode("ß")) return;
    for (const group of [...ONE_NAME, ...APART]) {
      const same = ONE_NAME.includes(group);
      create(group[0]!);
      for (const name of group.slice(1)) {
        create(name);
        expect(inode(name) === inode(group[0]!), `${JSON.stringify(name)} vs ${JSON.stringify(group[0])}`).toBe(same);
      }
    }
  });
});

describe("SyncEngine: names the disk finds as one", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (given: OutlineState): Rig => {
    const created = createRig(tmp("engine"), given);
    rigs.push(created);
    return created;
  };
  const strasse = () => document(1, "Strasse", PERSONAL.id, "doc one");
  const sharp = () => document(2, "Straße", PERSONAL.id, "doc two");

  test("two documents whose titles are one file name to the disk each keep a file of their own", async () => {
    const r = rig({ collections: [PERSONAL], documents: [strasse(), sharp()] });
    const engine = r.engine(await r.resolve([whole("Personal")]));

    const report = await engine.reconcileAll("startup");

    const second = collisionFile("Straße", sharp().id, 4);
    expect(report.errors).toBe(0);
    expect(r.files()).toEqual(["Personal/Strasse.md", `Personal/${second}`]);
    expect(r.read("Personal/Strasse.md")).toBe("# Strasse\n\ndoc one");
    expect(r.read(`Personal/${second}`)).toBe("# Straße\n\ndoc two");
    expect(r.store.getDocument(strasse().id)?.localPath).toBe("Personal/Strasse.md");
    expect(r.store.getDocument(sharp().id)?.localPath).toBe(`Personal/${second}`);
    expect(await engine.reconcileAll("interval")).toMatchObject({ docsWritten: 0, docsDeleted: 0, errors: 0 });
    expect(r.files()).toEqual(["Personal/Strasse.md", `Personal/${second}`]);
  });
});

describe("SyncEngine: the sync folder itself", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (): Rig => {
    const created = createRig(tmp("engine"), { collections: [PERSONAL], documents: [document(1, "Only", PERSONAL.id, "body")] });
    rigs.push(created);
    return created;
  };

  test("stays when the last document of a collection writing straight into it is deleted", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal", ".")]));
    await engine.reconcileAll("startup");
    expect(r.files()).toEqual(["Only.md"]);

    r.api.documents[0]!.deletedAt = DELETED_AT;
    await engine.reconcileAll("interval");

    expect(r.files()).toEqual([]);
    expect(fs.existsSync(r.root)).toBe(true);
  });

  test("stays when that collection is deleted in Outline", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal", ".")]));
    await engine.reconcileAll("startup");

    await engine.handler(delivery("collections.delete", { ...PERSONAL, deletedAt: DELETED_AT }));

    expect(r.files()).toEqual([]);
    expect(fs.existsSync(r.root)).toBe(true);
  });

  test("stays when a stored path reaches a file through a folder and back up, which is the root after it is resolved", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([whole("Personal", ".")]));
    await engine.reconcileAll("startup");
    const tampered = new Database(r.store.path);
    tampered.query("UPDATE documents SET local_path = ? WHERE id = ?").run("Personal/../Only.md", uuid(1, "b"));
    tampered.close();

    r.api.documents[0]!.deletedAt = DELETED_AT;
    await engine.reconcileAll("interval");

    expect(r.files()).toEqual([]);
    expect(fs.existsSync(r.root)).toBe(true);
  });
});

describe("reconcile: an answer older than an event", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const rig = (): Rig => {
    const created = createRig(tmp("engine"), { collections: [PERSONAL], documents: [document(1, "Agents", PERSONAL.id, "agent body")] });
    rigs.push(created);
    return created;
  };

  test("a document restored while a pass is asking Outline about it is not removed by the pass's not-found answer", async () => {
    const r = rig();
    r.settings.deletion.propagate = true;
    const engine = r.engine(await r.resolve([single("Agents", "Personal")]));
    await engine.reconcileAll("startup");
    let release: () => void = () => undefined;
    r.api.hold = { "documents.info": () => new Promise<void>((resolve) => (release = resolve)) };
    r.api.failures = { "documents.info": 404 };

    const pass = engine.reconcileAll("interval");
    await settled();
    await engine.handler(delivery("documents.restore", { ...document(1, "Agents", PERSONAL.id, "restored"), revision: 2 }));
    expect(r.read("Personal/Agents.md")).toBe("# Agents\n\nrestored");
    release();
    r.api.hold = {};
    await pass;

    expect(r.files()).toEqual(["Personal/Agents.md"]);
    expect(r.read("Personal/Agents.md")).toBe("# Agents\n\nrestored");
    expect(r.store.getDocument(uuid(1, "b"))).toMatchObject({ deletedAt: null, revision: 2 });
  });
});

describe("debounce bounds", () => {
  const rigs = useRigs();
  const tmp = useTempDirs();
  const HELD = 2000;

  test("a change for a document beyond what the engine holds is handled at once instead of kept", async () => {
    const created = createRig(tmp("engine"), { collections: [PERSONAL], documents: [] });
    rigs.push(created);
    const engine = created.engine(await created.resolve([whole("Personal")]));
    const recorded = () => created.query<{ readonly total: number }>("SELECT count(*) AS total FROM webhook_events")[0]!.total;

    // An update whose model is incomplete waits for the quiet period before Outline is asked about it.
    for (let index = 1; index <= HELD + 1; index++) {
      void engine.handler(delivery("documents.update", { id: `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}` }));
    }
    await settled();

    expect(created.scheduler.pending).toBe(HELD);
    expect(recorded()).toBe(1);
    created.scheduler.advance(1500);
    await waitFor(() => recorded() === HELD + 1, "every change to be handled", 20_000);
    expect(created.scheduler.pending).toBe(0);
  });
});

describe("removeStaleTemporaryFiles", () => {
  const tmp = useTempDirs();

  test("removes what a write left behind, and nothing else", () => {
    const root = tmp("leftovers");
    const put = (relative: string): string => {
      const file = path.join(root, ...relative.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "half a document");
      return file;
    };
    const gone = put(`Personal/${leftover()}`);
    const nested = put(`a/b/${leftover()}`);
    const running = put(`Personal/${leftover(process.pid)}`);
    const document = put("Personal/.123.abcdefabcdef.tmp.md");
    const other = put("Personal/.1234.abcdefabcdef.tmp.bak");
    const short = put("Personal/.1234.abcdefabcde.tmp");
    const plain = put("Personal/Agents.md");
    const folder = path.join(root, "Personal", leftover(777));
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "keep"), "not empty");
    const elsewhere = path.join(tmp("elsewhere"), leftover());
    fs.writeFileSync(elsewhere, "someone else's");
    const link = path.join(root, "Linked", leftover());
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(elsewhere, link);
    const outside = tmp("outside");
    fs.writeFileSync(path.join(outside, leftover()), "behind a linked folder");
    fs.symlinkSync(outside, path.join(root, "LinkedFolder"));

    expect(removeStaleTemporaryFiles(root)).toBe(2);
    expect(fs.existsSync(gone)).toBe(false);
    expect(fs.existsSync(nested)).toBe(false);
    for (const kept of [running, document, other, short, plain, folder, path.join(folder, "keep"), link, elsewhere, path.join(outside, leftover())]) {
      expect(fs.existsSync(kept), kept).toBe(true);
    }
    expect(removeStaleTemporaryFiles(path.join(root, "missing"))).toBe(0);
  });
});

describe("the sync command and leftover temporary files", () => {
  const tmp = useTempDirs();
  useCleanSecrets();
  const spies: ReturnType<typeof spyOn>[] = [];
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
  });

  test("removes what an interrupted write left behind before it writes, and says so in the log", async () => {
    const dir = tmp("app");
    const source = [
      "server:",
      "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
      "outline:",
      "  apiKey: ${OUTLINE_API_KEY}",
      `  baseUrl: ${API_ORIGIN}`,
      "sync:",
      "  rootDir: ./docs",
      "  targets:",
      "    - kind: collection",
      "      collection: Personal",
      "storage:",
      "  sqlitePath: ./data/state.sqlite",
      "log:",
      "  level: debug",
      "  dir: ./logs",
      "",
    ].join("\n");
    const loaded = loadConfig({ configPath: writeConfig(dir, source), env: ENV_WITH_SECRETS, runtime: { ...MAC, home: dir }, cwd: dir });
    const api = new OutlineApi({ collections: [PERSONAL], documents: [document(1, "Agents.md", PERSONAL.id, "agent body")] });
    const spy = spyOn(globalThis, "fetch");
    spy.mockImplementation(Object.assign(api.fetch, { preconnect: REAL_FETCH.preconnect }) as typeof fetch);
    spies.push(spy);
    const stale = path.join(dir, "docs", "Personal", leftover());
    fs.mkdirSync(path.dirname(stale), { recursive: true });
    fs.writeFileSync(stale, "half a document");
    const out: string[] = [];
    const err: string[] = [];

    const code = await runSync(loaded.config, { out: (text) => void out.push(text), err: (text) => void err.push(text) });

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.readFileSync(path.join(dir, "docs", "Personal", "Agents.md"), "utf8")).toBe("# Agents.md\n\nagent body");
    expect(fs.readFileSync(path.join(dir, "logs", "app.log"), "utf8")).toContain("temporary files left behind by an interrupted write were removed");
  });
});
