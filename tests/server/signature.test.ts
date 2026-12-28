import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { verifyOutlineSignature } from "../../src/server/signature";
import { FAKE_KEY, FAKE_SECRET, outlineSignature } from "../helpers";

const NOW = 1_800_000_000_000;
const MAX_AGE_MS = 300_000;
const BODY = '{"id":"b1c2d3e4","event":"documents.update","payload":{"id":"d1","model":{"title":"Agents.md","text":"Body"}}}';
const bytes = (text: string) => new TextEncoder().encode(text);

function verify(body: Uint8Array, header: string | null, overrides: Partial<Parameters<typeof verifyOutlineSignature>[3]> = {}) {
  return verifyOutlineSignature(body, header, FAKE_SECRET, { maxAgeMs: MAX_AGE_MS, now: NOW, ...overrides });
}

describe("verifyOutlineSignature: accepted", () => {
  test("accepts a header signed the way Outline signs, and returns the signed timestamp", () => {
    const result = verify(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, NOW));
    expect(result).toEqual({ ok: true, timestamp: NOW });
  });

  test("verifies the exact bytes, from a string or from a byte view", () => {
    const header = outlineSignature(bytes(BODY), FAKE_SECRET, NOW);
    expect(verify(bytes(BODY), header)).toEqual({ ok: true, timestamp: NOW });
    const padded = new Uint8Array(bytes(`xx${BODY}yy`).buffer);
    const view = padded.subarray(2, padded.byteLength - 2);
    expect(verify(view, header)).toEqual({ ok: true, timestamp: NOW });
  });

  test("uses the whole secret as the key, prefix included", () => {
    const withPrefix = outlineSignature(BODY, FAKE_SECRET, NOW);
    expect(verify(bytes(BODY), withPrefix).ok).toBe(true);
    expect(verifyOutlineSignature(bytes(BODY), withPrefix, FAKE_SECRET.replace("ol_whs_", ""), { maxAgeMs: MAX_AGE_MS, now: NOW })).toEqual({
      ok: false,
      reason: "mismatch",
    });
    const plain = outlineSignature(BODY, "a-secret-without-a-prefix", NOW);
    expect(verifyOutlineSignature(bytes(BODY), plain, "a-secret-without-a-prefix", { maxAgeMs: MAX_AGE_MS, now: NOW }).ok).toBe(true);
  });

  test("accepts a signature written with upper-case hex digits", () => {
    const header = outlineSignature(BODY, FAKE_SECRET, NOW).toUpperCase().replace("T=", "t=").replace("S=", "s=");
    expect(verify(bytes(BODY), header)).toEqual({ ok: true, timestamp: NOW });
  });

  test("accepts an empty body and a body with multi-byte characters", () => {
    for (const body of ["", '{"text":"café — 中文 🚀"}']) {
      expect(verify(bytes(body), outlineSignature(bytes(body), FAKE_SECRET, NOW)).ok).toBe(true);
    }
  });

  test("signs the timestamp as written in the header, not as parsed", () => {
    const digest = createHmac("sha256", FAKE_SECRET).update(`0${NOW}.`).update(bytes(BODY)).digest("hex");
    expect(verify(bytes(BODY), `t=0${NOW},s=${digest}`)).toEqual({ ok: true, timestamp: NOW });
    const signedNormally = outlineSignature(BODY, FAKE_SECRET, NOW);
    const hex = signedNormally.slice(signedNormally.indexOf("s=") + 2);
    expect(verify(bytes(BODY), `t=0${NOW},s=${hex}`)).toEqual({ ok: false, reason: "mismatch" });
  });
});

describe("verifyOutlineSignature: rejected", () => {
  test("a body that was changed after signing", () => {
    const header = outlineSignature(BODY, FAKE_SECRET, NOW);
    for (const tampered of [BODY.replace("Agents.md", "Agents.md "), BODY.replace("update", "delete"), `${BODY} `, BODY.slice(0, -1)]) {
      expect(verify(bytes(tampered), header), tampered).toEqual({ ok: false, reason: "mismatch" });
    }
  });

  test("a signature made with another secret", () => {
    expect(verify(bytes(BODY), outlineSignature(BODY, FAKE_KEY, NOW))).toEqual({ ok: false, reason: "mismatch" });
    expect(verify(bytes(BODY), outlineSignature(BODY, `${FAKE_SECRET}x`, NOW))).toEqual({ ok: false, reason: "mismatch" });
    expect(verifyOutlineSignature(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, NOW), "", { maxAgeMs: MAX_AGE_MS, now: NOW })).toEqual({
      ok: false,
      reason: "mismatch",
    });
  });

  test("no header at all", () => {
    expect(verify(bytes(BODY), null)).toEqual({ ok: false, reason: "missing" });
  });

  test("a header that is not in the t=<ms>,s=<hex> shape", () => {
    const good = outlineSignature(BODY, FAKE_SECRET, NOW);
    const hex = good.slice(good.indexOf("s=") + 2);
    const malformed = [
      "",
      " ",
      `t=${NOW}`,
      `s=${hex}`,
      `t=${NOW},s=`,
      `t=${NOW},s=${hex.slice(0, 63)}`,
      `t=${NOW},s=${hex}0`,
      `t=${NOW},s=${hex.slice(0, 63)}g`,
      `t=${NOW},s=${hex.replace("a", "g")}`,
      `t=${NOW},s=${hex.toUpperCase()} `,
      `t=${NOW}, s=${hex}`,
      `t=${NOW},s=${hex},v=1`,
      `v=1,t=${NOW},s=${hex}`,
      `s=${hex},t=${NOW}`,
      `T=${NOW},s=${hex}`,
      `t =${NOW},s=${hex}`,
      `t=${NOW},S=${hex}`,
      `t=-1,s=${hex}`,
      `t=+${NOW},s=${hex}`,
      `t=1e12,s=${hex}`,
      `t=now,s=${hex}`,
      `t=${NOW}.5,s=${hex}`,
      `t=${NOW}000000,s=${hex}`,
      `t=,s=${hex}`,
      `${good}\n`,
      `${good};`,
    ];
    for (const header of malformed) {
      expect(verify(bytes(BODY), header), JSON.stringify(header)).toEqual({ ok: false, reason: "malformed" });
    }
  });

  test("a stale timestamp is reported as such, before the signature is even compared", () => {
    expect(verify(bytes(BODY), `t=${NOW - MAX_AGE_MS - 1},s=${"0".repeat(64)}`)).toEqual({ ok: false, reason: "stale" });
    expect(verify(bytes(BODY), `t=${NOW + MAX_AGE_MS + 1},s=${"0".repeat(64)}`)).toEqual({ ok: false, reason: "future" });
  });

  test("a timestamp older than the window, to the millisecond", () => {
    const oldest = NOW - MAX_AGE_MS;
    expect(verify(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, oldest))).toEqual({ ok: true, timestamp: oldest });
    expect(verify(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, oldest - 1))).toEqual({ ok: false, reason: "stale" });
    expect(verify(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, 0))).toEqual({ ok: false, reason: "stale" });
  });

  test("a timestamp too far in the future is refused by the same window, so clock drift cannot lock the app out", () => {
    expect(verify(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, NOW + MAX_AGE_MS))).toEqual({
      ok: true,
      timestamp: NOW + MAX_AGE_MS,
    });
    expect(verify(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, NOW + MAX_AGE_MS + 1))).toEqual({ ok: false, reason: "future" });
  });

  test("the window comes from the caller, in both directions", () => {
    const header = outlineSignature(BODY, FAKE_SECRET, NOW - 2000);
    expect(verify(bytes(BODY), header, { maxAgeMs: 1999 })).toEqual({ ok: false, reason: "stale" });
    expect(verify(bytes(BODY), header, { maxAgeMs: 2000 })).toEqual({ ok: true, timestamp: NOW - 2000 });
    const ahead = outlineSignature(BODY, FAKE_SECRET, NOW + 5000);
    expect(verify(bytes(BODY), ahead, { maxAgeMs: 4999 })).toEqual({ ok: false, reason: "future" });
    expect(verify(bytes(BODY), ahead, { maxAgeMs: 5000 }).ok).toBe(true);
  });

  test("without a given clock it compares against the real one", () => {
    expect(verifyOutlineSignature(bytes(BODY), outlineSignature(BODY, FAKE_SECRET), FAKE_SECRET, { maxAgeMs: MAX_AGE_MS }).ok).toBe(true);
    expect(verifyOutlineSignature(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, Date.now() - MAX_AGE_MS - 1), FAKE_SECRET, { maxAgeMs: MAX_AGE_MS })).toEqual(
      { ok: false, reason: "stale" },
    );
  });

  test("a result says only whether it passed and why it did not", () => {
    const accepted = verify(bytes(BODY), outlineSignature(BODY, FAKE_SECRET, NOW));
    expect(Object.keys(verify(bytes(BODY), null))).toEqual(["ok", "reason"]);
    expect(Object.keys(accepted)).toEqual(["ok", "timestamp"]);
    expect(JSON.stringify([accepted, verify(bytes(BODY), null), verify(bytes(BODY), "nonsense")])).not.toContain(FAKE_SECRET.slice(2));
  });
});
