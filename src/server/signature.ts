import { createHmac, timingSafeEqual } from "node:crypto";

export type SignatureRejection = "missing" | "malformed" | "stale" | "future" | "mismatch";

export type SignatureResult =
  | { readonly ok: true; readonly timestamp: number }
  | { readonly ok: false; readonly reason: SignatureRejection };

// Outline sends: t=<unix milliseconds>,s=<hex HMAC-SHA256 of "<t>." + body>, keyed with the whole secret.
// The timestamp is signed as written in the header, so that exact text is used here, not the parsed number.
const HEADER = /^t=(\d{1,15}),s=([0-9a-fA-F]{64})$/u;
const SHA256_BYTES = 32;

export interface SignatureOptions {
  readonly maxAgeMs: number;
  readonly now?: number | undefined;
}

export function verifyOutlineSignature(rawBody: Uint8Array, header: string | null, secret: string, options: SignatureOptions): SignatureResult {
  if (header === null) return { ok: false, reason: "missing" };
  const match = HEADER.exec(header);
  const [, signed, hex] = match ?? [];
  if (match === null || signed === undefined || hex === undefined) return { ok: false, reason: "malformed" };
  const timestamp = Number(signed);
  const now = options.now ?? Date.now();
  if (now - timestamp > options.maxAgeMs) return { ok: false, reason: "stale" };
  if (timestamp - now > options.maxAgeMs) return { ok: false, reason: "future" };
  const expected = createHmac("sha256", secret).update(`${signed}.`).update(rawBody).digest();
  const received = Buffer.from(hex, "hex");
  if (received.length !== SHA256_BYTES || expected.length !== SHA256_BYTES) return { ok: false, reason: "malformed" };
  return timingSafeEqual(expected, received) ? { ok: true, timestamp } : { ok: false, reason: "mismatch" };
}
