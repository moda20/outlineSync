import { Command, CommanderError, type OptionValues } from "commander";
import YAML from "yaml";
import { EXIT_FAILURE, EXIT_OK, runStart, runSync, RunError, type CommandOutput } from "../app/run";
import { ConfigError, loadConfig, type LoadOptions, type LoadedConfig } from "../config/loader";
import { maskConfig, publicUrl } from "../config/mask";
import type { Config } from "../config/schema";
import { logFilePath } from "../logging/logger";
import { scrubText } from "../logging/scrub";
import { OutlineClient } from "../outline/client";
import { OutlineError } from "../outline/errors";
import { describeTarget, resolveTargets, TargetResolutionError, whereTargetWrites, type Resolution } from "../sync/resolve";
import { APP_VERSION } from "../version";
import { runDoctor, type DoctorOptions } from "../app/doctor";
import { runReload, type ReloadOptions } from "../app/reload";
import { runStatus, type StatusOptions } from "../app/show-status";
import { defaultSystemdEnvironment, installSystemd, uninstallSystemd, type SystemdCommandOptions, type SystemdServices } from "../app/systemd";
import { runWebhookRegister, type WebhookOptions } from "../app/webhook";
import { defaultMenubarEnvironment, installMenubar, spawnRunner, uninstallMenubar, type MenubarCommandOptions, type MenubarServices } from "../app/menubar";

export { APP_VERSION, EXIT_FAILURE, EXIT_OK };
export type CliIO = CommandOutput;

const CONFIG_OPTION_FLAGS = "--config <path>";
const CONFIG_OPTION_TEXT = "Path to the config file (defaults to $OUTLINESYNC_CONFIG, then ./config.yaml)";

// A command reports its exit code by throwing this; the process itself is never ended here.
class CommandExit extends Error {
  readonly exitCode: number;

  constructor(exitCode: number) {
    super(`exit code ${exitCode}`);
    this.name = "CommandExit";
    this.exitCode = exitCode;
  }
}

export type CommandRunner = (config: Config, output: CliIO) => Promise<number>;

// A command that reads the whole loaded config, not only its settings.
export type LoadedRunner<O> = (loaded: LoadedConfig, output: CliIO, options: O) => Promise<number> | number;

export interface CliServices {
  loadConfig(options: LoadOptions): LoadedConfig;
  readonly platform?: NodeJS.Platform | undefined;
  readonly sync?: CommandRunner | undefined;
  readonly start?: CommandRunner | undefined;
  readonly checkTargets?: CommandRunner | undefined;
  readonly reload?: LoadedRunner<ReloadOptions> | undefined;
  readonly status?: LoadedRunner<StatusOptions> | undefined;
  readonly doctor?: LoadedRunner<DoctorOptions> | undefined;
  readonly registerWebhook?: LoadedRunner<WebhookOptions> | undefined;
  // Adds an action; the platform decides whether the command applies at all.
  readonly menubar?: ((action: "install" | "uninstall") => LoadedRunner<MenubarCommandOptions>) | undefined;
  readonly systemd?: ((action: "install" | "uninstall") => LoadedRunner<SystemdCommandOptions>) | undefined;
}

const defaultServices: CliServices = { loadConfig };

export async function runCli(argv: readonly string[], io: CliIO, services: CliServices = defaultServices): Promise<number> {
  const program = buildProgram(io, services);
  try {
    await program.parseAsync([...argv]);
    return EXIT_OK;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode;
    if (error instanceof ConfigError) {
      for (const line of error.report()) io.err(`${line}\n`);
      return error.exitCode;
    }
    if (error instanceof CommandExit) return error.exitCode;
    if (error instanceof RunError) {
      io.err(`outline-sync: ${scrubText(error.message)}\n`);
      return EXIT_FAILURE;
    }
    io.err(`outline-sync: unexpected error\n${describeUnexpected(error)}\n`);
    return EXIT_FAILURE;
  }
}

export function buildProgram(io: CliIO, services: CliServices): Command {
  const program = new Command();
  program.name("outline-sync").description("Sync Outline documents to local markdown files").version(APP_VERSION);
  program.option(CONFIG_OPTION_FLAGS, CONFIG_OPTION_TEXT);

  const loadedBy = (command: Command) => services.loadConfig({ configPath: configOption(command) });
  const finish = (code: number) => {
    if (code !== EXIT_OK) throw new CommandExit(code);
  };
  const menubarServices = (): MenubarServices => ({ environment: { ...defaultMenubarEnvironment(), platform: services.platform ?? process.platform }, run: spawnRunner });
  const systemdServices = (): SystemdServices => ({ environment: { ...defaultSystemdEnvironment(), platform: services.platform ?? process.platform }, run: spawnRunner });

  program
    .command("start")
    .description("Receive webhooks and keep the files in sync until stopped")
    .action(async function (this: Command) {
      const loaded = loadedBy(this);
      finish(await (services.start ?? runStart)(loaded.config, io, { configPath: loaded.configPath, envRefs: loaded.envRefs }));
    });

  program
    .command("sync")
    .description("Sync every target once, print a summary and exit")
    .action(async function (this: Command) {
      finish(await (services.sync ?? runSync)(loadedBy(this).config, io));
    });

  program
    .command("reload")
    .description("Tell the running daemon to re-read the config file")
    .action(async function (this: Command) {
      finish(await (services.reload ?? runReload)(loadedBy(this), io, {}));
    });

  program
    .command("status")
    .description("Show whether the app runs and how the last sync went")
    .action(async function (this: Command) {
      finish(await (services.status ?? runStatus)(loadedBy(this), io, {}));
    });

  program
    .command("doctor")
    .description("Check the setup and print PASS, WARN or FAIL")
    .option("--online", "Also ask Outline, check the webhook and compare the clocks")
    .action(async function (this: Command, options: OptionValues) {
      finish(await (services.doctor ?? runDoctor)(loadedBy(this), io, { online: options.online === true }));
    });

  program
    .command("validate")
    .description("Load the config file and report every problem")
    .option("--online", "Also look every target up in Outline")
    .action(async function (this: Command, options: OptionValues) {
      const loaded = services.loadConfig({ configPath: configOption(this) });
      io.out(`Config OK: ${loaded.configPath}\n${summarize(loaded.config)}\n`);
      if (options.online === true) finish(await (services.checkTargets ?? checkTargets)(loaded.config, io));
    });

  program
    .command("webhook")
    .description("Manage the webhook Outline sends to this app")
    .command("register")
    .description("Create the webhook in Outline, or repair it")
    .option("--url <address>", "The address for Outline to POST to, instead of the one made from server.host and server.port (needed when server.host is 0.0.0.0, such as in a container)")
    .action(async function (this: Command, options: OptionValues) {
      const run = services.registerWebhook ?? runWebhookRegister;
      const url = typeof options.url === "string" ? options.url : undefined;
      finish(await run(loadedBy(this), io, url === undefined ? {} : { url }));
    });

  const menubar = program.command("menubar").description("Install or remove the macOS menu bar helper");
  menubar
    .command("install")
    .description("Compile the helper and make it start at login (macOS)")
    .option("--dest <dir>", "Install into this folder only, without launchd")
    .option("--no-daemon", "Install only the menu bar helper, not the background daemon")
    .action(async function (this: Command, options: OptionValues) {
      const dest = typeof options.dest === "string" && options.dest.trim() !== "" ? options.dest : undefined;
      const run = services.menubar?.("install") ?? ((loaded, output, opts) => installMenubar(loaded, output, opts, menubarServices()));
      finish(await run(loadedBy(this), io, { dest, noDaemon: options.daemon === false }));
    });
  menubar
    .command("uninstall")
    .description("Remove the helper and its login item (macOS only)")
    .option("--dest <dir>", "Remove from this folder only, without launchd")
    .action(async function (this: Command, options: OptionValues) {
      const dest = typeof options.dest === "string" && options.dest.trim() !== "" ? options.dest : undefined;
      const run = services.menubar?.("uninstall") ?? ((loaded, output, opts) => uninstallMenubar(loaded, output, opts, menubarServices()));
      finish(await run(loadedBy(this), io, { dest }));
    });

  const systemd = program.command("systemd").description("Install or remove the systemd user service (Linux)");
  systemd
    .command("install")
    .description("Set up the daemon as a systemd user service and start it")
    .action(async function (this: Command) {
      const run = services.systemd?.("install") ?? ((loaded, output, opts) => installSystemd(loaded, output, opts, systemdServices()));
      finish(await run(loadedBy(this), io, {}));
    });
  systemd
    .command("uninstall")
    .description("Stop the service and remove its unit file")
    .action(async function (this: Command) {
      const run = services.systemd?.("uninstall") ?? ((loaded, output, opts) => uninstallSystemd(loaded, output, opts, systemdServices()));
      finish(await run(loadedBy(this), io, {}));
    });

  program.command("version").description("Print the version").action(() => io.out(`${APP_VERSION}\n`));

  const show = program
    .command("config")
    .description("Inspect the config file")
    .command("show")
    .description("Print the config with secrets masked")
    .option("--json", "Print JSON instead of YAML");
  show.action(function (this: Command, options: OptionValues) {
    const loaded = services.loadConfig({ configPath: configOption(this) });
    const masked = maskConfig(loaded.config, loaded.envRefs);
    if (options.json === true) io.out(`${JSON.stringify(masked, null, 2)}\n`);
    else io.out(`# loaded from ${loaded.configPath}\n${YAML.stringify(masked)}`);
  });

  // exitOverride is stored per command, so it must be set on every node of the tree.
  for (const command of flatten(program)) {
    command.exitOverride();
    command.configureOutput({ writeOut: (text) => io.out(text), writeErr: (text) => io.err(text) });
  }
  return program;
}

async function checkTargets(config: Config, io: CliIO): Promise<number> {
  const outcome = await lookUpTargets(new OutlineClient(config.outline), config.sync.targets);
  io.out(`Targets in ${scrubText(publicUrl(config.outline.baseUrl))}:\n`);
  if ("problems" in outcome) {
    for (const problem of outcome.problems) io.err(`outline-sync: ${scrubText(problem)}\n`);
    return EXIT_FAILURE;
  }
  for (const target of outcome.targets) {
    if (target.kind === "document" && target.documentId === undefined) continue;
    io.out(`  found    ${scrubText(`${describeTarget(target)} writes to ${whereTargetWrites(target)}`)}\n`);
  }
  for (const warning of outcome.warnings) io.out(`  missing  ${scrubText(warning)}\n`);
  return EXIT_OK;
}

async function lookUpTargets(client: OutlineClient, targets: Config["sync"]["targets"]): Promise<Resolution | { readonly problems: readonly string[] }> {
  try {
    return await resolveTargets(client, targets);
  } catch (error) {
    const problems = error instanceof TargetResolutionError ? error.problems : error instanceof OutlineError ? [error.message] : undefined;
    if (problems === undefined) throw error;
    return { problems };
  }
}

function* flatten(command: Command): Generator<Command> {
  yield command;
  for (const child of command.commands) yield* flatten(child);
}

function configOption(command: Command): string | undefined {
  const value: unknown = command.optsWithGlobals().config;
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function summarize(config: Config): string {
  const logs = config.log.destination === "stdout" ? "stdout" : logFilePath(config.log.dir);
  return [
    `server    ${config.server.host}:${config.server.port}`,
    `outline   ${publicUrl(config.outline.baseUrl)}`,
    `sync      ${config.sync.rootDir} (${count(config.sync.targets.length, "target")})`,
    `database  ${config.storage.sqlitePath}`,
    `logs      ${logs} (${config.log.level}, ${config.log.maxSize}, keep ${config.log.keepFiles})`,
  ]
    .map((line) => `  ${scrubText(line)}`)
    .join("\n");
}

function count(total: number, noun: string): string {
  return `${total} ${noun}${total === 1 ? "" : "s"}`;
}

function describeUnexpected(error: unknown): string {
  if (!(error instanceof Error)) return scrubText(`Unexpected failure: ${String(error)}`);
  return scrubText(error.stack ?? `${error.name}: ${error.message}`);
}
