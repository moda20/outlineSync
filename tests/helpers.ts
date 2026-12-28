import fs from "node:fs";
import { createHmac } from "node:crypto";
import path from "node:path";
import { afterEach } from "bun:test";
import type { RuntimeEnvironment } from "../src/platform/paths";
import { clearSecrets } from "../src/logging/scrub";

export const PROJECT_ROOT = path.join(import.meta.dirname, "..");
export const TEST_TMP_ROOT = path.join(PROJECT_ROOT, ".tmp", "test");

export const FAKE_KEY = "ol_api_" + "PROBEKEY".repeat(4);
export const FAKE_SECRET = "ol_whs_" + "PROBESECRET".repeat(4);
export const ENV_WITH_SECRETS = { OUTLINE_API_KEY: FAKE_KEY, OUTLINE_WEBHOOK_SECRET: FAKE_SECRET };

// Outline's calculation, written out here instead of being reused from the app.
export function outlineSignature(body: string | Uint8Array, secret: string, timestamp: number = Date.now()): string {
  const digest = createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex");
  return `t=${timestamp},s=${digest}`;
}

export const MAC: RuntimeEnvironment = { platform: "darwin", home: "/Users/tester", env: {}, inContainer: false };
export const LINUX: RuntimeEnvironment = { platform: "linux", home: "/home/tester", env: {}, inContainer: false };
export const DOCKER: RuntimeEnvironment = { platform: "linux", home: "/home/tester", env: {}, inContainer: true };

export const MINIMAL_YAML = [
  "server:",
  "  webhookSecret: ${OUTLINE_WEBHOOK_SECRET}",
  "outline:",
  "  apiKey: ${OUTLINE_API_KEY}",
  "sync:",
  "  targets:",
  "    - kind: collection",
  "      collection: Personal",
  "",
].join("\n");

export function useTempDirs(): (prefix: string) => string {
  const created: string[] = [];
  afterEach(() => {
    for (const dir of created.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.mkdirSync(TEST_TMP_ROOT, { recursive: true, mode: 0o700 });
  return (prefix: string) => {
    const dir = fs.mkdtempSync(path.join(TEST_TMP_ROOT, `${prefix}-`));
    created.push(dir);
    return dir;
  };
}

export function writeConfig(dir: string, source: string, name = "config.yaml"): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, source);
  return file;
}

export function readLogLines(dir: string): Record<string, unknown>[] {
  return fs
    .readFileSync(path.join(dir, "app.log"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export function waitFor(condition: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const poll = (): Promise<void> => {
    if (condition()) return Promise.resolve();
    if (performance.now() > deadline) return Promise.reject(new Error(`timed out waiting for ${label}`));
    return new Promise((resolve) => setTimeout(resolve, 5)).then(poll);
  };
  return poll();
}

export function useCleanSecrets(): void {
  afterEach(clearSecrets);
}
