import { createHash } from "node:crypto";

export const MAX_TITLE_BYTES = 200;
// The longest file name a volume takes: 255 bytes on Linux, 255 characters on APFS, so bytes are the tighter limit.
const MAX_FILE_NAME_BYTES = 255;
const DOCUMENT_EXTENSION = ".md";
export const COLLISION_HASH_LENGTHS: readonly number[] = [4, 6, 8, 12, 16, 32, 64];

const UNTITLED = "_untitled";
// Separators and the characters Windows and shells cannot take in a name, the C0 and C1 controls,
// the bidi controls that can make a name read as something else, and a byte-order mark.
const FORBIDDEN = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/gu;
// Half of a surrogate pair reaches a file system as U+FFFD, so two titles could share one name.
const LONE_SURROGATE = /[\ud800-\udfff]/gu;
// Windows drops these from the end of a name and then cannot find the file.
const TRAILING = /[. ]+$/u;
const RESERVED = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/iu;

export function sanitizeTitle(title: string, maxBytes: number = MAX_TITLE_BYTES): string {
  const cleaned = replacePlaneEnds(title.normalize("NFC")).replace(FORBIDDEN, "_").replace(LONE_SURROGATE, "_").replace(TRAILING, "").trim();
  return reserve(cut(cleaned, maxBytes));
}

// Two names that a case-insensitive disk finds as one are compared as one. That disk matches by
// Unicode case folding, which is wider than lower-casing: to APFS "ss", "SS", "ß" and "ẞ" are one
// name, and so are "fi" and "ﬁ", "μ" and "µ", "s" and "ſ".
const FOLD_ROUNDS = 3;

export function pathKey(relative: string): string {
  let key = "";
  for (const character of relative.normalize("NFD")) key += folded(character);
  return key;
}

function folded(character: string): string {
  // The dotless "ı" folds onto "i" only in Turkish; the disk keeps it apart.
  if (character === "\u0131") return character;
  for (let round = 0; round < FOLD_ROUNDS; round++) {
    // The small form where there is one; a letter without one folds like its capital ("ς" like "Σ").
    const next = character === character.toLowerCase() ? character.toUpperCase().toLowerCase() : character.toLowerCase();
    if (next === character) break;
    character = next;
  }
  return character;
}

export function fold(value: string): string {
  return value.normalize("NFC").trim().toLowerCase();
}

export function parentOf(relative: string): string {
  const cut = relative.lastIndexOf("/");
  return cut === -1 ? "" : relative.slice(0, cut);
}

export function baseOf(relative: string): string {
  return relative.slice(relative.lastIndexOf("/") + 1);
}

export function joinRelative(dir: string, file: string): string {
  return dir === "" ? file : `${dir}/${file}`;
}

export function documentFile(title: string): string {
  return `${stemOf(title)}${DOCUMENT_EXTENSION}`;
}

// The longest hash would take a 200-byte title past what a file name may hold, so the title gives way to it.
export function collisionFile(title: string, documentId: string, hashLength: number): string {
  const hash = createHash("sha256").update(documentId, "utf8").digest("hex").slice(0, hashLength);
  const room = MAX_FILE_NAME_BYTES - Buffer.byteLength(`.${hash}${DOCUMENT_EXTENSION}`);
  return `${cut(stemOf(title), room)}.${hash}${DOCUMENT_EXTENSION}`;
}

export function fileMatchesTitle(file: string, title: string, documentId: string): boolean {
  if (file === documentFile(title)) return true;
  return COLLISION_HASH_LENGTHS.some((length) => file === collisionFile(title, documentId, length));
}

// A title that already ends in ".md", which many documents about files do, is the file name itself.
function stemOf(title: string): string {
  return sanitizeTitle(title).replace(/\.md$/iu, "");
}

function cut(name: string, maxBytes: number): string {
  if (Buffer.byteLength(name, "utf8") <= maxBytes) return name;
  let kept = "";
  let used = 0;
  for (const character of name) {
    const bytes = Buffer.byteLength(character, "utf8");
    if (used + bytes > maxBytes) break;
    kept += character;
    used += bytes;
  }
  return kept.replace(TRAILING, "").trimEnd();
}

function reserve(name: string): string {
  if (name === "") return UNTITLED;
  return RESERVED.test(name) ? `_${name}` : name;
}

// The last two code points of every plane are refused by APFS as an illegal byte sequence.
function replacePlaneEnds(title: string): string {
  let out = "";
  for (const character of title) out += ((character.codePointAt(0) ?? 0) & 0xfffe) === 0xfffe ? "_" : character;
  return out;
}
