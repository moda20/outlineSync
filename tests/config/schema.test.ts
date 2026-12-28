import { describe, expect, test } from "bun:test";
import { ConfigSchema, describePathProblem, escapesRoot } from "../../src/config/schema";
import { Transport } from "../../src/outline/transport";
import { FAKE_KEY, FAKE_SECRET } from "../helpers";

type Draft = Record<string, unknown>;

const minimal = {
  server: { webhookSecret: FAKE_SECRET },
  outline: { apiKey: FAKE_KEY },
  sync: { targets: [{ kind: "collection", collection: "Personal" }] },
};
const base = (): typeof minimal => structuredClone(minimal);

const withTarget = (target: Draft, extra: Draft = {}): Draft => ({ ...base(), sync: { targets: [target], ...extra } });

function omit(draft: Draft, ...keys: string[]): Draft {
  return Object.fromEntries(Object.entries(draft).filter(([key]) => !keys.includes(key)));
}

function failures(draft: unknown): Array<{ path: string; message: string }> {
  const result = ConfigSchema.safeParse(draft);
  if (result.success) return [];
  return result.error.issues.map((issue) => ({ path: issue.path.map(String).join("."), message: issue.message }));
}

const pathsOf = (draft: unknown) => failures(draft).map((failure) => failure.path);
const sortedPathsOf = (draft: unknown) => [...pathsOf(draft)].sort();
const messagesAt = (draft: unknown, path: string) =>
  failures(draft)
    .filter((failure) => failure.path === path)
    .map((failure) => failure.message);

const ESCAPE = 'path must stay inside rootDir (".." is not allowed)';

describe("ConfigSchema: accepted input", () => {
  test("accepts the minimal config and fills every default", () => {
    const result = ConfigSchema.parse(base());
    expect(result).toEqual({
      server: { host: "127.0.0.1", port: 48127, signatureMaxAgeMs: 300_000, webhookSecret: FAKE_SECRET },
      outline: { baseUrl: "https://app.getoutline.com", apiKey: FAKE_KEY },
      sync: {
        rootDir: "./docs",
        targets: [{ kind: "collection", collection: "Personal" }],
        reconcileIntervalSeconds: 300,
        includeTitleHeading: true,
        debounceMs: 1500,
        deletion: { propagate: false },
        conflict: { mode: "overwrite" },
      },
      storage: { sqlitePath: "auto" },
      log: { level: "info", dir: "auto", maxSize: "10m", keepFiles: 5, destination: "file" },
    });
  });

  test("treats an empty or null section as its defaults", () => {
    const draft = { ...base(), storage: null, log: {}, sync: { ...base().sync, deletion: null, conflict: undefined } };
    expect(ConfigSchema.safeParse(draft).success).toBe(true);
  });

  test("the Outline Cloud default is the API host, not the marketing site", () => {
    const result = ConfigSchema.parse(base());
    expect(result.outline.baseUrl).toBe("https://app.getoutline.com");
    expect(result.outline.baseUrl).not.toContain("www.");
  });

  test("trims an API key that was padded in the environment", () => {
    const result = ConfigSchema.parse({ ...base(), outline: { apiKey: `  ${FAKE_KEY}\n` } });
    expect(result.outline.apiKey).toBe(FAKE_KEY);
  });

  test("strips trailing slashes from baseUrl", () => {
    const result = ConfigSchema.parse({ ...base(), outline: { apiKey: FAKE_KEY, baseUrl: "https://outline.example.com///" } });
    expect(result.outline.baseUrl).toBe("https://outline.example.com");
  });

  test("accepts a port as a number or as digits", () => {
    for (const port of [1, 65535, "48127", 48127.0]) {
      const result = ConfigSchema.parse({ ...base(), server: { webhookSecret: FAKE_SECRET, port } });
      expect(result.server.port).toBe(Number(port));
    }
  });

  test("normalises a target path without changing where it points", () => {
    const normalised: Array<[string, string]> = [
      ["Personal/", "Personal"],
      ["./Personal", "Personal"],
      ["a//b/", "a/b"],
      ["a/./b", "a/b"],
      ["a/../b", "b"],
      ["a/..", "."],
      [".", "."],
      ["./", "."],
    ];
    for (const [given, stored] of normalised) {
      const result = ConfigSchema.parse(withTarget({ kind: "collection", collection: "Personal", path: given }));
      expect(result.sync.targets[0]?.path, given).toBe(stored);
    }
  });

  test("a null path means no path", () => {
    const result = ConfigSchema.parse(withTarget({ kind: "collection", collection: "Personal", path: null }));
    expect(result.sync.targets[0]?.path).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('"path"');
  });

  test("accepts the boundary values of the numeric settings", () => {
    for (const keepFiles of [1, 100]) {
      expect(ConfigSchema.safeParse({ ...base(), log: { keepFiles } }).success).toBe(true);
    }
    for (const maxSize of ["10m", "1k", "2G", "1024"]) {
      expect(ConfigSchema.safeParse({ ...base(), log: { maxSize } }).success).toBe(true);
    }
    for (const propagate of [true, false]) {
      expect(ConfigSchema.safeParse({ ...base(), sync: { ...base().sync, deletion: { propagate } } }).success).toBe(true);
    }
    for (const mode of ["overwrite", "skip"]) {
      expect(ConfigSchema.safeParse({ ...base(), sync: { ...base().sync, conflict: { mode } } }).success).toBe(true);
    }
  });
});

describe("ConfigSchema: unknown keys are rejected, never stripped", () => {
  test("an unknown top-level key is named, not ignored", () => {
    expect(failures({ ...base(), otlne: {} })).toEqual([{ path: "", message: 'Unrecognized key: "otlne"' }]);
  });

  test("a misspelt section name does not silently replace the real one", () => {
    const draft = { ...omit(base(), "outline"), outlin: { apiKey: FAKE_KEY } };
    expect(sortedPathsOf(draft)).toEqual(["", "outline.apiKey"]);
  });

  test("unknown key inside a section", () => {
    expect(pathsOf({ ...base(), server: { webhookSecret: FAKE_SECRET, prot: 3000 } })).toEqual(["server"]);
  });

  test("unknown key inside a target", () => {
    expect(pathsOf(withTarget({ kind: "collection", collection: "Personal", pat: "x" }))).toEqual(["sync.targets.0"]);
  });

  test("unknown key inside a nested section", () => {
    expect(pathsOf(withTarget({ kind: "collection", collection: "Personal" }, { deletion: { dele: true } }))).toEqual(["sync.deletion"]);
  });

  test("every unknown key is named in one report", () => {
    const root = failures({ ...base(), zzz: 1, aaa: 2 }).filter((failure) => failure.path === "");
    expect(root).toEqual([{ path: "", message: 'Unrecognized keys: "zzz", "aaa"' }]);
  });

  test("a __proto__ key is rejected and cannot pollute prototypes", () => {
    const draft = JSON.parse('{"__proto__": {"polluted": true}, "server": {"webhookSecret": "x"}}') as Draft;
    expect(failures(draft).filter((failure) => failure.path === "")).toEqual([{ path: "", message: 'Unrecognized key: "__proto__"' }]);
    expect(Object.hasOwn(draft, "__proto__")).toBe(true);
    expect((draft.server as { webhookSecret: string }).webhookSecret).toBe("x");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("ConfigSchema: types", () => {
  const bad: Array<[string, unknown, string[]]> = [
    ["string port", { ...base(), server: { webhookSecret: FAKE_SECRET, port: "abc" } }, ["server.port"]],
    ["boolean port", { ...base(), server: { webhookSecret: FAKE_SECRET, port: true } }, ["server.port"]],
    ["number host", { ...base(), server: { webhookSecret: FAKE_SECRET, host: 2130706433 } }, ["server.host"]],
    ["url as host", { ...base(), server: { webhookSecret: FAKE_SECRET, host: "http://0.0.0.0" } }, ["server.host"]],
    ["targets as object", { ...base(), sync: { targets: { kind: "collection" } } }, ["sync.targets"]],
    ["target as string", { ...base(), sync: { targets: ["Personal"] } }, ["sync.targets.0"]],
    ["string boolean", { ...base(), sync: { ...base().sync, deletion: { propagate: "yes" } } }, ["sync.deletion.propagate"]],
    ["unknown conflict mode", { ...base(), sync: { ...base().sync, conflict: { mode: "merge" } } }, ["sync.conflict.mode"]],
    ["string keepFiles", { ...base(), log: { keepFiles: "5" } }, ["log.keepFiles"]],
    ["unknown level", { ...base(), log: { level: "verbose" } }, ["log.level"]],
    ["uppercase level", { ...base(), log: { level: "INFO" } }, ["log.level"]],
    ["unknown destination", { ...base(), log: { destination: "stderr" } }, ["log.destination"]],
    ["numeric maxSize", { ...base(), log: { maxSize: 10485760 } }, ["log.maxSize"]],
    ["section as list", { ...base(), log: ["info"] }, ["log"]],
    ["root as array", [], [""]],
    ["root as string", "server: {}", [""]],
    ["root as null", null, [""]],
  ];
  for (const [label, draft, expected] of bad) {
    test(`rejects ${label}`, () => expect(sortedPathsOf(draft)).toEqual(expected));
  }

  test("a non-object root explains what the file must contain", () => {
    expect(messagesAt([], "")).toEqual(["the config file must contain a mapping of settings (key: value)"]);
  });
});

describe("ConfigSchema: server", () => {
  test("rejects ports outside 1-65535", () => {
    for (const port of [0, 70000, -1, 65536, 1.5, "0", "70000", "65536", "-1", "", "１２"]) {
      expect(pathsOf({ ...base(), server: { webhookSecret: FAKE_SECRET, port } })).toEqual(["server.port"]);
    }
  });

  test("rejects an empty host", () => {
    expect(pathsOf({ ...base(), server: { webhookSecret: FAKE_SECRET, host: "   " } })).toEqual(["server.host"]);
  });

  test("rejects a webhook secret that is too short", () => {
    expect(messagesAt({ ...base(), server: { webhookSecret: FAKE_SECRET.slice(0, 19) } }, "server.webhookSecret")).toEqual([
      "webhookSecret must be at least 20 characters",
    ]);
  });

  test("requires the webhook secret", () => {
    expect(messagesAt({ ...base(), server: {} }, "server.webhookSecret")).toEqual([
      "webhookSecret is required (at least 20 characters)",
    ]);
  });

  test("rejects a webhook secret with a line break or space inside", () => {
    const padded = [`${FAKE_SECRET}\n`, ` ${FAKE_SECRET}`, `${FAKE_SECRET.slice(0, 10)} ${FAKE_SECRET.slice(10)}`];
    for (const webhookSecret of padded) {
      expect(messagesAt({ ...base(), server: { webhookSecret } }, "server.webhookSecret")).toEqual([
        "webhookSecret must not contain spaces or line breaks (check the environment variable for a trailing newline)",
      ]);
    }
  });
});

describe("ConfigSchema: outline", () => {
  test("rejects an API key that is too short", () => {
    expect(messagesAt({ ...base(), outline: { apiKey: "ol_api_short" } }, "outline.apiKey")).toEqual(["apiKey must be at least 20 characters"]);
  });

  test("rejects whitespace inside an API key", () => {
    const spaced = `${FAKE_KEY.slice(0, 8)} ${FAKE_KEY.slice(8)}`;
    expect(messagesAt({ ...base(), outline: { apiKey: spaced } }, "outline.apiKey")).toEqual([
      "apiKey must not contain spaces or line breaks (check the environment variable for a trailing newline)",
    ]);
  });

  test("rejects base URLs that are not http(s)", () => {
    for (const baseUrl of ["ftp://outline.example.com", "ws://x", "outline.example.com", "//x", ""]) {
      expect(messagesAt({ ...base(), outline: { apiKey: FAKE_KEY, baseUrl } }, "outline.baseUrl")).toEqual(["baseUrl must be an http(s) URL"]);
    }
  });

  test("accepts http for a local instance", () => {
    expect(ConfigSchema.safeParse({ ...base(), outline: { apiKey: FAKE_KEY, baseUrl: "http://127.0.0.1:3000" } }).success).toBe(true);
  });

  test("writes a scheme given in upper case in lower case, the only form the API client accepts", () => {
    for (const baseUrl of ["HTTPS://outline.example.com", "Http://127.0.0.1:3000", "hTTps://Outline.Example.com:8443/prefix/"]) {
      const result = ConfigSchema.parse({ ...base(), outline: { apiKey: FAKE_KEY, baseUrl } });
      expect(result.outline.baseUrl, baseUrl).toBe(baseUrl.replace(/^[a-z]+/i, (scheme) => scheme.toLowerCase()).replace(/\/+$/, ""));
      expect(() => new Transport(result.outline), baseUrl).not.toThrow();
    }
  });

  test("keeps a path prefix, a port and a trailing slash that is stripped", () => {
    const result = ConfigSchema.parse({ ...base(), outline: { apiKey: FAKE_KEY, baseUrl: "https://outline.example.com:8443/prefix/" } });
    expect(result.outline.baseUrl).toBe("https://outline.example.com:8443/prefix");
  });

  test("rejects a baseUrl with a query string or a fragment, whichever comes first", () => {
    const message = 'baseUrl must not contain "?" or "#": it is the address of the instance only, and the app adds the API path itself';
    for (const baseUrl of [
      "https://outline.example.com?token=abc",
      "https://outline.example.com/?token=abc",
      "https://outline.example.com#fragment",
      "https://outline.example.com/#/",
      "https://outline.example.com/path?x=1&y=2#z",
      "https://outline.example.com?",
      "https://outline.example.com#",
    ]) {
      expect(messagesAt({ ...base(), outline: { apiKey: FAKE_KEY, baseUrl } }, "outline.baseUrl"), baseUrl).toEqual([message]);
    }
  });

  test("the query-string message never shows the value that was submitted", () => {
    for (const baseUrl of [`https://outline.example.com/?key=${FAKE_KEY}`, `https://outline.example.com/#${FAKE_SECRET}`]) {
      const dump = JSON.stringify(failures({ ...base(), outline: { apiKey: FAKE_KEY, baseUrl } }));
      expect(dump).not.toContain(FAKE_KEY.slice(2));
      expect(dump).not.toContain(FAKE_SECRET.slice(2));
    }
  });
});

describe("ConfigSchema: sync timing and title", () => {
  const sync = (extra: Draft) => ({ ...base(), sync: { ...base().sync, ...extra } });
  const RECONCILE = "reconcileIntervalSeconds must be a whole number of seconds from 0 to 86400 (0 turns reconciliation off)";
  const DEBOUNCE = "debounceMs must be a whole number of milliseconds from 0 to 60000";

  test("accepts the boundary values", () => {
    for (const seconds of [0, 1, 300, 86400]) {
      expect(ConfigSchema.parse(sync({ reconcileIntervalSeconds: seconds })).sync.reconcileIntervalSeconds).toBe(seconds);
    }
    for (const debounceMs of [0, 1, 1500, 60000]) {
      expect(ConfigSchema.parse(sync({ debounceMs })).sync.debounceMs).toBe(debounceMs);
    }
    for (const includeTitleHeading of [true, false]) {
      expect(ConfigSchema.parse(sync({ includeTitleHeading })).sync.includeTitleHeading).toBe(includeTitleHeading);
    }
  });

  test("0 really turns reconciliation off instead of falling back to the default", () => {
    expect(ConfigSchema.parse(sync({ reconcileIntervalSeconds: 0 })).sync.reconcileIntervalSeconds).toBe(0);
    expect(ConfigSchema.parse(sync({ debounceMs: 0 })).sync.debounceMs).toBe(0);
  });

  test("rejects values outside the ranges", () => {
    for (const seconds of [-1, 86401, 90000, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(messagesAt(sync({ reconcileIntervalSeconds: seconds }), "sync.reconcileIntervalSeconds")).toEqual([RECONCILE]);
    }
    for (const debounceMs of [-1, 60001, 1.5, Number.NaN]) {
      expect(messagesAt(sync({ debounceMs }), "sync.debounceMs")).toEqual([DEBOUNCE]);
    }
  });

  test("rejects other spellings of the numbers", () => {
    for (const value of ["300", "300.0", true, null, [], {}]) {
      expect(messagesAt(sync({ reconcileIntervalSeconds: value }), "sync.reconcileIntervalSeconds")).toEqual([RECONCILE]);
      expect(messagesAt(sync({ debounceMs: value }), "sync.debounceMs")).toEqual([DEBOUNCE]);
    }
  });

  test("the title heading must be a real boolean", () => {
    for (const includeTitleHeading of ["true", "yes", "on", 1, null]) {
      expect(messagesAt(sync({ includeTitleHeading }), "sync.includeTitleHeading")).toEqual(["includeTitleHeading must be true or false"]);
    }
  });
});

describe("ConfigSchema: signatureMaxAgeMs", () => {
  const server = (signatureMaxAgeMs: unknown) => ({ ...base(), server: { webhookSecret: FAKE_SECRET, signatureMaxAgeMs } });
  const MESSAGE = "signatureMaxAgeMs must be a whole number of milliseconds of at least 1000";

  test("accepts 1000 and anything whole above it", () => {
    for (const signatureMaxAgeMs of [1000, 1001, 300_000, 86_400_000]) {
      expect(ConfigSchema.parse(server(signatureMaxAgeMs)).server.signatureMaxAgeMs).toBe(signatureMaxAgeMs);
    }
  });

  test("rejects anything below one second, fractions and other types", () => {
    for (const signatureMaxAgeMs of [0, 999, -5000, 1500.5, "300000", true, null]) {
      expect(messagesAt(server(signatureMaxAgeMs), "server.signatureMaxAgeMs"), String(signatureMaxAgeMs)).toEqual([MESSAGE]);
    }
  });
});

describe("ConfigSchema: targets", () => {
  test("rejects an empty target list", () => {
    expect(messagesAt({ ...base(), sync: { targets: [] } }, "sync.targets")).toEqual(["at least one target is required"]);
  });

  test("requires targets, with a message that names what to add", () => {
    expect(messagesAt({ ...base(), sync: {} }, "sync.targets")).toEqual(["targets must be a list with at least one document or collection to sync"]);
    expect(messagesAt({ ...base(), sync: { targets: null } }, "sync.targets")).toEqual(["targets must be a list with at least one document or collection to sync"]);
  });

  test("a document target must name its document", () => {
    expect(messagesAt(withTarget({ kind: "document", collection: "Personal" }), "sync.targets.0.document")).toEqual([
      'document is required when kind is "document" (title, urlId or id)',
    ]);
    expect(pathsOf(withTarget({ kind: "document", collection: "Personal", document: "  " }))).toEqual(["sync.targets.0.document"]);
  });

  test("a collection target must not carry a stray document", () => {
    expect(failures(withTarget({ kind: "collection", collection: "Personal", document: "Agents.md" }))).toEqual([
      { path: "sync.targets.0", message: 'a target with kind "collection" must not set document' },
    ]);
  });

  test("a collection target without a document is fine", () => {
    expect(ConfigSchema.safeParse(withTarget({ kind: "collection", collection: "Personal" })).success).toBe(true);
  });

  test("rejects an unknown kind and a missing kind", () => {
    expect(pathsOf(withTarget({ kind: "folder", collection: "Personal" }))).toEqual(["sync.targets.0.kind"]);
    expect(pathsOf(withTarget({ collection: "Personal" }))).toEqual(["sync.targets.0.kind"]);
  });

  test("requires a collection", () => {
    expect(pathsOf(withTarget({ kind: "collection", collection: "" }))).toEqual(["sync.targets.0.collection"]);
    expect(pathsOf(withTarget({ kind: "document", document: "Agents.md" }))).toEqual(["sync.targets.0.collection"]);
  });

  test("rejects duplicate document targets", () => {
    const first = { kind: "document", collection: "Personal", document: "Agents.md", path: "a/Agents.md" };
    const second = { kind: "document", collection: "Personal", document: "Agents.md", path: "b/Agents.md" };
    const draft = withTarget(first, { targets: [first, { kind: "collection", collection: "Other" }, second] });
    expect(failures(draft)).toEqual([{ path: "sync.targets.2", message: "this repeats target 0: the same document in the same collection" }]);
  });

  test("rejects duplicate collection targets even when paths differ", () => {
    const targets = [
      { kind: "collection", collection: "Personal", path: "one" },
      { kind: "collection", collection: "Personal", path: "two" },
    ];
    expect(messagesAt({ ...base(), sync: { targets } }, "sync.targets.1")).toEqual(["this repeats target 0: the same collection"]);
  });

  test("the same document title in two collections is not a duplicate", () => {
    const targets = [
      { kind: "document", collection: "Personal", document: "Agents.md" },
      { kind: "document", collection: "Welcome", document: "Agents.md" },
    ];
    expect(ConfigSchema.safeParse({ ...base(), sync: { targets } }).success).toBe(true);
  });

  test("names that differ only by case are not treated as duplicates", () => {
    const targets = [
      { kind: "collection", collection: "Personal" },
      { kind: "collection", collection: "personal" },
    ];
    expect(ConfigSchema.safeParse({ ...base(), sync: { targets } }).success).toBe(true);
  });
});

describe("ConfigSchema: target paths", () => {
  const badPaths: Array<[string, string]> = [
    ["..", ESCAPE],
    ["../x", ESCAPE],
    ["a/../..", ESCAPE],
    ["a/../../b", ESCAPE],
    ["/abs", "path must be relative to rootDir"],
    ["C:/x", "path must be relative to rootDir"],
    ["~/docs", 'path must be relative to rootDir, not start with "~"'],
    ["~", 'path must be relative to rootDir, not start with "~"'],
    ["a\\b", 'path must use "/" as its separator'],
    ["\\server\\share", 'path must use "/" as its separator'],
    ["a\0b", "path must not contain null bytes"],
    [" leading-space", "path must not start or end with a space"],
    ["trailing-space ", "path must not start or end with a space"],
    ["", "path must not be empty"],
    ["   ", "path must not be empty"],
  ];
  for (const [given, expected] of badPaths) {
    test(`rejects ${JSON.stringify(given)}`, () => {
      const messages = messagesAt(withTarget({ kind: "collection", collection: "Personal", path: given }), "sync.targets.0.path");
      expect(messages).toContain(expected);
    });
  }

  test("a path cannot climb out of an absolute rootDir", () => {
    const target = { kind: "document", collection: "Personal", document: "Agents.md", path: "../Agents.md" };
    expect(messagesAt(withTarget(target, { rootDir: "/srv/docs" }), "sync.targets.0.path")).toEqual([ESCAPE]);
  });

  test("a path that stays inside is accepted", () => {
    const inside = ["Agents.md", "Personal/Agents.md", "Personal/sub/dir", ".", "a/..", "v1..2/notes", ".../x", "..hidden/file", "with space/name"];
    for (const p of inside) {
      const result = ConfigSchema.safeParse(withTarget({ kind: "collection", collection: "Personal", path: p }, { rootDir: "/srv/docs" }));
      expect(result.success, p).toBe(true);
    }
  });

  test("describePathProblem reports the first rule a path breaks", () => {
    expect(describePathProblem("ok/path")).toBeUndefined();
    expect(describePathProblem("")).toBe("path must not be empty");
    expect(describePathProblem("/abs\0")).toBe("path must not contain null bytes");
    expect(describePathProblem("/abs\\x")).toBe('path must use "/" as its separator');
  });

  test("escapesRoot uses rootDir as its anchor", () => {
    expect(escapesRoot("/srv/docs", "a/b")).toBe(false);
    expect(escapesRoot("/srv/docs", ".")).toBe(false);
    expect(escapesRoot("/srv/docs", "../docs")).toBe(false);
    expect(escapesRoot("/srv/docs", "../other")).toBe(true);
    expect(escapesRoot("/srv/docs", "..")).toBe(true);
    expect(escapesRoot("/srv/docs", "/etc")).toBe(true);
    expect(escapesRoot("/srv/docs", ".../x")).toBe(false);
    expect(escapesRoot("/srv/docs", "..drafts/x")).toBe(false);
    expect(escapesRoot("relative/docs", "a")).toBe(false);
    expect(escapesRoot("relative/docs", "../../a")).toBe(true);
  });
});

describe("ConfigSchema: log and storage", () => {
  test('rejects maxSize "10x" and friends', () => {
    for (const maxSize of ["10x", "10mb", "1.5m", "0", "", "-1m", "m", "1024 MB"]) {
      expect(messagesAt({ ...base(), log: { maxSize } }, "log.maxSize")).toEqual(["maxSize must be a whole number followed by k, m or g, like 10m"]);
    }
  });

  test('accepts maxSize "10m"', () => {
    const result = ConfigSchema.parse({ ...base(), log: { maxSize: "10m" } });
    expect(result.log.maxSize).toBe("10m");
  });

  test("rejects keepFiles outside 1-100", () => {
    for (const keepFiles of [0, 101, -5, 2.5]) {
      expect(messagesAt({ ...base(), log: { keepFiles } }, "log.keepFiles")).toEqual(["keepFiles must be a whole number from 1 to 100"]);
    }
  });

  test("rejects an empty path setting", () => {
    expect(pathsOf({ ...base(), storage: { sqlitePath: "  " } })).toEqual(["storage.sqlitePath"]);
    expect(pathsOf({ ...base(), log: { dir: "  " } })).toEqual(["log.dir"]);
    expect(pathsOf({ ...base(), sync: { ...base().sync, rootDir: "  " } })).toEqual(["sync.rootDir"]);
  });

  test("rejects null bytes in any path setting", () => {
    expect(messagesAt({ ...base(), storage: { sqlitePath: "a\0b" } }, "storage.sqlitePath")).toEqual(["sqlitePath must not contain null bytes"]);
    expect(messagesAt({ ...base(), log: { dir: "a\0b" } }, "log.dir")).toEqual(["dir must not contain null bytes"]);
    expect(messagesAt({ ...base(), sync: { ...base().sync, rootDir: "a\0b" } }, "sync.rootDir")).toEqual(["rootDir must not contain null bytes"]);
  });
});

describe("ConfigSchema: error output", () => {
  test("never contains a submitted secret value", () => {
    const draft: Draft = {
      server: { webhookSecret: FAKE_SECRET.slice(0, 5), port: FAKE_SECRET, host: "a b" },
      outline: { apiKey: FAKE_KEY.slice(0, 5), baseUrl: `https://${FAKE_KEY} example` },
      sync: {
        rootDir: FAKE_SECRET,
        targets: [
          { kind: "collection", collection: FAKE_KEY, path: FAKE_SECRET },
          { kind: "collection", collection: "Personal", path: `${FAKE_SECRET}/../..` },
          { kind: "collection", collection: "Personal", document: FAKE_SECRET },
        ],
      },
      log: { maxSize: FAKE_KEY, level: FAKE_SECRET, dir: FAKE_SECRET, keepFiles: FAKE_KEY, destination: FAKE_SECRET },
      storage: { sqlitePath: FAKE_KEY },
    };
    const dump = JSON.stringify(ConfigSchema.safeParse(draft)) + JSON.stringify(failures(draft));
    expect(failures(draft).length).toBeGreaterThanOrEqual(12);
    for (const secret of [FAKE_KEY, FAKE_SECRET]) {
      expect(dump).not.toContain(secret);
      expect(dump).not.toContain(secret.slice(3));
    }
  });

  test("reports every problem at once", () => {
    const draft = { server: { port: 0 }, outline: { apiKey: "short", baseUrl: "ftp://x" }, sync: { targets: [] }, log: { maxSize: "10x" } };
    expect(sortedPathsOf(draft)).toEqual([
      "log.maxSize",
      "outline.apiKey",
      "outline.baseUrl",
      "server.port",
      "server.webhookSecret",
      "sync.targets",
    ]);
  });

});
