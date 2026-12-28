import { describe, expect, test } from "bun:test";
import type { EnvRefs } from "../../src/config/env";
import { maskConfig, maskSecret, maskSecrets } from "../../src/config/mask";
import { ConfigSchema } from "../../src/config/schema";
import { FAKE_KEY, FAKE_SECRET } from "../helpers";

const refs: EnvRefs = new Map([
  ["server.webhookSecret", "OUTLINE_WEBHOOK_SECRET"],
  ["outline.apiKey", "OUTLINE_API_KEY"],
]);
const literal = {
  server: { webhookSecret: FAKE_SECRET },
  outline: { apiKey: FAKE_KEY },
  sync: { targets: [{ kind: "collection", collection: "Personal" }] },
};
const printable = (masked: unknown) => [JSON.stringify(masked), JSON.stringify(masked, null, 2), String(Object.values(masked as object))];

describe("maskSecret", () => {
  test("shows only the variable name when the value came from the environment", () => {
    expect(maskSecret(FAKE_KEY, "OUTLINE_API_KEY")).toBe("${OUTLINE_API_KEY}");
  });

  test("shows the first two characters and the length of a literal value, nothing more", () => {
    expect(maskSecret(FAKE_SECRET, undefined)).toBe(`<set:ol... len=${FAKE_SECRET.length}>`);
  });

  test("reveals at most a tenth of a value, and nothing of a short one", () => {
    const sample = "s3cr3tXYZ-abcdefghij";
    expect(maskSecret(sample.slice(0, 4), undefined)).toBe("<set: len=4>");
    expect(maskSecret(sample.slice(0, 9), undefined)).toBe("<set: len=9>");
    expect(maskSecret(sample.slice(0, 10), undefined)).toBe("<set:s... len=10>");
    expect(maskSecret(sample.slice(0, 19), undefined)).toBe("<set:s... len=19>");
    expect(maskSecret(sample.slice(0, 20), undefined)).toBe("<set:s3... len=20>");
    expect(maskSecret(sample, undefined)).toBe("<set:s3... len=20>");
  });
});

describe("maskConfig", () => {
  const server = (webhookSecret: string) => ({ host: "127.0.0.1", port: 48127, signatureMaxAgeMs: 300_000, webhookSecret });

  test("masks literal secrets", () => {
    const masked = maskConfig(ConfigSchema.parse(literal), new Map());
    expect(masked.server).toEqual(server(`<set:ol... len=${FAKE_SECRET.length}>`));
    expect(masked.outline).toEqual({ baseUrl: "https://app.getoutline.com", apiKey: `<set:ol... len=${FAKE_KEY.length}>` });
  });

  test("shows the variable name for values that came from the environment", () => {
    const masked = maskConfig(ConfigSchema.parse(literal), refs);
    expect(masked.server).toEqual(server("${OUTLINE_WEBHOOK_SECRET}"));
    expect(masked.outline).toEqual({ baseUrl: "https://app.getoutline.com", apiKey: "${OUTLINE_API_KEY}" });
  });

  test("the printed output contains no secret characters beyond the two shown", () => {
    for (const sources of [new Map() as EnvRefs, refs, new Map([["outline.apiKey", "OUTLINE_API_KEY"]]) as EnvRefs]) {
      for (const text of printable(maskConfig(ConfigSchema.parse(literal), sources))) {
        expect(text).not.toContain(FAKE_KEY.slice(2));
        expect(text).not.toContain(FAKE_SECRET.slice(2));
        expect(text).not.toContain("PROBEKEY");
        expect(text).not.toContain("PROBESECRET");
      }
    }
  });

  test("is JSON safe and drops undefined optional values", () => {
    const config = ConfigSchema.parse({
      ...literal,
      sync: { targets: [{ kind: "document", collection: "Personal", document: "Agents.md" }] },
    });
    const masked = maskConfig(config, new Map());
    expect(JSON.stringify(masked)).not.toContain("undefined");
    expect(masked.sync).toEqual({
      rootDir: "./docs",
      targets: [{ kind: "document", collection: "Personal", document: "Agents.md" }],
      reconcileIntervalSeconds: 300,
      includeTitleHeading: true,
      debounceMs: 1500,
      deletion: { propagate: false },
      conflict: { mode: "overwrite" },
    });
  });

  test("leaves ordinary values untouched", () => {
    const config = ConfigSchema.parse({ ...literal, server: { ...literal.server, port: "4000" } });
    expect(maskConfig(config, refs).server).toEqual({ ...server("${OUTLINE_WEBHOOK_SECRET}"), port: 4000 });
  });
});

describe("maskSecrets", () => {
  test("masks a secret-named key wherever it sits", () => {
    const masked = maskSecrets({ nested: { apiKey: FAKE_KEY, list: [{ webhookSecret: FAKE_SECRET }] }, keep: 1 });
    expect(masked).toEqual({ nested: { apiKey: `<set:ol... len=${FAKE_KEY.length}>`, list: [{ webhookSecret: `<set:ol... len=${FAKE_SECRET.length}>` }] }, keep: 1 });
  });

  test("tracks array indexes when looking up a variable name", () => {
    const sources: EnvRefs = new Map([["a.0.apiKey", "KEY_ZERO"], ["a.1.apiKey", "KEY_ONE"]]);
    expect(maskSecrets({ a: [{ apiKey: FAKE_KEY }, { apiKey: FAKE_KEY }] }, sources)).toEqual({ a: [{ apiKey: "${KEY_ZERO}" }, { apiKey: "${KEY_ONE}" }] });
  });
});
