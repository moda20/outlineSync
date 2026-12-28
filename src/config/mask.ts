import { dottedPath, type EnvRefs, type Trail } from "./env";
import type { Config } from "./schema";
import { scrubText } from "../logging/scrub";

const SECRET_KEYS: ReadonlySet<string> = new Set(["apiKey", "webhookSecret"]);
const MAX_REVEALED = 2;
const ONE_TENTH = 10;

// A user name or password inside an address is never shown; the rest of the address is not a secret.
export function publicUrl(baseUrl: string): string {
  const schemeEnd = baseUrl.indexOf("://") + 3;
  const authorityEnd = baseUrl.indexOf("/", schemeEnd);
  const authority = baseUrl.slice(schemeEnd, authorityEnd === -1 ? undefined : authorityEnd);
  const at = authority.lastIndexOf("@");
  if (at === -1) return baseUrl;
  return `${baseUrl.slice(0, schemeEnd)}${authority.slice(at + 1)}${authorityEnd === -1 ? "" : baseUrl.slice(authorityEnd)}`;
}

export function maskSecret(secret: string, variable: string | undefined): string {
  if (variable !== undefined) return `\${${variable}}`;
  const revealed = Math.min(MAX_REVEALED, Math.floor(secret.length / ONE_TENTH));
  return `<set:${secret.slice(0, revealed)}${revealed > 0 ? "..." : ""} len=${secret.length}>`;
}

export function maskConfig(config: Config, refs: EnvRefs): Record<string, unknown> {
  return maskSecrets(config, refs) as Record<string, unknown>;
}

export function maskSecrets(value: unknown, refs: EnvRefs = new Map()): unknown {
  return maskValue(value, [], refs);
}

function maskValue(value: unknown, trail: Trail, refs: EnvRefs): unknown {
  if (Array.isArray(value)) return value.map((item, index) => maskValue(item, [...trail, index], refs));
  if (typeof value === "string") return scrubText(value);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => {
        const at = [...trail, key];
        const secret = SECRET_KEYS.has(key) && typeof item === "string";
        return [key, secret ? maskSecret(item, refs.get(dottedPath(at))) : maskValue(item, at, refs)];
      }),
  );
}
