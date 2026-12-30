import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const OUTPUT = path.join(DIST, "index.js");

// One file, no runtime of its own: the bundle needs Node 24.15 or Bun 1.4 on the machine that
// runs it, which is what the engines field of package.json says and the entry guard checks.
const built = await Bun.build({
  entrypoints: [path.join(ROOT, "src", "index.ts")],
  target: "node",
  format: "esm",
  outdir: DIST,
  banner: "#!/usr/bin/env node",
});
if (!built.success) {
  for (const message of built.logs) console.error(message);
  process.exit(1);
}

mkdirSync(path.join(DIST, "menubar"), { recursive: true });
copyFileSync(path.join(ROOT, "src", "menubar", "main.swift"), path.join(DIST, "menubar", "main.swift"));
// The image build context carries no deploy/ folder, and a container has no systemd user manager to
// install a service in; every packaged layout does ship the template.
const unitTemplate = path.join(ROOT, "deploy", "systemd", "outlineSync.service.example");
if (existsSync(unitTemplate)) {
  mkdirSync(path.join(DIST, "systemd"), { recursive: true });
  copyFileSync(unitTemplate, path.join(DIST, "systemd", "outlineSync.service.example"));
}
chmodSync(OUTPUT, 0o755);

const artifact = await Bun.file(OUTPUT).text();
if (!/^#!\/usr\/bin\/env node\n/u.test(artifact)) {
  console.error("build: the bundle does not start with the node shebang");
  process.exit(1);
}
const mentions = artifact.match(/["']node:sqlite["']/gu)?.length ?? 0;
if (mentions !== 1) {
  console.error("build: the bundle must mention node:sqlite exactly once, for the lazy load");
  process.exit(1);
}
for (const [pattern, problem] of [
  [/(?:from\s*|import\s*\(\s*|require\s*\(\s*)["']bun:/u, "the bundle still imports a bun: module"],
  [/(?:from\s*|import\s*\(\s*)["']node:sqlite["']/u, "the bundle imports node:sqlite statically; the driver must load it lazily so an old runtime hears the floor message"],
  [/\bBun\s*[.[]/u, "the bundle still uses the Bun global"],
] as const) {
  if (pattern.test(artifact)) {
    console.error(`build: ${problem}`);
    process.exit(1);
  }
}

console.log(`built dist/index.js (${Math.round(statSync(OUTPUT).size / 1024)} KiB) and dist/menubar/main.swift`);
