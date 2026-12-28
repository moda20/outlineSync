import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { LinkedDirectoryError, UnsafePathError } from "../../src/sync/errors";
import {
  atomicWrite,
  dirInside,
  fileInside,
  inspectFile,
  linkedFoldersInside,
  removeDirIfEmpty,
  removeFile,
  renameEntry,
  resolveSyncRoot,
  sha256,
} from "../../src/sync/files";
import { useTempDirs } from "../helpers";

const mode = (target: string) => fs.statSync(target).mode & 0o777;
const entries = (dir: string) => fs.readdirSync(dir).sort();

describe("fileInside and dirInside", () => {
  const tmp = useTempDirs();

  test("a file path resolves inside the root", () => {
    const root = tmp("inside");
    expect(fileInside(root, "a/b.md")).toBe(path.join(root, "a", "b.md"));
    expect(fileInside(root, "a/../b.md")).toBe(path.join(root, "b.md"));
  });

  test("a file path rejects everything that leaves the root, or that is the root itself", () => {
    const root = tmp("outside");
    for (const bad of ["", ".", "..", "a/..", "./.", "../x.md", "a/../../x.md", "/etc/passwd", "a\0b"]) {
      expect(() => fileInside(root, bad), JSON.stringify(bad)).toThrow(UnsafePathError);
    }
  });

  test("a folder path may be the root itself, but never above it", () => {
    const root = tmp("dirs");
    expect(dirInside(root, "")).toBe(path.resolve(root));
    expect(dirInside(root, "a/..")).toBe(path.resolve(root));
    expect(() => dirInside(root, "..")).toThrow(UnsafePathError);
    expect(() => dirInside(root, "a/../..")).toThrow(UnsafePathError);
    expect(() => dirInside(root, "a\0")).toThrow(UnsafePathError);
  });

  test("a folder called ... or ..drafts is inside the root, unlike a check that only looks for two dots", () => {
    const root = tmp("dots");
    expect(fileInside(root, ".../a.md")).toBe(path.join(root, "...", "a.md"));
    expect(fileInside(root, "..drafts/a.md")).toBe(path.join(root, "..drafts", "a.md"));
  });

  test("a stored path that now climbs out is refused, and the check is a pure one: nothing is touched", () => {
    const root = tmp("stored");
    const outside = path.join(path.dirname(root), "outside.md");
    expect(() => fileInside(root, "Personal/../../outside.md")).toThrow('"Personal/../../outside.md" is not a path inside the sync root');
    expect(fs.existsSync(outside)).toBe(false);
  });
});

describe("linked folders inside the sync root", () => {
  const tmp = useTempDirs();

  test("a folder on the way to a file that is a link is refused, with the path and the link named", () => {
    const root = tmp("linked");
    const elsewhere = tmp("elsewhere");
    fs.mkdirSync(path.join(root, "Personal"));
    fs.symlinkSync(elsewhere, path.join(root, "Personal", "Linked"));
    fs.symlinkSync(elsewhere, path.join(root, "Top"));

    const cases: Array<[string, string]> = [
      ["Personal/Linked/Notes.md", path.join(root, "Personal", "Linked")],
      ["Personal/Linked/deeper/Notes.md", path.join(root, "Personal", "Linked")],
      ["Top/Notes.md", path.join(root, "Top")],
    ];
    for (const [relative, link] of cases) {
      let caught: unknown;
      try {
        fileInside(root, relative);
      } catch (error) {
        caught = error;
      }
      expect(caught, relative).toBeInstanceOf(LinkedDirectoryError);
      expect((caught as LinkedDirectoryError).relative).toBe(relative);
      expect((caught as LinkedDirectoryError).link).toBe(link);
      expect((caught as LinkedDirectoryError).message).toContain(JSON.stringify(relative));
      expect((caught as LinkedDirectoryError).message).toContain(link);
      expect((caught as LinkedDirectoryError).name).toBe("LinkedDirectoryError");
    }
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    // Siblings that are real folders are not affected, and a folder that is not there yet is fine.
    expect(fileInside(root, "Personal/Notes.md")).toBe(path.join(root, "Personal", "Notes.md"));
    expect(fileInside(root, "Personal/New/Notes.md")).toBe(path.join(root, "Personal", "New", "Notes.md"));
  });

  test("a link at the file itself is still allowed: a write replaces it and never follows it", () => {
    const root = tmp("file-link");
    const victim = path.join(tmp("victim"), "target.md");
    fs.writeFileSync(victim, "untouched");
    fs.symlinkSync(victim, path.join(root, "note.md"));
    const file = fileInside(root, "note.md");
    atomicWrite(file, "synced");
    expect(fs.readFileSync(file, "utf8")).toBe("synced");
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
  });

  test("a link to nowhere, or to a file, on the way is refused as well", () => {
    const root = tmp("dangling");
    fs.symlinkSync(path.join(root, "missing"), path.join(root, "Dangling"));
    fs.writeFileSync(path.join(root, "a-file"), "x");
    fs.symlinkSync(path.join(root, "a-file"), path.join(root, "ToFile"));
    expect(() => fileInside(root, "Dangling/Notes.md")).toThrow(LinkedDirectoryError);
    expect(() => fileInside(root, "ToFile/Notes.md")).toThrow(LinkedDirectoryError);
  });
});

describe("resolveSyncRoot", () => {
  const tmp = useTempDirs();

  test("is the real path of a sync folder that is itself a link, so that the link is not mistaken for one inside it", () => {
    const dir = tmp("root-link");
    const real = path.join(dir, "on-another-disk");
    fs.mkdirSync(real);
    fs.writeFileSync(path.join(real, "keep"), "x");
    const link = path.join(dir, "docs");
    fs.symlinkSync(real, link);

    const root = resolveSyncRoot(link);
    expect(root).toBe(fs.realpathSync(real));
    expect(root.startsWith(link)).toBe(false);
    // A file straight in the linked root goes to the real folder; a link below it is still refused.
    expect(fileInside(root, "Notes.md")).toBe(path.join(root, "Notes.md"));
    atomicWrite(fileInside(root, "Notes.md"), "written through the linked root");
    expect(fs.readFileSync(path.join(real, "Notes.md"), "utf8")).toBe("written through the linked root");
    fs.mkdirSync(path.join(real, "Personal"));
    fs.symlinkSync(dir, path.join(real, "Personal", "Linked"));
    expect(() => fileInside(root, "Personal/Linked/Notes.md")).toThrow(LinkedDirectoryError);
  });

  test("resolves the part of the path that exists when the folder is not there yet", () => {
    const dir = tmp("not-yet");
    const parent = path.join(dir, "data");
    fs.mkdirSync(parent);
    const link = path.join(dir, "linked-parent");
    fs.symlinkSync(parent, link);

    expect(resolveSyncRoot(path.join(link, "docs"))).toBe(path.join(fs.realpathSync(parent), "docs"));
    expect(resolveSyncRoot(path.join(link, "a", "b", "c"))).toBe(path.join(fs.realpathSync(parent), "a", "b", "c"));
  });

  test("the real path of a folder that exists is what the system says, and a path under a file is given as it is", () => {
    const root = tmp("plain");
    expect(resolveSyncRoot(root)).toBe(fs.realpathSync(root));
    const file = path.join(root, "a-file");
    fs.writeFileSync(file, "x");
    expect(resolveSyncRoot(path.join(file, "docs"))).toBe(path.join(fs.realpathSync(root), "a-file", "docs"));
  });
});

describe("linkedFoldersInside", () => {
  const tmp = useTempDirs();

  test("lists the links to folders below the sync root, and nothing else", () => {
    const root = tmp("scan");
    const outside = tmp("outside");
    const victim = path.join(outside, "victim.txt");
    fs.writeFileSync(victim, "untouched");
    fs.mkdirSync(path.join(root, "Personal", "Archive"), { recursive: true });
    fs.writeFileSync(path.join(root, "Personal", "Notes.md"), "x");
    fs.symlinkSync(outside, path.join(root, "Personal", "Linked"));
    fs.symlinkSync(outside, path.join(root, "Top"));
    fs.symlinkSync(victim, path.join(root, "Personal", "file-link.md"));
    fs.symlinkSync(path.join(outside, "nowhere"), path.join(root, "Personal", "Archive", "dangling"));
    fs.symlinkSync(path.join(root, "Personal", "Notes.md"), path.join(outside, "back")); // never followed, so not reported twice

    expect(linkedFoldersInside(root)).toEqual(["Personal/Archive/dangling", "Personal/Linked", "Top"]);
    expect(linkedFoldersInside(path.join(root, "missing"))).toEqual([]);
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    expect(mode(victim)).toBe(fs.statSync(victim).mode & 0o777);
  });
});

describe("atomicWrite", () => {
  const tmp = useTempDirs();

  test("creates the folders it needs, private, and a file readable by its owner only", () => {
    const root = tmp("create");
    atomicWrite(path.join(root, "a", "b", "note.md"), "hello");
    expect(fs.readFileSync(path.join(root, "a", "b", "note.md"), "utf8")).toBe("hello");
    expect(mode(path.join(root, "a"))).toBe(0o700);
    expect(mode(path.join(root, "a", "b"))).toBe(0o700);
    expect(mode(path.join(root, "a", "b", "note.md"))).toBe(0o600);
  });

  test("replaces what was there with a new file, and tightens a file that was readable by others", () => {
    const root = tmp("replace");
    const file = path.join(root, "note.md");
    fs.writeFileSync(file, "old", { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    const before = fs.statSync(file).ino;
    atomicWrite(file, "new");
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    expect(mode(file)).toBe(0o600);
    expect(fs.statSync(file).ino).not.toBe(before);
    expect(entries(root)).toEqual(["note.md"]);
  });

  test("a link planted at the target is replaced by the file; what it pointed to is left alone", () => {
    const root = tmp("link");
    const victim = path.join(root, "elsewhere.txt");
    fs.writeFileSync(victim, "untouched", { mode: 0o644 });
    fs.chmodSync(victim, 0o644);
    fs.symlinkSync(victim, path.join(root, "note.md"));
    atomicWrite(path.join(root, "note.md"), "synced");
    expect(fs.lstatSync(path.join(root, "note.md")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(root, "note.md"), "utf8")).toBe("synced");
    expect(fs.readFileSync(victim, "utf8")).toBe("untouched");
    expect(mode(victim)).toBe(0o644);
  });

  test("bytes go out as they are, so a content hash is taken over exactly what was written", () => {
    const root = tmp("bytes");
    const data = new Uint8Array([0, 1, 2, 250, 255]);
    atomicWrite(path.join(root, "raw.bin"), data);
    expect([...fs.readFileSync(path.join(root, "raw.bin"))]).toEqual([0, 1, 2, 250, 255]);
  });

  test("a write that cannot succeed leaves nothing behind and touches nothing else", () => {
    const root = tmp("failure");
    fs.writeFileSync(path.join(root, "a-file"), "keep");
    expect(() => atomicWrite(path.join(root, "a-file", "note.md"), "x")).toThrow();
    expect(entries(root)).toEqual(["a-file"]);
    expect(fs.readFileSync(path.join(root, "a-file"), "utf8")).toBe("keep");

    fs.mkdirSync(path.join(root, "a-folder"));
    fs.writeFileSync(path.join(root, "a-folder", "mine"), "mine");
    expect(() => atomicWrite(path.join(root, "a-folder"), "x")).toThrow();
    expect(entries(root)).toEqual(["a-file", "a-folder"]);
    expect(entries(path.join(root, "a-folder"))).toEqual(["mine"]);
  });
});

describe("inspectFile, removeFile, renameEntry", () => {
  const tmp = useTempDirs();

  test("inspectFile tells a missing file, the content of one, and something it cannot read", () => {
    const root = tmp("inspect");
    const file = path.join(root, "note.md");
    expect(inspectFile(file)).toEqual({ kind: "missing" });
    atomicWrite(file, "body");
    expect(inspectFile(file)).toEqual({ kind: "content", hash: sha256("body") });

    fs.mkdirSync(path.join(root, "folder"));
    expect(inspectFile(path.join(root, "folder"))).toEqual({ kind: "unreadable" });
    fs.symlinkSync(path.join(root, "nowhere"), path.join(root, "dangling"));
    expect(inspectFile(path.join(root, "dangling"))).toEqual({ kind: "unreadable" });
  });

  test("inspectFile reads through a link to a file, which is the file a write would replace", () => {
    const root = tmp("through");
    atomicWrite(path.join(root, "target.md"), "target");
    fs.symlinkSync(path.join(root, "target.md"), path.join(root, "link.md"));
    expect(inspectFile(path.join(root, "link.md"))).toEqual({ kind: "content", hash: sha256("target") });
  });

  test("removeFile removes a file, accepts one that is already gone, and never removes a folder", () => {
    const root = tmp("remove");
    atomicWrite(path.join(root, "note.md"), "x");
    removeFile(path.join(root, "note.md"));
    expect(fs.existsSync(path.join(root, "note.md"))).toBe(false);
    expect(() => removeFile(path.join(root, "note.md"))).not.toThrow();
    fs.mkdirSync(path.join(root, "folder"));
    atomicWrite(path.join(root, "folder", "keep"), "keep");
    expect(() => removeFile(path.join(root, "folder"))).toThrow();
    expect(fs.readFileSync(path.join(root, "folder", "keep"), "utf8")).toBe("keep");
  });

  test("renameEntry renames, re-cases a name that differs only by case, and accepts a missing source", () => {
    const root = tmp("rename");
    atomicWrite(path.join(root, "notes.md"), "x");
    renameEntry(path.join(root, "notes.md"), path.join(root, "Notes.md"));
    expect(entries(root)).toEqual(["Notes.md"]);
    expect(() => renameEntry(path.join(root, "gone"), path.join(root, "still-gone"))).not.toThrow();
    expect(entries(root)).toEqual(["Notes.md"]);
  });
});

describe("removeDirIfEmpty", () => {
  const tmp = useTempDirs();

  test("removes a folder only when it is empty", () => {
    const root = tmp("empty");
    fs.mkdirSync(path.join(root, "a", "b"), { recursive: true });
    expect(removeDirIfEmpty(path.join(root, "a", "b"))).toBe(true);
    atomicWrite(path.join(root, "a", "mine"), "mine");
    expect(removeDirIfEmpty(path.join(root, "a"))).toBe(false);
    expect(fs.existsSync(path.join(root, "a", "mine"))).toBe(true);
  });

  test("a folder that is not there, or a path that is a file, is left alone", () => {
    const root = tmp("not-there");
    expect(removeDirIfEmpty(path.join(root, "missing"))).toBe(false);
    atomicWrite(path.join(root, "file"), "x");
    expect(removeDirIfEmpty(path.join(root, "file"))).toBe(false);
    expect(fs.existsSync(path.join(root, "file"))).toBe(true);
  });
});

describe("sha256", () => {
  test("is the hex digest of the text as UTF-8, or of the bytes as they are", () => {
    expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256("é")).toBe(sha256(new TextEncoder().encode("é")));
    expect(sha256("a")).not.toBe(sha256(new TextEncoder().encode("a\n")));
  });
});
