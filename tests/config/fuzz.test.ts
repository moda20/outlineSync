import path from "node:path";
import { describe, expect, test } from "bun:test";
import { runCli, type CliIO } from "../../src/cli/program";
import { ConfigError, loadConfig } from "../../src/config/loader";
import { maskConfig } from "../../src/config/mask";
import { clearSecrets } from "../../src/logging/scrub";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, useTempDirs, writeConfig } from "../helpers";

// A deeper sweep can be run with OUTLINESYNC_FUZZ_SEED and OUTLINESYNC_FUZZ_SAMPLES.
const SEED = Number(process.env.OUTLINESYNC_FUZZ_SEED ?? 0x0d17c1e);
const SAMPLES = Number(process.env.OUTLINESYNC_FUZZ_SAMPLES ?? 600);
const TOKENS = [": ", "\n", "  ", "\t", "${", "}", "$", "- ", "---", "<<: ", "&a ", "*a", "!t ", '"', "'", "[", "]", "{", "}", "#", "|", ">", "?", ",", "\0", "\\", "%YAML 1.2\n", "…", "\u{1F600}", "true", "null", ".nan", "0x1F", "1e400"];
const NOISE = "abcXYZ019_-:. \t\n/\\\"'{}[]#&*!|>%@~,?$()\u00e9\u4e2d\u0001\u007f";

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

function generator(seed: number) {
  const next = prng(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const noise = (length: number) => Array.from({ length }, () => pick([...NOISE])).join("");

  return {
    garbage: () => noise(1 + Math.floor(next() * 400)),
    bytes: () => Array.from({ length: 1 + Math.floor(next() * 120) }, () => String.fromCharCode(Math.floor(next() * 256))).join(""),
    mutated: () => {
      let text = MINIMAL_YAML;
      for (let round = 0; round < 1 + Math.floor(next() * 6); round++) {
        const at = Math.floor(next() * text.length);
        const cut = Math.floor(next() * 20);
        text = text.slice(0, at) + pick(TOKENS) + text.slice(at + cut);
      }
      return text;
    },
    planted: (text: string) => {
      const at = Math.floor(next() * (text.length + 1));
      return text.slice(0, at) + pick([FAKE_KEY, FAKE_SECRET, `\${${FAKE_KEY}}`, ` ${FAKE_SECRET} `, `"${FAKE_KEY}"`]) + text.slice(at);
    },
  };
}

function leaked(...texts: string[]): boolean {
  return texts.some((text) => text.includes(FAKE_KEY.slice(2)) || text.includes(FAKE_SECRET.slice(2)));
}

describe("fuzz: no config can crash the loader or leak a secret", () => {
  const tmp = useTempDirs();
  const io: CliIO = { out: () => undefined, err: () => undefined };

  test.each(["garbage", "bytes", "mutated"] as const)("documents from %s", async (kind) => {
    const dir = tmp("fuzz");
    const file = path.join(dir, "config.yaml");
    const cli = (options: Parameters<typeof loadConfig>[0]) => loadConfig({ env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir, ...options });
    const gen = generator(SEED);
    let accepted = 0;
    for (let sample = 0; sample < SAMPLES; sample++) {
      const text = gen.planted(kind === "garbage" ? gen.garbage() : kind === "bytes" ? gen.bytes() : gen.mutated());
      writeConfig(dir, text);
      const label = `seed ${SEED} ${kind} sample ${sample}: ${JSON.stringify(text.slice(0, 80))}`;
      clearSecrets();
      try {
        const loaded = cli({ configPath: file });
        accepted++;
        expect(leaked(JSON.stringify(maskConfig(loaded.config, loaded.envRefs))), label).toBe(false);
      } catch (caught) {
        expect(caught, label).toBeInstanceOf(ConfigError);
        const error = caught as ConfigError;
        expect(error.exitCode, label).toBe(2);
        expect(leaked(error.message, error.stack ?? "", error.report().join("\n"), JSON.stringify(error.problems)), label).toBe(false);
        for (const problem of error.problems) {
          if (problem.line !== undefined) {
            expect(problem.line, label).toBeGreaterThan(0);
            expect(problem.column, label).toBeGreaterThan(0);
          }
        }
      }
      const code = await runCli(["bun", "outline-sync", "validate", "--config", file], io, { loadConfig: cli });
      expect([0, 2], label).toContain(code);
    }
    if (kind === "mutated") expect(accepted, "some mutated documents must still be accepted for the sweep to mean anything").toBeGreaterThan(0);
  });
});
