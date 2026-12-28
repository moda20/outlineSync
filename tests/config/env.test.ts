import { describe, expect, test } from "bun:test";
import { resolveEnv } from "../../src/config/env";
import { FAKE_KEY } from "../helpers";

const env = { OUTLINE_API_KEY: FAKE_KEY, EMPTY: "", BLANK: "   ", NAME: "Personal" };

describe("resolveEnv", () => {
  test("replaces a value that is exactly one placeholder", () => {
    expect(resolveEnv("${OUTLINE_API_KEY}", env)).toEqual({ value: FAKE_KEY, refs: new Map([["", "OUTLINE_API_KEY"]]), problems: [] });
  });

  test("leaves a placeholder inside a longer string untouched", () => {
    for (const value of [
      `prefix ${"${OUTLINE_API_KEY"} suffix`,
      `${"${OUTLINE_API_KEY"}${"${OUTLINE_API_KEY}"}`,
      `Bearer ${"${OUTLINE_API_KEY}"}`,
    ]) {
      const result = resolveEnv({ outline: { apiKey: value } }, env);
      expect(result.value).toEqual({ outline: { apiKey: value } });
      expect(result.refs.size).toBe(0);
      expect(result.problems).toEqual([]);
    }
  });

  test("leaves malformed placeholders untouched", () => {
    for (const value of ["${1ABC}", "$OUTLINE_API_KEY", "${ OUTLINE_API_KEY }", "${OUTLINE-API-KEY}", "${}", "$OUTLINE_API_KEY}", "${OUTLINE_API_KEY"]) {
      const result = resolveEnv({ a: value }, env);
      expect(result.value).toEqual({ a: value });
      expect(result.problems).toEqual([]);
    }
  });

  test("accepts lower-case names with underscores, as the placeholder grammar allows", () => {
    const source = { my_key: "value_1", _leading: "x" };
    expect(resolveEnv("${my_key}", source).value).toBe("value_1");
    expect(resolveEnv("${_leading}", source).value).toBe("x");
    expect(resolveEnv("${lower_case}", env).problems).toEqual([{ path: "", variable: "lower_case" }]);
  });

  test("a missing variable names the key path and the variable, and keeps the value", () => {
    const result = resolveEnv({ outline: { apiKey: "${NOPE_API_KEY}" } }, env);
    expect(result.problems).toEqual([{ path: "outline.apiKey", variable: "NOPE_API_KEY" }]);
    expect(result.value).toEqual({ outline: { apiKey: "${NOPE_API_KEY}" } });
    expect(result.refs.size).toBe(0);
  });

  test("empty and blank variables count as missing", () => {
    const result = resolveEnv({ a: "${EMPTY}", b: "${BLANK}", c: "${UNDEFINED}" }, env);
    expect(result.problems.map((problem) => problem.path)).toEqual(["a", "b", "c"]);
    expect(result.problems.map((problem) => problem.variable)).toEqual(["EMPTY", "BLANK", "UNDEFINED"]);
  });

  test("walks arrays and names the index in the path", () => {
    const result = resolveEnv({ sync: { targets: [{ path: "${NOPE_ONE}" }, { path: "${NAME}" }] } }, env);
    expect(result.problems).toEqual([{ path: "sync.targets.0.path", variable: "NOPE_ONE" }]);
    expect(result.refs).toEqual(new Map([["sync.targets.1.path", "NAME"]]));
    expect(result.value).toEqual({ sync: { targets: [{ path: "${NOPE_ONE}" }, { path: "Personal" }] } });
  });

  test("collects every missing variable, not only the first", () => {
    const result = resolveEnv({ a: "${NOPE_A}", b: { c: "${NOPE_C}" } }, env);
    expect(result.problems).toEqual([
      { path: "a", variable: "NOPE_A" },
      { path: "b.c", variable: "NOPE_C" },
    ]);
  });

  test("passes numbers, booleans and null through unchanged", () => {
    const value = { port: 48127, on: true, nothing: null, list: [1, "two", null] };
    expect(resolveEnv(value, env).value).toEqual(value);
  });

  test("returns a copy and never mutates the input", () => {
    const input = { a: "${NAME}", nested: { b: 1 } };
    const result = resolveEnv(input, env);
    expect(result.value).toEqual({ a: "Personal", nested: { b: 1 } });
    expect(input).toEqual({ a: "${NAME}", nested: { b: 1 } });
    expect(result.value).not.toBe(input);
  });

  test("a __proto__ key cannot pollute Object.prototype", () => {
    const input = JSON.parse('{"__proto__": {"polluted": "${NAME}"}, "x": "${NAME}"}') as object;
    const result = resolveEnv(input, env);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype);
    expect(Object.hasOwn(result.value as object, "__proto__")).toBe(true);
  });

  test("reads process.env when no source is given", () => {
    process.env.OUTLINESYNC_TEST_PROBE = "from-process";
    try {
      expect(resolveEnv("${OUTLINESYNC_TEST_PROBE}").value).toBe("from-process");
      expect(resolveEnv("${OUTLINESYNC_TEST_MISSING}").problems).toEqual([{ path: "", variable: "OUTLINESYNC_TEST_MISSING" }]);
    } finally {
      delete process.env.OUTLINESYNC_TEST_PROBE;
    }
  });

  test("a value that is already resolved contains no placeholder characters to trip over", () => {
    const tricky = { PASSWORD: "p@$$w0rd ${not-a-ref} \\ \"quote\"" };
    expect(resolveEnv("${PASSWORD}", tricky).value).toBe(tricky.PASSWORD);
  });
});
