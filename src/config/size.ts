const SIZE_PATTERN = /^(\d+)([kKmMgG]?)$/;
const UNIT_BYTES: Readonly<Record<string, number>> = { k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

export const SIZE_HINT = "a whole number followed by k, m or g, like 10m";

function sizeBytes(value: string): number | undefined {
  const match = SIZE_PATTERN.exec(value);
  if (match === null) return undefined;
  const unit = (match[2] ?? "").toLowerCase();
  const bytes = Number(match[1]) * (UNIT_BYTES[unit] ?? 1);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

export function parseSize(value: string): number {
  const bytes = sizeBytes(value);
  if (bytes === undefined) throw new RangeError(`invalid size: expected ${SIZE_HINT}`);
  return bytes;
}

export function isValidSize(value: string): boolean {
  return sizeBytes(value) !== undefined;
}
