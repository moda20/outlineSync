const MINIMUM_BUN = "1.4";

export interface RuntimeVersions {
  readonly node?: string | undefined;
  readonly bun?: string | undefined;
}

// node:sqlite arrived in Node 22.5 behind a flag; it stopped warning in 24.15 and in 25.7, and
// from 26 on it carries no warning at all. Bun implements the module from 1.4. The engines
// field is only a warning for npm installs, so the entry itself says what it needs.
export function runtimeProblem(versions: RuntimeVersions = process.versions): string | undefined {
  const { node, bun } = versions;
  const ok = bun !== undefined ? atLeast(bun, MINIMUM_BUN) : node !== undefined ? nodeOk(node) : false;
  if (ok) return undefined;
  const running = bun !== undefined ? `Bun ${bun}` : node !== undefined ? `Node ${node}` : "an unknown runtime";
  return `outline-sync needs Node 24.15 or later, or Node 25.7 or later, or Bun ${MINIMUM_BUN} or later; this is ${running}.\n`;
}

function nodeOk(node: string): boolean {
  const plain = node.replace(/^v/u, "");
  const major = Number.parseInt(plain, 10);
  if (Number.isNaN(major) || major < 24) return false;
  if (major === 24) return atLeast(plain, "24.15");
  if (major === 25) return atLeast(plain, "25.7");
  return true;
}

function atLeast(version: string, minimum: string): boolean {
  const found = version.split(".").map((part) => Number.parseInt(part.replace(/^v/u, ""), 10));
  if (found.some((entry) => Number.isNaN(entry))) return false;
  const needed = minimum.split(".").map(Number);
  for (const [index, part] of needed.entries()) {
    if ((found[index] ?? 0) > part) return true;
    if ((found[index] ?? 0) < part) return false;
  }
  return true;
}
