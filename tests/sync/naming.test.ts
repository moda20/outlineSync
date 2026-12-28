import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  baseOf,
  COLLISION_HASH_LENGTHS,
  collisionFile,
  documentFile,
  fileMatchesTitle,
  fold,
  joinRelative,
  MAX_TITLE_BYTES,
  parentOf,
  pathKey,
  sanitizeTitle,
} from "../../src/sync/naming";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const digest = (id: string) => createHash("sha256").update(id, "utf8").digest("hex");
const RESERVED = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/iu;
// Everything a file name must never be or contain, whatever comes in.
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]|[\ud800-\udfff]|[\ufffe\uffff]|[\ud800-\udbff][\udffe-\udfff]/gu;

function assertSafe(name: string): void {
  expect(name).not.toBe("");
  expect(FORBIDDEN.test(name)).toBe(false);
  expect(name).not.toBe(".");
  expect(name).not.toBe("..");
  expect(name.endsWith(".")).toBe(false);
  expect(name.endsWith(" ")).toBe(false);
  expect(RESERVED.test(name)).toBe(false);
  expect(bytes(name)).toBeLessThanOrEqual(MAX_TITLE_BYTES);
}

describe("sanitizeTitle", () => {
  test.each([
    ["../../etc/passwd", ".._.._etc_passwd"],
    ["a/b\\c", "a_b_c"],
    ["a:b<c>d|e?f*g*h\"i", "a_b_c_d_e_f_g_h_i"],
    ["CON", "_CON"],
    ["con.txt", "_con.txt"],
    ["aux", "_aux"],
    ["NUL", "_NUL"],
    ["LPT1.md", "_LPT1.md"],
    ["COM\u00b9", "_COM\u00b9"],
    ["console", "console"],
    ["com0", "com0"],
    ["name...  ", "name"],
    [".", "_untitled"],
    ["..", "_untitled"],
    ["...", "_untitled"],
    ["", "_untitled"],
    ["   ", "_untitled"],
    ["\u0000", "_"],
    ["/", "_"],
    ["///", "___"],
    ["nul\u0000byte", "nul_byte"],
    ["tab\there", "tab_here"],
    ["line\nbreak", "line_break"],
    ["return\rmore", "return_more"],
    ["del\u007fete", "del_ete"],
    ["c\u0085ontroller", "c_ontroller"],
    ["exe\u202Efdp", "exe_fdp"],
    ["mark\u2066ed", "mark_ed"],
    ["bom\ufeffhere", "bom_here"],
    ["  padded  ", "padded"],
    [".hidden", ".hidden"],
    ["..drafts", "..drafts"],
    ["a\u200db", "a\u200db"],
  ])("%j becomes %j", (title, expected) => {
    expect(sanitizeTitle(title)).toBe(expected);
  });

  test("one spelling per character sequence: decomposed and composed accents give the same name", () => {
    const composed = "\u00e9clair";
    const decomposed = "e\u0301clair";
    expect(composed).not.toBe(decomposed);
    expect(sanitizeTitle(decomposed)).toBe(sanitizeTitle(composed));
    expect(sanitizeTitle(decomposed)).toBe("éclair");
  });

  test("half of a surrogate pair is replaced, a whole one is kept", () => {
    expect(sanitizeTitle("a\uD800b")).toBe("a_b");
    expect(sanitizeTitle("x\uDC00y")).toBe("x_y");
    expect(sanitizeTitle("\uDC00\uD800")).toBe("__");
    expect(sanitizeTitle("a😀b")).toBe("a😀b");
  });

  test("the last two code points of every plane, which APFS refuses, are replaced", () => {
    expect(sanitizeTitle("a\ufffeb\uffffc")).toBe("a_b_c");
    expect(sanitizeTitle(`x\u{1fffe}y\u{1ffff}z`)).toBe("x_y_z");
    expect(sanitizeTitle(`\u{10fffe}\u{10ffff}`)).toBe("__");
    // The noncharacters inside a plane are ordinary names to the disk, and the last real one too.
    expect(sanitizeTitle(`\u{fdd0}\u{fdef}\u{10fffd}`)).toBe(`\u{fdd0}\u{fdef}\u{10fffd}`);
  });

  test("cuts at 200 bytes without splitting a character", () => {
    expect(sanitizeTitle("a".repeat(250))).toBe("a".repeat(200));
    expect(sanitizeTitle("é".repeat(100))).toBe("é".repeat(100));
    expect(sanitizeTitle("é".repeat(101))).toBe("é".repeat(100));
    expect(sanitizeTitle("€".repeat(80))).toBe("€".repeat(66));
    expect(sanitizeTitle("😀".repeat(60))).toBe("😀".repeat(50));
    expect(sanitizeTitle(`${"a".repeat(199)}.b`)).toBe("a".repeat(199));
    expect(sanitizeTitle(`${"a".repeat(199)}. . b`, 202)).toBe("a".repeat(199));
  });

  test("a cut that leaves nothing, or a reserved name, is corrected", () => {
    expect(sanitizeTitle("...", 2)).toBe("_untitled");
    expect(sanitizeTitle("CON x", 3)).toBe("_CON");
    expect(sanitizeTitle("anything", 0)).toBe("_untitled");
  });

  test("thousands of hostile titles all become safe names", () => {
    const alphabet = "./\\<>:\"|?*\u0000\u001f\u007f\u009f .é\u0301😀\uD800\uDC00\u202e\ufeffconCONauxlpt1_-~abc\ufffe\uffff\u{1ffff}\u{10fffe}";
    let seed = 20261224;
    const next = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % max;
    };
    for (let round = 0; round < 5000; round++) {
      let title = "";
      const length = next(60);
      for (let index = 0; index < length; index++) title += alphabet[next(alphabet.length)];
      assertSafe(sanitizeTitle(title, [4, 10, 200][next(3)] ?? 200));
    }
  });
});

describe("path helpers", () => {
  test("pathKey folds case and accent spelling, so two names cannot be one file unnoticed", () => {
    expect(pathKey("Personal/Notes.md")).toBe(pathKey("personal/NOTES.MD"));
    expect(pathKey("a/e\u0301.md")).toBe(pathKey("a/\u00e9.md"));
    expect(pathKey("a/b.md")).not.toBe(pathKey("a/c.md"));
  });

  test("fold is for matching names given by people", () => {
    expect(fold("  Personal ")).toBe(fold("personal"));
    expect(fold("Caf\u00e9")).toBe(fold("cafe\u0301"));
  });

  test("parentOf, baseOf and joinRelative work on stored paths, which always use /", () => {
    expect(parentOf("Personal/Notes.md")).toBe("Personal");
    expect(parentOf("Notes.md")).toBe("");
    expect(baseOf("Personal/Notes.md")).toBe("Notes.md");
    expect(joinRelative("", "a.md")).toBe("a.md");
    expect(joinRelative("Personal", "a.md")).toBe("Personal/a.md");
  });

  test("documentFile ends in .md and never comes back empty", () => {
    expect(documentFile("Notes")).toBe("Notes.md");
    expect(documentFile("")).toBe("_untitled.md");
    expect(documentFile("a/b")).toBe("a_b.md");
  });

  test("a title that already ends in .md is the file name: it does not get a second extension", () => {
    expect(documentFile("Agents.md")).toBe("Agents.md");
    expect(documentFile("README.MD")).toBe("README.md");
    expect(documentFile("notes.markdown")).toBe("notes.markdown.md");
    expect(documentFile("CON.md")).toBe("_CON.md");
    expect(documentFile(" ")).toBe("_untitled.md");
  });

  test("collisionFile adds a short hash of the document id that stays the same across runs", () => {
    const id = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
    expect(collisionFile("Getting started", id, 4)).toBe(`Getting started.${digest(id).slice(0, 4)}.md`);
    expect(collisionFile("Getting started", id, 4)).toBe(collisionFile("Getting started", id, 4));
    expect(collisionFile("Getting started", id, 4)).not.toBe(collisionFile("Getting started", `${id}0`, 4));
    expect(collisionFile("a/b", id, 4)).toBe(`a_b.${digest(id).slice(0, 4)}.md`);
    expect(collisionFile("Agents.md", id, 4)).toBe(`Agents.${digest(id).slice(0, 4)}.md`);
  });

  test("no collision name is longer than a file name may be, whatever the title and the hash length", () => {
    const id = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
    for (const title of ["x".repeat(200), "é".repeat(100), "😀".repeat(50)]) {
      for (const length of COLLISION_HASH_LENGTHS) {
        const file = collisionFile(title, id, length);
        expect(Buffer.byteLength(file), `${file.length} ${length}`).toBeLessThanOrEqual(255);
        expect(file.endsWith(`.${digest(id).slice(0, length)}.md`)).toBe(true);
      }
    }
    // A short title keeps all of it; the longest hash eats into a long one.
    expect(collisionFile("Notes", id, 64)).toBe(`Notes.${digest(id)}.md`);
    expect(collisionFile("x".repeat(200), id, 4)).toBe(`${"x".repeat(200)}.${digest(id).slice(0, 4)}.md`);
    expect(collisionFile("x".repeat(200), id, 64)).toBe(`${"x".repeat(187)}.${digest(id)}.md`);
    expect(collisionFile("é".repeat(100), id, 64)).toBe(`${"é".repeat(93)}.${digest(id)}.md`);
  });

  test("fileMatchesTitle recognises the plain name and every suffixed name of the same document", () => {
    const id = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
    expect(fileMatchesTitle("Notes.md", "Notes", id)).toBe(true);
    expect(fileMatchesTitle("Agents.md", "Agents.md", id)).toBe(true);
    expect(fileMatchesTitle("Agents.md", "Agents", id)).toBe(true);
    for (const length of COLLISION_HASH_LENGTHS) expect(fileMatchesTitle(collisionFile("Notes", id, length), "Notes", id)).toBe(true);
    expect(fileMatchesTitle("Notes.0000.md", "Notes", id)).toBe(false);
    expect(fileMatchesTitle(`Notes.${digest(id).slice(0, 4)}.md`, "Notes", "another-document")).toBe(false);
    expect(fileMatchesTitle("Notes.md", "Other", id)).toBe(false);
  });
});
