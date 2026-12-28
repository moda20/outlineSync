import { readFileSync } from "node:fs";
import path from "node:path";

const LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/u;
const QUOTED = /^(['"])(.*)\1$/su;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// A small .env reader for the Node run: plain KEY=value lines, quoted or not, filled in only
// where the environment carries nothing. Bun loads .env itself; this covers the same everyday
// use under Node.
export function loadDotEnv(env: Record<string, string | undefined> = process.env, cwd: string = process.cwd()): void {
  let text: string;
  try {
    text = readFileSync(path.join(cwd, ".env"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/u)) {
    const match = LINE.exec(line);
    if (match === null) continue;
    const name = match[1];
    const value = match[2] ?? "";
    if (name === undefined || UNSAFE_KEYS.has(name)) continue;
    if (env[name] === undefined) env[name] = unquote(value);
  }
}

function unquote(value: string): string {
  return QUOTED.exec(value)?.[2] ?? value;
}
