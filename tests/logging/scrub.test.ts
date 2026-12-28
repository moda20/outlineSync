import { describe, expect, test } from "bun:test";
import { clearSecrets, redactionOf, registerSecret, scrub, scrubText } from "../../src/logging/scrub";
import { FAKE_KEY, FAKE_SECRET } from "../helpers";

describe("scrub", () => {
  const both = () => {
    registerSecret(FAKE_KEY);
    registerSecret(FAKE_SECRET);
  };

  test("replaces a secret nested deep inside an object", () => {
    both();
    const scrubbed = scrub({ a: { b: { c: [{ d: `token=${FAKE_KEY}` }] } } }) as { a: { b: { c: Array<{ d: string }> } } };
    expect(scrubbed.a.b.c[0]?.d).toBe(`token=${redactionOf(FAKE_KEY)}`);
    expect(JSON.stringify(scrubbed)).not.toContain(FAKE_KEY.slice(2));
  });

  test("replaces a secret inside a message string, every time it occurs", () => {
    both();
    expect(scrub(`outline rejected ${FAKE_KEY} then ${FAKE_SECRET} then ${FAKE_KEY} again`)).toBe(
      `outline rejected ${redactionOf(FAKE_KEY)} then ${redactionOf(FAKE_SECRET)} then ${redactionOf(FAKE_KEY)} again`,
    );
  });

  test("replaces a secret inside an Error and keeps it a real Error", () => {
    both();
    const error = new TypeError(`upstream failed for ${FAKE_KEY}`);
    Object.assign(error, { code: "E_OUTLINE", requestId: FAKE_SECRET });
    const scrubbed = scrub(error);
    expect(scrubbed).toBeInstanceOf(TypeError);
    expect(scrubbed).toBeInstanceOf(Error);
    const copy = scrubbed as TypeError & { code: string; requestId: string };
    expect(copy.name).toBe("TypeError");
    expect(copy.message).toBe(`upstream failed for ${redactionOf(FAKE_KEY)}`);
    expect(copy.stack).toContain(`TypeError: upstream failed for ${redactionOf(FAKE_KEY)}`);
    expect(copy.stack).not.toContain(FAKE_KEY.slice(2));
    expect(copy.code).toBe("E_OUTLINE");
    expect(copy.requestId).toBe(redactionOf(FAKE_SECRET));
    expect(copy).not.toBe(error);
    expect(error.message).toContain(FAKE_KEY);
  });

  test("replaces a secret inside an Error's cause chain", () => {
    both();
    const root = new Error(`root cause ${FAKE_SECRET}`);
    const scrubbed = scrub(new Error("outer", { cause: new Error("middle", { cause: root }) })) as Error & { cause: Error & { cause: Error } };
    expect(scrubbed.cause.cause.message).toBe(`root cause ${redactionOf(FAKE_SECRET)}`);
  });

  test("an Error that causes itself does not recurse forever", () => {
    const error = new Error(`self ${FAKE_KEY}`);
    error.cause = error;
    const copy = scrub(error) as Error & { cause: unknown };
    expect(copy.message).toBe(`self ${redactionOf(FAKE_KEY)}`);
    expect(copy.cause).toBe("[Circular]");
    expect(JSON.stringify(copy)).not.toContain(FAKE_KEY.slice(2));
  });

  test("an Error that sits inside a circular structure is scrubbed once", () => {
    both();
    const holder: Record<string, unknown> = { err: new Error(`inside ${FAKE_SECRET}`) };
    holder.self = holder;
    const scrubbed = scrub(holder) as { err: Error; self: string };
    expect(scrubbed.err.message).toBe(`inside ${redactionOf(FAKE_SECRET)}`);
    expect(scrubbed.self).toBe("[Circular]");
  });

  test("replaces a secret inside an array item", () => {
    both();
    expect(scrub([1, `see ${FAKE_SECRET}`, ["deeper", FAKE_KEY, null]])).toEqual([1, `see ${redactionOf(FAKE_SECRET)}`, ["deeper", redactionOf(FAKE_KEY), null]]);
  });

  test("replaces a secret used as an object key", () => {
    both();
    const scrubbed = scrub({ [FAKE_KEY]: "value", keep: 1 }) as Record<string, unknown>;
    expect(Object.keys(scrubbed)).toEqual([redactionOf(FAKE_KEY), "keep"]);
  });

  test("a circular object becomes [Circular] instead of crashing", () => {
    const value: Record<string, unknown> = { name: "loop" };
    value.self = value;
    value.list = [value];
    expect(scrub(value)).toEqual({ name: "loop", self: "[Circular]", list: ["[Circular]"] });
  });

  test("a value that is referenced twice but is not circular is kept twice", () => {
    const shared = { note: `see ${FAKE_SECRET}` };
    expect(scrub({ first: shared, second: shared })).toEqual({
      first: { note: `see ${redactionOf(FAKE_SECRET)}` },
      second: { note: `see ${redactionOf(FAKE_SECRET)}` },
    });
  });

  test("a stack overflow while walking yields a placeholder rather than the raw value", () => {
    both();
    let deep: unknown = FAKE_KEY;
    for (let i = 0; i < 200000; i++) deep = { nested: deep };
    expect(scrub(deep)).toBe("[unloggable]");
  });

  test("a property that throws while being read yields a placeholder for the object", () => {
    const hostile = {
      ok: `value ${FAKE_SECRET}`,
      get boom(): string {
        throw new Error("getter exploded");
      },
    };
    expect(scrub(hostile)).toBe("[unloggable]");
  });

  test("keeps the first 5 percent of a secret, rounded up, and appends the marker", () => {
    both();
    for (const secret of [FAKE_KEY, FAKE_SECRET]) {
      const kept = secret.slice(0, Math.max(1, Math.ceil(secret.length * 0.05)));
      expect(redactionOf(secret)).toBe(`${kept}...[redacted]`);
      expect(kept.length).toBeLessThanOrEqual(Math.ceil(secret.length * 0.05));
    }
    expect(redactionOf("a".repeat(20))).toBe("a...[redacted]");
    expect(redactionOf("a".repeat(21))).toBe("aa...[redacted]");
    expect(redactionOf("a".repeat(40))).toBe("aa...[redacted]");
    expect(redactionOf("a".repeat(100))).toBe("aaaaa...[redacted]");
  });

  test("the kept prefix never shows more than a twentieth plus one character", () => {
    for (let length = 1; length <= 400; length++) {
      const secret = "z".repeat(length);
      const kept = redactionOf(secret).length - "...[redacted]".length;
      expect(kept).toBeLessThanOrEqual(Math.max(1, Math.ceil(length * 0.05)));
    }
  });

  test("prefers the longer of two overlapping secrets", () => {
    const long = "ol_api_" + "LONG".repeat(8);
    registerSecret(long.slice(0, 20));
    registerSecret(long);
    expect(scrubText(`x ${long} y`)).toBe(`x ${redactionOf(long)} y`);
    expect(scrubText(`x ${long.slice(0, 20)} y`)).toBe(`x ${redactionOf(long.slice(0, 20))} y`);
  });

  test("scrubText also matches the JSON-escaped form of a secret", () => {
    const awkward = 'p@ss"word\\with\nnewline\tandé';
    registerSecret(awkward);
    const line = JSON.stringify({ msg: `failed for ${awkward}` });
    expect(line).not.toContain(awkward);
    expect(line).toContain('\\"');
    expect(scrubText(line)).not.toContain("word\\\\with");
    expect(scrubText(line)).not.toContain("newline");
    expect(scrubText(line)).toContain("...[redacted]");
    expect(scrubText(`raw ${awkward}`)).toBe(`raw ${redactionOf(awkward)}`);
  });

  test("leaves values that hold no secret exactly as they were", () => {
    both();
    const text = "a perfectly ordinary line with ol_ and api inside";
    expect(scrubText(text)).toBe(text);
    const value = { n: 1, b: true, nil: null, s: "ol_api_short" };
    expect(scrub(value)).toEqual(value);
    expect(scrub(null)).toBeNull();
    expect(scrub(42)).toBe(42);
    expect(scrub(undefined)).toBeUndefined();
  });

  test("turns Dates and buffers into the same JSON form a serializer would emit", () => {
    both();
    const at = new Date(Date.UTC(2026, 11, 24));
    const buffer = Buffer.from("key=short and harmless");
    const scrubbed = scrub({ at, buffer }) as { at: string; buffer: { type: string; data: number[] } };
    expect(scrubbed.at).toBe("2026-12-24T00:00:00.000Z");
    expect(scrubbed.buffer).toEqual(JSON.parse(JSON.stringify(buffer)));
  });

  test("never mutates the value it scrubs", () => {
    both();
    const inner = { note: FAKE_SECRET };
    const value = { inner, list: [FAKE_KEY] };
    scrub(value);
    expect(value.inner).toBe(inner);
    expect(inner.note).toBe(FAKE_SECRET);
    expect(value.list).toEqual([FAKE_KEY]);
  });

  test("a secret that was never registered is left alone, and clearSecrets forgets everything", () => {
    const unknown = "ol_api_" + "UNKNOWN".repeat(5);
    expect(scrubText(unknown)).toBe(unknown);
    both();
    expect(scrubText(FAKE_KEY)).not.toContain(FAKE_KEY.slice(2));
    expect(scrubText(unknown)).toBe(unknown);
    clearSecrets();
    expect(scrubText(FAKE_KEY)).toBe(FAKE_KEY);
    expect(scrubText(FAKE_SECRET)).toBe(FAKE_SECRET);
  });

  test("registering a secret twice does not double-replace", () => {
    registerSecret(FAKE_KEY);
    registerSecret(FAKE_KEY);
    expect(scrubText(`${FAKE_KEY} ${FAKE_KEY}`)).toBe(`${redactionOf(FAKE_KEY)} ${redactionOf(FAKE_KEY)}`);
  });

  test("an empty secret is ignored so that nothing matches everything", () => {
    registerSecret("");
    expect(scrubText("anything at all")).toBe("anything at all");
  });
});
