import fs from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { PROJECT_ROOT, TEST_TMP_ROOT, useTempDirs } from "./helpers";

describe("test isolation", () => {
  test("no OUTLINE variable from the repository's .env reaches a test", () => {
    expect(Object.keys(process.env).filter((key) => key.startsWith("OUTLINE"))).toEqual([]);
  });

  test("temporary folders live under the project's .tmp, never the system temp folder", () => {
    const dir = useTempDirs()("isolation");
    expect(TEST_TMP_ROOT).toBe(path.join(PROJECT_ROOT, ".tmp", "test"));
    expect(path.relative(PROJECT_ROOT, dir).startsWith(".tmp/test/isolation-")).toBe(true);
    expect(fs.realpathSync(dir).startsWith(fs.realpathSync(path.join(PROJECT_ROOT, ".tmp")))).toBe(true);
  });
});
