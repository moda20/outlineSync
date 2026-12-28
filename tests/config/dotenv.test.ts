import path from "node:path";
import { writeFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { loadDotEnv } from "../../src/config/dotenv";
import { useTempDirs } from "../helpers";

describe("loadDotEnv", () => {
  const tmp = useTempDirs();

  test("fills in only the variables the environment does not already carry", () => {
    const dir = tmp("fill");
    writeFileSync(path.join(dir, ".env"), "PRESENT=from-shell\nABSENT=from-file\nEMPTY=\n");
    const env: Record<string, string | undefined> = { PRESENT: "from-shell", EMPTY: "" };
    loadDotEnv(env, dir);
    expect(env).toEqual({ PRESENT: "from-shell", ABSENT: "from-file", EMPTY: "" });
  });

  test("reads the export prefix, quoted values and full-line comments, and skips the rest", () => {
    const dir = tmp("parse");
    writeFileSync(
      path.join(dir, ".env"),
      ["# a comment", "export EXPORTED=yes", "QUOTED=\"double value\"", "SINGLE='single value'", "URL=https://example.com/a?b=c=d", "not an assignment line", "__proto__=no", "constructor=no", "prototype=no"].join("\n"),
    );
    const env: Record<string, string | undefined> = {};
    loadDotEnv(env, dir);
    expect(env.EXPORTED).toBe("yes");
    expect(env.QUOTED).toBe("double value");
    expect(env.SINGLE).toBe("single value");
    expect(env.URL).toBe("https://example.com/a?b=c=d");
    expect(Object.keys(env).sort()).toEqual(["EXPORTED", "QUOTED", "SINGLE", "URL"]);
  });

  test("a missing .env file changes nothing", () => {
    const env: Record<string, string | undefined> = { A: "1" };
    loadDotEnv(env, tmp("absent"));
    expect(env).toEqual({ A: "1" });
  });
});
