const MARKER = "...[redacted]";
const CIRCULAR = "[Circular]";
const UNLOGGABLE = "[unloggable]";
const BYTES = "[redacted]";

let secrets: string[] = [];

export function redactionOf(secret: string): string {
  return secret.slice(0, Math.max(1, Math.ceil(secret.length * 0.05))) + MARKER;
}

export function registerSecret(secret: string): void {
  if (secret.length === 0) return;
  const escaped = JSON.stringify(secret).slice(1, -1);
  const variants = escaped === secret ? [secret] : [secret, escaped];
  secrets = [...secrets, ...variants.filter((variant) => !secrets.includes(variant))].sort((a, b) => b.length - a.length);
}

export function clearSecrets(): void {
  secrets = [];
}

export function scrubText(text: string): string {
  let out = text;
  for (const variant of secrets) {
    if (out.includes(variant)) out = out.split(variant).join(redactionOf(variant));
  }
  return out;
}

export function scrub(value: unknown): unknown {
  try {
    return walk(value, new Set());
  } catch {
    return UNLOGGABLE;
  }
}

function walk(value: unknown, ancestors: Set<object>): unknown {
  if (typeof value === "string") return scrubText(value);
  if (value instanceof Error) return scrubError(value, ancestors);
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return CIRCULAR;
  ancestors.add(value);
  try {
    if (holdsSecret(value)) return BYTES;
    if (Array.isArray(value)) return value.map((item) => walk(item, ancestors));
    const json = jsonValueOf(value);
    if (json !== value) return walk(json, ancestors);
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [scrubText(key), walk(item, ancestors)]),
    );
  } finally {
    ancestors.delete(value);
  }
}

function scrubError(error: Error, ancestors: Set<object>): Error | string {
  if (ancestors.has(error)) return CIRCULAR;
  ancestors.add(error);
  try {
    const copy = new Error(scrubText(error.message));
    Object.setPrototypeOf(copy, Object.getPrototypeOf(error));
    copy.name = scrubText(error.name);
    copy.stack = scrubText(error.stack ?? "");
    for (const [key, item] of Object.entries(error)) {
      Object.defineProperty(copy, key, { value: walk(item, ancestors), enumerable: true, writable: true, configurable: true });
    }
    if (error.cause !== undefined) copy.cause = walk(error.cause, ancestors);
    return copy;
  } finally {
    ancestors.delete(error);
  }
}

// A byte array is logged as numbers, which the text search cannot see.
function holdsSecret(value: object): boolean {
  if (!Array.isArray(value) && !ArrayBuffer.isView(value)) return false;
  let text = "";
  for (const item of value as Iterable<unknown>) {
    if (typeof item !== "number") return false;
    text += String.fromCharCode(item);
  }
  return scrubText(text) !== text;
}

function jsonValueOf(value: object): unknown {
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  return typeof toJSON === "function" ? toJSON.call(value) : value;
}
