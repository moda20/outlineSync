import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { loadConfig } from "../src/config/loader";
import { ENV_WITH_SECRETS, FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, PROJECT_ROOT, useCleanSecrets, useTempDirs, writeConfig } from "./helpers";

const read = (file: string): string => readFileSync(path.join(PROJECT_ROOT, file), "utf8");
const SECRET_LOOK = /ol_api_\w{8,}|ol_whs_\w{8,}/u;

// What "docker build" would send: an allowlist keeps a path only when a "!rule" names it or its folder.
function buildContextKeeps(dockerignore: string, file: string): boolean {
  const rules = dockerignore.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
  if (!rules.includes("*")) throw new Error("the .dockerignore is no longer an allowlist");
  return rules.some((rule) => rule.startsWith("!") && (file === rule.slice(1) || file.startsWith(`${rule.slice(1)}/`)));
}

describe("the image is built from pinned bases and runs without root", () => {
  const dockerfile = read("Dockerfile");

  test("the build stage uses Bun, the runtime Node, each pinned by one digest", () => {
    const from = dockerfile.split("\n").filter((line) => /^FROM /u.test(line));
    expect(from).toHaveLength(2);
    expect(from[0]).toMatch(/^FROM --platform=\$BUILDPLATFORM oven\/bun:1\.4\.5-slim@sha256:[0-9a-f]{64} AS build$/u);
    expect(from[1]).toMatch(/^FROM node:24-slim@sha256:[0-9a-f]{64}$/u);
  });

  test("the app runs as the image's node user, with a health check and the port declared", () => {
    expect(dockerfile).toMatch(/^USER node$/mu);
    expect(dockerfile).toMatch(/^EXPOSE 48127$/mu);
    expect(dockerfile).toMatch(/^RUN \["node", "dist\/index\.js", "version"\]$/mu);
    const health = dockerfile.split("\n").find((line) => line.startsWith("HEALTHCHECK"));
    expect(health).toMatch(/--interval=\d+s --timeout=\d+s --start-period=\d+s --retries=\d+/u);
    const next = dockerfile.split("\n")[dockerfile.split("\n").indexOf(health!) + 1];
    expect(next).toContain("http://127.0.0.1:48127/health");
    expect(next).toContain("node");
    expect(dockerfile).toMatch(/^ENTRYPOINT \["node", "dist\/index\.js"\]$/mu);
    expect(dockerfile).toMatch(/^CMD \["start"\]$/mu);
    expect(dockerfile).toMatch(/OUTLINESYNC_CONFIG=\/config\/config\.yaml/u);
  });

  test("the runtime stage carries no Bun and only named files are copied in", () => {
    const runtimeStage = dockerfile.split(/^FROM node:/mu)[1] ?? "";
    expect(runtimeStage).not.toMatch(/\bbun\b/u);
    const copies = dockerfile.split("\n").filter((line) => /^COPY /u.test(line));
    expect(copies.some((line) => /\bCOPY \.(?:\s|$)/u.test(line))).toBe(false);
    const sources = copies.map((line) => line.replace(/^COPY (--from=\w+ )?/, "").trim().split(/ +/u).slice(0, -1).join(" "));
    expect(sources).toEqual(["package.json bun.lock", "src", "scripts", "/app/dist", "config.example.yaml"]);
  });
});

describe("the build context", () => {
  const dockerignore = read(".dockerignore");

  test("holds the five paths the image needs and nothing secret or local", () => {
    for (const kept of ["package.json", "bun.lock", "src/index.ts", "src/menubar/main.swift", "scripts/build.ts", "config.example.yaml"]) expect(buildContextKeeps(dockerignore, kept), kept).toBe(true);
    for (const out of [".env", ".env.example", "config.yaml", ".tmp/reports/plan.md", ".git/config", "node_modules/zod/package.json", "tests/packaging.test.ts", "docs/Personal/Agents.md", "data/outline-sync.sqlite", "logs/app.log", "dist/index.js", "Dockerfile", "docker-compose.example.yml", "deploy/systemd/outlineSync.service.example"]) {
      expect(buildContextKeeps(dockerignore, out), out).toBe(false);
    }
  });
});

describe("the built layout", () => {
  test("carries the menubar source and the systemd unit template beside the bundle", () => {
    expect(existsSync(path.join(PROJECT_ROOT, "dist", "menubar", "main.swift"))).toBe(true);
    expect(existsSync(path.join(PROJECT_ROOT, "dist", "systemd", "outlineSync.service.example"))).toBe(true);
  });
});

describe("the compose example", () => {
  const compose = YAML.parse(read("docker-compose.example.yml")) as { services: Record<string, Record<string, unknown>>; volumes: Record<string, unknown> };
  const service = compose.services.outlinesync!;

  test("is one service with the protections on", () => {
    expect(Object.keys(compose.services)).toEqual(["outlinesync"]);
    expect(service.init).toBe(true);
    expect(service.restart).toBe("unless-stopped");
    expect(service.read_only).toBe(true);
    expect(service.cap_drop).toEqual(["ALL"]);
    expect(service.security_opt).toEqual(["no-new-privileges:true"]);
    expect(service.tmpfs).toEqual(["/tmp"]);
    expect(service.logging).toEqual({ driver: "json-file", options: { "max-size": "10m", "max-file": "5" } });
  });

  test("publishes the port on the host's loopback address only", () => {
    expect(service.ports).toEqual(["127.0.0.1:48127:48127"]);
  });

  test("takes its secrets from variables, stops without them, and mounts the config read-only", () => {
    const environment = service.environment as Record<string, string>;
    expect(environment).toEqual({ OUTLINE_API_KEY: "${OUTLINE_API_KEY:?set OUTLINE_API_KEY in the .env file}", OUTLINE_WEBHOOK_SECRET: "${OUTLINE_WEBHOOK_SECRET:?set OUTLINE_WEBHOOK_SECRET in the .env file}", OUTLINESYNC_CONFIG: "/config/config.yaml" });
    const mounts = service.volumes as string[];
    expect(mounts).toContain("./config.yaml:/config/config.yaml:ro");
    expect(mounts).toContain("outlinesync-data:/data");
    expect(compose.volumes).toEqual({ "outlinesync-data": null });
    expect(read("docker-compose.example.yml")).not.toMatch(SECRET_LOOK);
  });
});

describe("the background-service examples", () => {
  const plist = read("deploy/launchd/dev.moda20.outlineSync.plist.example");
  const unit = read("deploy/systemd/outlineSync.service.example");

  test("the launchd job starts at login, is kept alive, restarts slowly and names its config file", () => {
    expect(plist).toContain("<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\"");
    for (const key of ["Label", "ProgramArguments", "WorkingDirectory", "EnvironmentVariables", "RunAtLoad", "KeepAlive", "ThrottleInterval", "StandardOutPath", "StandardErrorPath"]) expect(plist, key).toContain(`<key>${key}</key>`);
    expect(plist).toContain("<string>dev.moda20.outlineSync</string>");
    expect(plist).toMatch(
      /<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/Users\/USER\/outlineSync\/dist\/index\.js<\/string>\s*<string>start<\/string>\s*<string>--config<\/string>\s*<string>\/Users\/USER\/outlineSync\/config\.yaml<\/string>/u,
    );
    expect(plist).toMatch(/<key>ThrottleInterval<\/key>\s*<integer>\d+<\/integer>/u);
    expect(plist).toMatch(/<string>\/Users\/USER\/Library\/Logs\/outlineSync\.launchd\.(out|err)\.log<\/string>/u);
    expect(plist).not.toContain("/tmp/");
    expect(plist.match(/<dict>/gu)).toHaveLength(plist.match(/<\/dict>/gu)?.length ?? 0);
    expect(plist).not.toMatch(SECRET_LOOK);
  });

  test("the systemd user service reads its secrets from a file and is restarted on failure", () => {
    const section = (name: string): string => unit.split(`[${name}]`)[1]?.split(/\n\[/u)[0] ?? "";
    for (const name of ["Unit", "Service", "Install"]) expect(unit, name).toContain(`[${name}]`);
    expect(section("Service")).toMatch(/^ExecStart=\/usr\/bin\/node %h\/outlineSync\/dist\/index\.js start --config %h\/outlineSync\/config\.yaml$/mu);
    expect(section("Service")).toMatch(/^EnvironmentFile=-%h\/outlineSync\/\.env$/mu);
    expect(section("Service")).toMatch(/^Restart=on-failure$/mu);
    expect(section("Service")).toMatch(/^WorkingDirectory=%h\/outlineSync$/mu);
    expect(section("Service")).toMatch(/^NoNewPrivileges=yes$/mu);
    expect(section("Install")).toContain("WantedBy=default.target");
    expect(unit).not.toMatch(SECRET_LOOK);
  });
});

describe("the Homebrew formula", () => {
  const formula = read("deploy/homebrew/Formula/outline-sync-cli.rb");

  test("installs the built bundle on Homebrew's Node", () => {
    expect(formula).toMatch(/^class OutlineSyncCli < Formula$/mu);
    expect(formula).toMatch(/^  desc "Sync Outline documents to local markdown files"$/mu);
    expect(formula).toMatch(/^  license "MIT"$/mu);
    expect(formula).toMatch(/^  depends_on "node"$/mu);
    expect(formula).toMatch(/url "https:\/\/github\.com\/moda20\/outlineSync\/releases\/download\/v\d+\.\d+\.\d+\/outline-sync-cli-v\d+\.\d+\.\d+\.tar\.gz"/u);
    expect(formula).toMatch(/sha256 "[0-9a-f]{64}"/u);
    expect(formula).toMatch(/livecheck do/u);
    expect(formula).toContain("regex(/^v?(\\d+(?:\\.\\d+)+)$/i)");
  });

  test("puts the bundle, the module marker and the examples in libexec, and one command on the PATH", () => {
    expect(formula).toMatch(/libexec\.install "dist\/index\.js"/u);
    expect(formula).toMatch(/libexec\.install "dist\/package\.json"/u);
    expect(formula).toMatch(/\(libexec\/"menubar"\)\.install "dist\/menubar\/main\.swift"/u);
    expect(formula).toMatch(/\(libexec\/"systemd"\)\.install "dist\/systemd\/outlineSync\.service\.example"/u);
    expect(formula).toMatch(/\(libexec\/"examples"\)\.install "examples\/config\.example\.yaml", "examples\/\.env\.example"/u);
    expect(formula).toMatch(/bin\.install_symlink libexec\/"index\.js" => "outline-sync"/u);
    expect(formula).toMatch(/def caveats/u);
    expect(formula).toMatch(/assert_match version\.to_s, shell_output\("#\{bin\}\/outline-sync --version"\)/u);
  });
});

describe("the release tarball", () => {
  const release = read("scripts/release.ts");

  test("stages exactly what the formula installs, with the module marker beside the bundle", () => {
    for (const staged of [
      'path.join(staging, "dist", "index.js")',
      'path.join(staging, "dist", "package.json")',
      'path.join(staging, "dist", "menubar", "main.swift")',
      'path.join(staging, "dist", "systemd", "outlineSync.service.example")',
      'path.join(staging, "examples", "config.example.yaml")',
      'path.join(staging, "examples", ".env.example")',
    ]) {
      expect(release, staged).toContain(staged);
    }
    expect(release).toContain('JSON.stringify({ type: "module"');
    expect(release).toContain("inFormula");
    expect(release).toContain(".sha256");
    expect(release).toContain("sha256");
    // Every path staged into the folder, folders included; the tarball holds these and nothing else.
    const stagedPaths = [...release.matchAll(/path\.join\(staging, ([^)]+)\)/gu)].map(([, args]) => args!.split(", ").map((part) => part.replace(/"/gu, "")).join("/"));
    expect([...new Set(stagedPaths)].sort()).toEqual(["LICENSE", "README.md", "dist/index.js", "dist/menubar", "dist/menubar/main.swift", "dist/package.json", "dist/systemd", "dist/systemd/outlineSync.service.example", "examples", "examples/.env.example", "examples/config.example.yaml"]);
  });

  test("stages no Docker files, so the extracted folder is never a build context", () => {
    expect(release).not.toContain("Dockerfile");
    expect(release).not.toContain("docker-compose");
    expect(release).not.toContain(".dockerignore");
  });

  test("stages the systemd template only when the build put one in dist, like build.ts does", () => {
    expect(release).toMatch(
      /const unitTemplate = path\.join\(DIST, "systemd", "outlineSync\.service\.example"\);\nif \(existsSync\(unitTemplate\)\) \{\n  mkdirSync\(path\.join\(staging, "dist", "systemd"\), \{ recursive: true \}\);\n  copyFileSync\(unitTemplate, path\.join\(staging, "dist", "systemd", "outlineSync\.service\.example"\)\);\n\}/u,
    );
  });
});

describe("the release workflow", () => {
  const workflow = read(".github/workflows/release.yml");
  type Step = { name?: string; id?: string; run?: string; uses?: string; env?: Record<string, unknown>; with?: Record<string, unknown> };
  type Job = { needs?: string | string[]; "runs-on"?: string; "timeout-minutes"?: number; permissions?: Record<string, string>; steps?: Step[] };
  const parsed = YAML.parse(workflow) as {
    permissions?: Record<string, string>;
    on?: Record<string, { tags?: string[] }>;
    jobs?: Record<string, Job>;
  };
  const verifyJob = parsed.jobs!.verify!;
  const releaseJob = parsed.jobs!.release!;

  test("is triggered by version tags only, and the release job may write releases and nothing else", () => {
    expect(parsed.on).toEqual({ push: { tags: ["v*"] } });
    expect(releaseJob["runs-on"]).toBe("ubuntu-24.04");
    expect(releaseJob["timeout-minutes"]).toBe(30);
    expect(releaseJob.permissions).toEqual({ contents: "write" });
    expect(parsed.permissions).toEqual({ contents: "read" });
  });

  test("runs verify, then the image and npm, then the release, each with only the permissions it needs", () => {
    expect(Object.keys(parsed.jobs!)).toEqual(["verify", "publish-image", "publish-npm", "release"]);
    expect(parsed.jobs!["publish-image"]!.needs).toBe("verify");
    expect(parsed.jobs!["publish-npm"]!.needs).toBe("verify");
    expect(releaseJob.needs).toEqual(["verify", "publish-image", "publish-npm"]);
    expect(verifyJob["runs-on"]).toBe("ubuntu-24.04");
    expect(verifyJob["timeout-minutes"]).toBe(30);
    expect(verifyJob.permissions).toEqual({ contents: "read" });
  });

  test("pins every action to its reviewed commit, and uses no stored secret", () => {
    const reviewed = [
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
      "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
      "docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1",
      "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069",
      "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
      "ncipollo/release-action@339a81892b84b4eeb0f6e744e4574d79d0d9b8dd",
    ];
    const uses = workflow.split("\n").filter((line) => /^\s*uses: /u.test(line)).map((line) => line.trim().replace(/^uses: /u, "").split(/\s+/u)[0]!);
    for (const use of uses) expect(reviewed, use).toContain(use);
    expect(new Set(uses)).toEqual(new Set(reviewed));
    expect(workflow).toContain("persist-credentials: false");
    expect(workflow).toContain("fetch-depth: 0");
    expect(workflow).toContain("GH_TOKEN: ${{ github.token }}");
    expect(workflow).toContain("GHCR_TOKEN: ${{ github.token }}");
    expect(workflow).toContain("GH_REPO: ${{ github.repository }}");
    expect(workflow).not.toContain("${{ secrets.");
  });

  test("every checkout leaves no credential behind, and no expression reaches a script", () => {
    const lines = workflow.split("\n");
    const checkouts = lines.filter((line) => line.includes("uses: actions/checkout@")).length;
    expect(lines.filter((line) => line.trim() === "persist-credentials: false")).toHaveLength(checkouts);
    for (const [jobName, job] of Object.entries(parsed.jobs!)) {
      for (const step of job.steps ?? []) {
        if (step.run !== undefined) expect(step.run, `${jobName}: ${step.name ?? ""}`).not.toContain("${{");
      }
    }
    for (const line of lines.filter((line) => line.includes("${{"))) {
      expect(line, line).toMatch(/^\s+[A-Za-z_][A-Za-z0-9_-]*: /u);
    }
  });

  test("refuses unreleased tag shapes in all four jobs, and checks the version in each", () => {
    const guard = '[[ ! "${TAG}" =~ ^v[0-9]+\\.[0-9]+\\.[0-9]+$ ]]';
    expect(workflow.split(guard)).toHaveLength(5);
    expect(workflow.match(/jq -r \.version package\.json/gu)).toHaveLength(2);
    expect(workflow.match(/grep -q "releases\/download\/v\$\{VERSION\}\/" deploy\/homebrew\/Formula\/outline-sync-cli\.rb/gu)).toHaveLength(2);
    expect(workflow).toContain('if [ ! -f "dist/outline-sync-cli-${VERSION}.tgz" ]');
    const verifyGuard = verifyJob.steps!.find((step) => step.name === "Refuse tags that are not released versions");
    expect(verifyGuard, verifyJob.steps!.map((step) => step.name ?? "").join(" | ")).toBeDefined();
    expect(verifyGuard!.run).toContain('VERSION="$(node -p \'require("./package.json").version\')"');
    expect(verifyGuard!.run).toContain("process.versions.node");
    expect(verifyGuard!.run).toContain('require("./package.json").engines.node');
    expect(workflow).not.toContain("minor < 15");
  });

  test("turns off the default action caches", () => {
    expect(workflow).toMatch(/package-manager-cache:\s*false/u);
    expect(workflow).toMatch(/no-cache:\s*true/u);
    expect(workflow).not.toMatch(/^\s*cache:\s*\S+/mu);
  });

  test("fails the verify job when either tarball is missing, and warns before replacing a published one", () => {
    expect(workflow.match(/if-no-files-found:\s*error/gu)).toHaveLength(2);
    expect(workflow).toContain("::warning::the tarball was rebuilt");
    expect(workflow).toContain("removeArtifacts: true");
    expect(workflow).toContain("grep 'for the Homebrew formula'");
    expect(workflow).toContain('elif grep -qiE "not found|404"');
    expect(workflow).toContain("could not check the existing release");
  });

  test("attaches exactly the two assets, and neither the npm tarball nor the checksum file", () => {
    const releaseStep = releaseJob.steps!.find((step) => step.name === "Create the GitHub release")!;
    const artifacts = String(releaseStep.with!.artifacts);
    expect(artifacts.split("\n").filter((line) => line !== "").map((line) => line.trim())).toEqual(["dist/*.tar.gz", "README.md"]);
    expect(artifacts).not.toMatch(/\.(tgz|sha256)/u);
    expect(workflow).not.toContain("deploy/docker");
    // The glob is the same one verify uploaded, and the download put only that tarball in dist/.
    expect(workflow.match(/dist\/\*\.tar\.gz/gu)).toHaveLength(2);
  });

  test("runs the suite and both extracted tarballs in verify, and uploads the validated npm tarball last", () => {
    const names = verifyJob.steps!.map((step) => step.name ?? "");
    const order = [
      "Install dependencies",
      "Build and run the test suite",
      "Package the release tarball",
      "Run the extracted tarball the way a user would",
      "Upload the tarball the step above validated",
      "Run the npm tarball the way a user would",
      "Upload the npm tarball the step above validated",
    ].map((name) => names.indexOf(name));
    for (const index of order) expect(index, names.join(" | ")).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    const byName = (name: string): Step => verifyJob.steps![names.indexOf(name)]!;
    expect(byName("Build and run the test suite").run).toBe("npm test");
    expect(byName("Package the release tarball").run).toBe("bun scripts/release.ts");
    expect(byName("Run the extracted tarball the way a user would").run).toContain('node "${LAYOUT}/${FOLDER}/dist/index.js" version');
    expect(byName("Run the extracted tarball the way a user would").run).not.toMatch(/\bdocker\b/u);
    expect(byName("Run the npm tarball the way a user would").run).toContain('tar -xzf "dist/outline-sync-cli-${VERSION}.tgz"');
    expect(byName("Run the npm tarball the way a user would").run).toContain('node "${LAYOUT}/package/dist/index.js" version');
    expect(byName("Upload the npm tarball the step above validated").with).toEqual({ name: "npm-tarball", path: "dist/*.tgz", "if-no-files-found": "error" });
    expect(names[names.length - 1]).toBe("Upload the npm tarball the step above validated");
  });

  test("the release job downloads the tarball verify validated, then writes the notes, then releases", () => {
    const names = releaseJob.steps!.map((step) => step.name ?? "");
    const order = ["Download the tarball the verify job validated", "Write the release notes", "Create the GitHub release"].map((name) => names.indexOf(name));
    for (const index of order) expect(index, names.join(" | ")).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("the notes step produces what the release action consumes", () => {
    const notes = releaseJob.steps!.find((step) => step.name === "Write the release notes");
    expect(notes, releaseJob.steps!.map((step) => step.name ?? "").join(" | ")).toBeDefined();
    expect(notes!.id).toBe("notes");
    expect(Object.keys(notes!.env!)).toEqual(["GH_TOKEN", "GH_REPO"]);
    expect(notes!.run).toContain('echo "version=${VERSION}" >> "${GITHUB_OUTPUT}"');
    expect(notes!.run).toContain('echo "body=${BODY}" >> "${GITHUB_OUTPUT}"');
  });

  test("the release action receives exactly the intended inputs, and none that move badges or drafts", () => {
    const action = releaseJob.steps!.find((step) => step.name === "Create the GitHub release")!;
    expect(Object.keys(action.with!)).toEqual(["allowUpdates", "removeArtifacts", "artifactErrorsFailBuild", "tag", "name", "bodyFile", "artifacts"]);
  });

  test("writes changes since the previous version tag and falls back to an initial-release note", () => {
    expect(workflow).toContain("git describe --abbrev=0 --tags --exclude='*-*' --match 'v[0-9]*'");
    expect(workflow).toContain("git log --format='- %s' \"${PREV}..${TAG}\"");
    expect(workflow).toContain("head -n 200");
    expect(workflow).toContain('echo "- Initial release."');
    expect(workflow).toContain('echo "Full changes: [${PREV}...${TAG}](https://github.com/${REPO}/compare/${PREV}...${TAG})"');
    expect(workflow).toContain("[README — Quick start](https://github.com/${REPO}/blob/${TAG}/README.md#quick-start)");
  });

  test("ships the two assets and re-runs without duplicating the release", () => {
    const releaseStep = releaseJob.steps!.find((step) => step.name === "Create the GitHub release")!;
    expect(releaseStep.uses).toBe("ncipollo/release-action@339a81892b84b4eeb0f6e744e4574d79d0d9b8dd");
    expect(releaseStep.with).toMatchObject({ allowUpdates: true, removeArtifacts: true, artifactErrorsFailBuild: true });
    expect(String(releaseStep.with!.tag)).toBe("${{ github.ref_name }}");
    expect(String(releaseStep.with!.name)).toBe("outline-sync-cli ${{ steps.notes.outputs.version }}");
    expect(String(releaseStep.with!.bodyFile)).toBe("${{ steps.notes.outputs.body }}");
    expect(releaseStep.with!.generateReleaseNotes).toBeUndefined();
    expect(workflow).toContain("gh release view");
    expect(workflow).not.toContain("gh release create");
    expect(workflow).not.toContain("gh release upload");
    expect(workflow).not.toContain("gh release edit");
  });
});

describe("the image publishing job", () => {
  const workflow = read(".github/workflows/release.yml");
  type Step = { name?: string; run?: string; uses?: string; env?: Record<string, unknown> };
  const parsed = YAML.parse(workflow) as {
    jobs?: Record<string, { needs?: string | string[]; "runs-on"?: string; "timeout-minutes"?: number; permissions?: Record<string, string>; steps?: Step[] }>;
  };
  const job = parsed.jobs!["publish-image"]!;

  test("waits for the verify job, and the release job waits for it", () => {
    expect(job.needs).toBe("verify");
    expect(parsed.jobs!.release!.needs).toContain("publish-image");
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(job["timeout-minutes"]).toBe(30);
  });

  test("may write container packages and nothing else", () => {
    expect(job.permissions).toEqual({ contents: "read", packages: "write" });
  });

  test("pins the docker actions to full commit SHAs, like every other action", () => {
    expect(workflow).toMatch(/docker\/setup-qemu-action@[0-9a-f]{40}\s+# v/u);
    expect(workflow).toMatch(/docker\/setup-buildx-action@[0-9a-f]{40}\s+# v/u);
  });

  test("builds both platforms, tags the version and, when newest, latest, and pushes to the container registry", () => {
    const build = workflow.split("\n").find((line) => line.includes("docker buildx build"));
    expect(build).toContain('docker buildx build --platform linux/amd64,linux/arm64 "${TAGS[@]}" --push .');
    expect(workflow).toContain('TAGS=(-t "${IMAGE}:${VERSION}")');
    expect(workflow).toContain('TAGS+=(-t "${IMAGE}:latest")');
    expect(workflow).toContain('if [ "${TAG}" = "${NEWEST}" ]; then');
    expect(workflow).toContain("git tag --list 'v[0-9]*' --sort=-v:refname | grep -E '^v[0-9]+\\.[0-9]+\\.[0-9]+$' | head -n 1");
    expect(workflow).toContain('IMAGE="ghcr.io/$(printf %s "${GITHUB_REPOSITORY}" | tr "[:upper:]" "[:lower:]")"');
    expect(workflow).toContain('docker buildx imagetools inspect "${IMAGE}:${VERSION}"');
  });

  test("logs in with the job token over stdin and stores no secret", () => {
    expect(workflow).toContain("GHCR_TOKEN: ${{ github.token }}");
    expect(workflow).toContain('printf %s "${GHCR_TOKEN}" | docker login ghcr.io -u "${GITHUB_ACTOR}" --password-stdin');
    expect(workflow).not.toContain("${{ secrets.");
  });

  test("refuses to finish while the image is private, and does so without any token", () => {
    const step = job.steps!.find((candidate) => candidate.name === "Refuse to finish while the image is private");
    expect(step, job.steps!.map((candidate) => candidate.name ?? "").join(" | ")).toBeDefined();
    expect(step!.run).toContain("https://ghcr.io/token?scope=repository:${PACKAGE}:pull&service=ghcr.io");
    expect(step!.run).toContain('if [ "${STATUS}" = "403" ]');
    expect(step!.run).toContain("::error::");
    expect(step!.run).toContain("Change visibility → Public");
    expect(step!.run).toContain("--max-time 30");
    expect(step!.run).toContain("${GITHUB_REPOSITORY_OWNER}");
    expect(step!.env).toBeUndefined();
    expect(step!.run).not.toContain("GHCR_TOKEN");
    expect(step!.run).not.toContain("GITHUB_TOKEN");
    const names = job.steps!.map((candidate) => candidate.name ?? "");
    expect(names.indexOf("Refuse to finish while the image is private")).toBeGreaterThan(names.indexOf("Log in, build and push both platforms"));
  });

  test("guards the tag against package.json's version with jq, not Node", () => {
    expect(workflow).toContain("jq -r .version package.json");
    expect(workflow).toContain('VERSION="${GITHUB_REF_NAME#v}"');
  });

  test("points the release body at the published image first", () => {
    const line = workflow.split("\n").find((l) => l.includes('echo "Docker:'));
    expect(line).toContain("docker pull ${IMAGE}:${VERSION}");
    expect(line).toContain("${IMAGE}:latest");
    expect(line).toContain("or build it from the repository's Dockerfile");
    expect(line).toContain("[DOCKER.md](https://github.com/${REPO}/blob/${TAG}/DOCKER.md)");
    expect(workflow).toContain('IMAGE="ghcr.io/$(printf %s "${REPO}" | tr "[:upper:]" "[:lower:]")"');
  });

  test("the documentation and the compose example point at the published image", () => {
    expect(read("DOCKER.md")).toContain("ghcr.io/moda20/outlinesync");
    expect(read("DOCKER.md")).toContain("docker pull ghcr.io/moda20/outlinesync");
    expect(read("README.md")).toContain("ghcr.io/moda20/outlinesync");
    expect(read("docker-compose.example.yml")).toContain("change the image: line below to");
    expect(read("docker-compose.example.yml")).toContain("ghcr.io/moda20/outlinesync:0.1.0");
  });

  test("tells a compose user to change the image line, never to add a second image key", () => {
    const docker = read("DOCKER.md");
    expect(docker).not.toMatch(/replace `build: \.`/u);
    expect(docker).not.toMatch(/`image:` in place of `build: \.`/u);
    expect(docker).toContain("delete the `build: .` line");
    expect(docker).toContain("change the `image:` line to `ghcr.io/moda20/outlinesync:0.1.0`");
    expect(read("docker-compose.example.yml")).toContain("change the image: line below to");
  });
});

describe("the npm publishing job", () => {
  const workflow = read(".github/workflows/release.yml");
  type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; env?: Record<string, unknown>; with?: Record<string, unknown> };
  const parsed = YAML.parse(workflow) as {
    jobs?: Record<string, { needs?: string | string[]; "runs-on"?: string; "timeout-minutes"?: number; permissions?: Record<string, string>; steps?: Step[] }>;
  };
  const job = parsed.jobs!["publish-npm"]!;
  const names = (): string[] => (job.steps ?? []).map((step) => step.name ?? "");

  test("waits for the verify job, and the release job waits for it", () => {
    expect(job.needs).toBe("verify");
    expect(parsed.jobs!.release!.needs).toContain("publish-npm");
    expect(job["runs-on"]).toBe("ubuntu-24.04");
    expect(job["timeout-minutes"]).toBe(30);
  });

  test("may mint an OIDC token and nothing else: no npm token secret exists anywhere", () => {
    expect(job.permissions).toEqual({ contents: "read", "id-token": "write" });
    // A NODE_AUTH_TOKEN env would make npm fall back to token auth and silently skip the
    // trusted-publishing exchange, so the job must never define one.
    expect(workflow).not.toContain("NODE_AUTH_TOKEN");
    expect((job.steps ?? []).every((step) => step.env === undefined)).toBe(true);
  });

  test("checks nothing out, installs no dependency and builds nothing: it republishes the artifact verify packed", () => {
    expect(names()).toEqual([
      "Download the tarball the verify job validated",
      "Refuse tags that are not released versions",
      "Set up Node",
      "Upgrade npm",
      "Skip versions that are already on npm",
      "Publish the tarball the verify job validated",
    ]);
    expect((job.steps ?? []).map((step) => step.uses ?? "").filter((use) => use !== "")).toEqual([
      "actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333",
      "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
    ]);
  });

  test("downloads the artifact verify uploaded under the same name and path", () => {
    const download = (job.steps ?? []).find((step) => step.name === "Download the tarball the verify job validated")!;
    expect(download, names().join(" | ")).toBeDefined();
    expect(download.with).toEqual({ name: "npm-tarball", path: "dist" });
  });

  test("checks the tag's version through the tarball's filename, which npm pack named from package.json", () => {
    const guard = (job.steps ?? []).find((step) => step.name === "Refuse tags that are not released versions")!;
    expect(guard, names().join(" | ")).toBeDefined();
    expect(guard.run).toContain('VERSION="${TAG#v}"');
    expect(guard.run).toContain('if [ ! -f "dist/outline-sync-cli-${VERSION}.tgz" ]');
  });

  test("skips a version that is already published, because an npm version can never be republished", () => {
    const skip = (job.steps ?? []).find((step) => step.name === "Skip versions that are already on npm")!;
    expect(skip, names().join(" | ")).toBeDefined();
    expect(skip.id).toBe("published");
    expect(skip.run).toBe([
      "set -euo pipefail",
      'VERSION="${GITHUB_REF_NAME#v}"',
      'if npm view "outline-sync-cli@${VERSION}" version >/dev/null 2>&1; then',
      '  echo "::notice::outline-sync-cli@${VERSION} is already published; npm versions are immutable, so it is left alone"',
      '  echo "skip=true" >> "${GITHUB_OUTPUT}"',
      "else",
      '  echo "skip=false" >> "${GITHUB_OUTPUT}"',
      "fi",
      "",
    ].join("\n"));
    const publish = (job.steps ?? []).find((step) => step.name === "Publish the tarball the verify job validated")!;
    expect(publish, names().join(" | ")).toBeDefined();
    expect(publish.if).toBe("steps.published.outputs.skip != 'true'");
  });

  test("publishes the downloaded tarball with the ./ prefix npm needs to see a file, not a GitHub shorthand", () => {
    const publish = (job.steps ?? []).find((step) => step.name === "Publish the tarball the verify job validated")!;
    expect(publish.run).toContain('npm publish "./dist/outline-sync-cli-${VERSION}.tgz" --access public');
    expect(workflow).not.toContain('npm publish "dist/outline-sync-cli-${VERSION}.tgz"');
  });

  test("uses a registry-bound Node with the caches off, and an npm new enough for the OIDC exchange", () => {
    const setup = (job.steps ?? []).find((step) => step.name === "Set up Node")!;
    expect(setup, names().join(" | ")).toBeDefined();
    expect(setup.with).toMatchObject({ "node-version": 24, "registry-url": "https://registry.npmjs.org", "package-manager-cache": false });
    const upgrade = (job.steps ?? []).find((step) => step.name === "Upgrade npm")!;
    expect(upgrade, names().join(" | ")).toBeDefined();
    expect(upgrade.run).toBe("npm install -g npm@11");
  });

  test("points the release body at the published package", () => {
    const line = workflow.split("\n").find((l) => l.includes('echo "npm:'));
    expect(line, 'echo "npm:').toBeDefined();
    expect(line).toContain("npm install -g outline-sync-cli@${VERSION}");
  });
});

describe("the example config and environment file", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  test("documents every setting in a comment, and its values are the defaults", () => {
    const source = read("config.example.yaml");
    // A setting line: "key:", or "- key:" for the first key of a list entry. A comment line starts with "#".
    const setting = /^\s*(?:- )?([A-Za-z]+):/u;
    const lines = source.split("\n");
    const keys = new Set<string>();
    const undocumented: string[] = [];
    lines.forEach((line, index) => {
      const match = setting.exec(line);
      if (match === null) return;
      const [whole = "", key = ""] = match;
      keys.add(key);
      // Documented: a comment on the line above, or on the setting's own line.
      const above = lines[index - 1] ?? "";
      // A line that names only a section ("log:") carries no value and needs no comment.
      const section = line.slice(whole.length).trim() === "";
      if (!section && key !== "targets" && !/^\s*#/u.test(above) && !/\s#\s/u.test(line.slice(whole.length))) undocumented.push(key);
    });
    expect([...keys].sort()).toEqual(
      [
        "server", "host", "port", "webhookSecret", "signatureMaxAgeMs",
        "outline", "baseUrl", "apiKey",
        "sync", "rootDir", "targets", "kind", "collection", "document", "path", "reconcileIntervalSeconds", "includeTitleHeading", "debounceMs", "deletion", "propagate", "conflict", "mode",
        "storage", "sqlitePath",
        "log", "level", "dir", "maxSize", "keepFiles", "destination",
      ].sort(),
    );
    expect(undocumented).toEqual([]);

    const dir = tmp("example");
    const file = writeConfig(dir, source);
    const loaded = loadConfig({ configPath: file, env: { ...ENV_WITH_SECRETS, OUTLINE_BASE_URL: "https://outline.example.com" }, runtime: MAC, cwd: dir });
    const minimal = loadConfig({ configPath: writeConfig(dir, MINIMAL_YAML), env: ENV_WITH_SECRETS, runtime: MAC, cwd: dir });
    expect(loaded.config.outline.baseUrl).toBe("https://outline.example.com");
    expect(minimal.config.outline.baseUrl).toBe("https://app.getoutline.com");
    const { targets: exampleTargets, ...exampleSync } = loaded.config.sync;
    const { targets: minimalTargets, ...minimalSync } = minimal.config.sync;
    expect(exampleSync).toEqual(minimalSync);
    expect(loaded.config.server).toEqual(minimal.config.server);
    const { baseUrl, ...exampleOutline } = loaded.config.outline;
    const { baseUrl: defaultBaseUrl, ...minimalOutline } = minimal.config.outline;
    expect(exampleOutline).toEqual(minimalOutline);
    expect(loaded.config.storage).toEqual(minimal.config.storage);
    expect(loaded.config.log).toEqual(minimal.config.log);
    expect(exampleTargets).toHaveLength(2);
    expect(minimalTargets).toHaveLength(1);
    expect(loaded.config.server.webhookSecret).toBe(FAKE_SECRET);
    expect(loaded.config.outline.apiKey).toBe(FAKE_KEY);
    expect(source).not.toMatch(SECRET_LOOK);
  });

  test("names the three variables and gives away no value", () => {
    const env = read(".env.example");
    for (const name of ["OUTLINE_API_KEY", "OUTLINE_WEBHOOK_SECRET", "OUTLINE_BASE_URL"]) expect(env).toContain(`\n${name}=\n`);
    expect(env).not.toMatch(/=\S+/u);
    expect(env).not.toMatch(SECRET_LOOK);
  });
});

describe("the user documentation", () => {
  const readme = read("README.md");
  const docker = read("DOCKER.md");

  test("the README answers the questions a new user has, in order", () => {
    const headings = readme.split("\n").filter((line) => line.startsWith("## "));
    expect(headings.slice(0, 4)).toEqual(["## What it does", "## Requirements", "## Quick start", "## Configuration"]);
    for (const heading of ["## Webhook & SYNC inner workings", "## What gets synced", "## Personal collections", "## Commands", "## Logging", "## Notes", "## Running in the background", "## Docker", "## Exit codes", "## Troubleshooting", "## Development"]) expect(headings, heading).toContain(heading);
  });

  test("DOCKER.md walks the pull, the compose run, the volumes, the rules, the upgrade, then the build", () => {
    expect(docker.split("\n").filter((line) => line.startsWith("## "))).toEqual(
      [
        "## When to use Docker",
        "## Pull the image",
        "## Run with Compose",
        "## Run without Compose",
        "## Volumes",
        "## The rules that matter in a container",
        "## Upgrade and backup",
        "## The health check",
        "## Troubleshooting",
        "## Building the image yourself",
      ],
    );
  });

  test("documents every setting and every command it ships", () => {
    for (const field of ["server.host", "server.port", "server.webhookSecret", "server.signatureMaxAgeMs", "outline.baseUrl", "outline.apiKey", "sync.rootDir", "sync.targets", "sync.reconcileIntervalSeconds", "sync.includeTitleHeading", "sync.debounceMs", "sync.deletion.propagate", "sync.conflict.mode", "storage.sqlitePath", "log.level", "log.dir", "log.maxSize", "log.keepFiles", "log.destination"]) expect(readme, field).toContain(`\`${field}\``);
    for (const command of ["start", "sync", "status", "doctor", "validate", "webhook register", "menubar install", "menubar uninstall", "config show"]) expect(readme, command).toContain(command);
    expect(readme).toContain("--url");
    expect(readme).toContain("${OUTLINE_API_KEY}");
  });

  test("warns about what is easy to get wrong", () => {
    expect(readme).toContain("0.0.0.0");
    expect(readme).toContain("ALLOWED_PRIVATE_IP_ADDRESSES");
    expect(readme).toContain("v1.12.0");
    expect(docker).toContain("amd64");
    expect(docker).toContain("/logs");
    expect(docker).toContain("--url");
    expect(docker).toContain("-wal");
  });

  test("does not point users at developer material or carry a secret", () => {
    for (const text of [readme, docker, read("config.example.yaml"), read(".env.example")]) {
      expect(text).not.toMatch(/\bB[1-5]\b|\.tmp|batch|sub-agent|orchestrator/u);
      expect(text).not.toMatch(SECRET_LOOK);
    }
  });
});
