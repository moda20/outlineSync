import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.join(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const version = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { version: string }).version;
const NAME = `outline-sync-cli-v${version}`;

const formula = readFileSync(path.join(ROOT, "deploy/homebrew/Formula/outline-sync-cli.rb"), "utf8");
const inFormula = /releases\/download\/v(\d+\.\d+\.\d+)\//u.exec(formula)?.[1];
if (inFormula !== version) {
  console.error(`release: the formula points at v${inFormula ?? "none"} while package.json is at v${version}; update the formula's url first`);
  process.exit(1);
}

// npm pack runs prepack, which builds the bundle; everything it ships is what the tarballs need.
const packed = spawnSync("npm", ["pack", "--pack-destination", "dist"], { cwd: ROOT, stdio: "inherit" });
if (packed.error !== undefined) {
  console.error(`release: npm could not run (${packed.error.message})`);
  process.exit(1);
}
if (packed.status !== 0) process.exit(packed.status ?? 1);
const npmTarball = path.join(DIST, `outline-sync-cli-${version}.tgz`);
if (!existsSync(npmTarball)) {
  console.error(`release: npm pack produced no ${npmTarball}`);
  process.exit(1);
}

const staging = path.join(DIST, "release", NAME);
rmSync(staging, { recursive: true, force: true });
mkdirSync(path.join(staging, "dist", "menubar"), { recursive: true });
copyFileSync(path.join(DIST, "index.js"), path.join(staging, "dist", "index.js"));
copyFileSync(path.join(DIST, "menubar", "main.swift"), path.join(staging, "dist", "menubar", "main.swift"));
// The marker tells Node the bundle is ESM in a folder that has no package.json of its own.
writeFileSync(path.join(staging, "dist", "package.json"), `${JSON.stringify({ type: "module", private: true }, null, 2)}\n`);
mkdirSync(path.join(staging, "examples"), { recursive: true });
copyFileSync(path.join(ROOT, "config.example.yaml"), path.join(staging, "examples", "config.example.yaml"));
copyFileSync(path.join(ROOT, ".env.example"), path.join(staging, "examples", ".env.example"));
copyFileSync(path.join(ROOT, "README.md"), path.join(staging, "README.md"));
copyFileSync(path.join(ROOT, "LICENSE"), path.join(staging, "LICENSE"));

const tarball = path.join(DIST, `${NAME}.tar.gz`);
const archived = spawnSync("tar", ["-czf", tarball, "-C", path.join(DIST, "release"), NAME], { cwd: ROOT });
if (archived.error !== undefined) {
  console.error(`release: tar could not run (${archived.error.message})`);
  process.exit(1);
}
if (archived.status !== 0) process.exit(1);

const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
writeFileSync(`${tarball}.sha256`, `${sha256}  ${path.basename(tarball)}\n`);
console.log(`dist/${NAME}.tar.gz`);
console.log(`sha256 ${sha256}`);
console.log(`npm  ${path.basename(npmTarball)}  (local only; the release workflow does not publish to npm)`);
console.log(`brew pushing tag v${version} makes the release workflow attach ${NAME}.tar.gz and put its sha256 in the release body; copy that sha256 into deploy/homebrew/Formula/outline-sync-cli.rb`);
