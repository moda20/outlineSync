import fs from "node:fs";
import path from "node:path";
import YAML, { isMap, isNode, isScalar, isSeq } from "yaml";
import type { z } from "zod";
import { registerSecret } from "../logging/scrub";
import { dataDir, detectEnvironment, isDocker, logDir, resolvePath, type RuntimeEnvironment } from "../platform/paths";
import { resolveEnv, type EnvProblem, type EnvRefs, type EnvSource } from "./env";
import { ConfigSchema, DEFAULT_LOG_DIR, DEFAULT_SQLITE_PATH, MIN_SECRET_LENGTH, type Config } from "./schema";

const CONFIG_PATH_ENV = "OUTLINESYNC_CONFIG";
const DEFAULT_CONFIG_FILE = "config.yaml";
const CONFIG_EXIT_CODE = 2;
const SQLITE_FILE_NAME = "outline-sync.sqlite";

const EMPTY_CONFIG_MESSAGE = "the config file is empty; it must contain settings";
const YAML_OPTIONS = { prettyErrors: false, logLevel: "silent" } as const;

// yaml's own messages can quote the text next to the mistake, so they are never shown.
const YAML_PROBLEMS: Readonly<Record<string, string>> = {
  ALIAS_PROPS: "an alias must not carry extra properties",
  BAD_ALIAS: "an alias refers to an anchor that is not defined earlier in the file",
  BAD_COLLECTION_TYPE: "a tag is used on the wrong kind of value",
  BAD_DIRECTIVE: "a % directive at the top of the file is not valid",
  BAD_DQ_ESCAPE: "a double-quoted string contains an invalid escape sequence",
  BAD_INDENT: "the indentation is inconsistent",
  BAD_PROP_ORDER: "an anchor or tag must come before the value",
  BAD_SCALAR_START: "a plain value starts with a character it cannot start with (put it in quotes)",
  BLOCK_AS_IMPLICIT_KEY: "a nested mapping sits on the same line as its key (check the indentation)",
  BLOCK_IN_FLOW: "a block collection cannot sit inside a [...] or {...} collection",
  DUPLICATE_KEY: "the same key appears twice in one mapping",
  IMPOSSIBLE: "the file cannot be parsed",
  MISSING_CHAR: "a required character is missing, such as a closing quote, comma or colon",
  MULTILINE_IMPLICIT_KEY: "a key must stay on a single line",
  MULTIPLE_ANCHORS: "a value has more than one anchor",
  MULTIPLE_DOCS: "the file holds more than one YAML document",
  MULTIPLE_TAGS: "a value has more than one tag",
  NON_STRING_KEY: "a mapping key is not a plain string (put it in quotes)",
  RESOURCE_EXHAUSTION: "aliases multiply content to an excessive degree",
  TAB_AS_INDENT: "tabs are not allowed for indentation (use spaces)",
  TAG_RESOLVE_FAILED: "a tag is not recognised and is not supported here",
  UNEXPECTED_TOKEN: "something appears where it is not expected",
};
const YAML_DEFAULT_PROBLEM = "the file cannot be parsed";
const ALIAS_BOMB_PREFIX = "Excessive alias count";
const SELF_REFERENCE_MESSAGE = "invalid YAML: an alias makes a value contain itself, so it cannot be read (BAD_ALIAS)";
const YAML_VERSION_MESSAGE = "invalid YAML: the %YAML directive must declare version 1.2 (BAD_DIRECTIVE)";
const HIDDEN_NAME = "has an entry that does not belong here (its name is too long or unusual to show)";

type Key = string | number;
type ParsedYaml = ReturnType<typeof YAML.parseAllDocuments>[number];

export interface ConfigProblem {
  readonly keyPath: string;
  readonly message: string;
  readonly line: number | undefined;
  readonly column: number | undefined;
}

export interface LoadedConfig {
  readonly configPath: string;
  readonly config: Config;
  readonly envRefs: EnvRefs;
}

export interface LoadOptions {
  readonly configPath?: string | undefined;
  readonly env?: EnvSource | undefined;
  readonly cwd?: string | undefined;
  readonly runtime?: RuntimeEnvironment | undefined;
}

export class ConfigError extends Error {
  readonly configPath: string;
  readonly problems: readonly ConfigProblem[];
  readonly exitCode = CONFIG_EXIT_CODE;

  constructor(configPath: string, problems: readonly ConfigProblem[]) {
    super(problems.map((problem) => formatProblem(configPath, problem)).join("\n"));
    this.name = "ConfigError";
    this.configPath = configPath;
    this.problems = problems;
  }

  report(): string[] {
    return this.problems.map((problem) => formatProblem(this.configPath, problem));
  }
}

function formatProblem(configPath: string, problem: ConfigProblem): string {
  const at = problem.line === undefined ? configPath : `${configPath}:${problem.line}:${problem.column}`;
  const where = problem.keyPath === "" ? "" : `${problem.keyPath}: `;
  return `${at}: ${where}${problem.message}`;
}

export function resolveConfigPath(explicit: string | undefined, env: EnvSource = process.env, cwd: string = process.cwd()): string {
  const candidate = explicit?.trim() || env[CONFIG_PATH_ENV]?.trim() || DEFAULT_CONFIG_FILE;
  return path.resolve(cwd, candidate);
}

export function loadConfig(options: LoadOptions = {}): LoadedConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const runtime = options.runtime ?? detectEnvironment();
  const configPath = resolveConfigPath(options.configPath, env, cwd);
  const source = readSource(configPath);
  const index = new LineIndex(source);
  const { doc, raw } = parseYaml(source, configPath, index);
  if (raw === null) throw new ConfigError(configPath, [unplaced(EMPTY_CONFIG_MESSAGE)]);

  const resolution = resolveEnv(raw, env);
  const envProblems = resolution.problems.map((problem) => describeEnvProblem(problem, doc, index));
  const config = materialize(parseConfig(resolution.value, envProblems, doc, index, configPath), raw, runtime, cwd);
  registerSecret(config.outline.apiKey);
  registerSecret(config.server.webhookSecret);
  registerSecret(urlPassword(config.outline.baseUrl));
  registerSecret(new URL(config.outline.baseUrl).password);
  return { configPath, config, envRefs: resolution.refs };
}

function urlPassword(baseUrl: string): string {
  const authority = baseUrl.slice(baseUrl.indexOf("://") + 3);
  const at = authority.indexOf("@");
  const colon = authority.indexOf(":");
  return at === -1 || colon === -1 || colon > at ? "" : authority.slice(colon + 1, at);
}

function parseConfig(value: unknown, envProblems: readonly ConfigProblem[], doc: ParsedYaml, index: LineIndex, configPath: string): Config {
  const parsed = ConfigSchema.safeParse(value);
  if (parsed.success) {
    if (envProblems.length === 0) return parsed.data;
    throw new ConfigError(configPath, [...envProblems].sort(byPosition));
  }
  const unresolved = new Set(envProblems.map((problem) => problem.keyPath));
  const problems = [...envProblems];
  for (const issue of parsed.error.issues) {
    if (!unresolved.has(issue.path.map(String).join("."))) problems.push(describeIssue(issue, doc, index));
  }
  throw new ConfigError(configPath, problems.sort(byPosition));
}

function readSource(configPath: string): string {
  let source: string;
  try {
    source = fs.readFileSync(configPath, "utf8");
  } catch (error) {
    throw new ConfigError(configPath, [unplaced(describeReadFailure(error))]);
  }
  if (source.includes("\0")) throw new ConfigError(configPath, [unplaced("config file contains null bytes (is it a binary file?)")]);
  return source;
}

function describeReadFailure(error: unknown): string {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  switch (code) {
    case "ENOENT":
      return "config file not found; copy config.example.yaml here or point --config at it";
    case "EISDIR":
      return "config path is a directory, not a file";
    case "EACCES":
    case "EPERM":
      return "config file cannot be read (permission denied)";
    default:
      return "config file cannot be read";
  }
}

function parseYaml(source: string, configPath: string, index: LineIndex): { doc: ParsedYaml; raw: unknown } {
  const documents = YAML.parseAllDocuments(source, YAML_OPTIONS);
  const complaints = documents.flatMap((document) =>
    [...document.errors, ...document.warnings].map((issue) => at(index, "", yamlProblem(issue.code), issue.pos[0])),
  );
  const [first, ...extra] = documents;
  for (const document of extra) complaints.push(at(index, "", yamlProblem("MULTIPLE_DOCS"), document.range?.[0]));
  if (first !== undefined && first.directives.yaml.version === "1.1") complaints.push(at(index, "", YAML_VERSION_MESSAGE, 0));
  if (complaints.length > 0) throw new ConfigError(configPath, complaints);
  if (first === undefined) throw new ConfigError(configPath, [unplaced(EMPTY_CONFIG_MESSAGE)]);
  let raw: unknown;
  try {
    raw = first.toJS();
  } catch (error) {
    const bomb = error instanceof Error && error.message.startsWith(ALIAS_BOMB_PREFIX);
    throw new ConfigError(configPath, [unplaced(yamlProblem(bomb ? "RESOURCE_EXHAUSTION" : "BAD_ALIAS"))]);
  }
  if (isCyclic(raw)) throw new ConfigError(configPath, [unplaced(SELF_REFERENCE_MESSAGE)]);
  return { doc: first, raw };
}

function isCyclic(value: unknown, ancestors: Set<object> = new Set()): boolean {
  if (value === null || typeof value !== "object") return false;
  if (ancestors.has(value)) return true;
  ancestors.add(value);
  const found = Object.values(value).some((item) => isCyclic(item, ancestors));
  ancestors.delete(value);
  return found;
}

function yamlProblem(code: string): string {
  return `invalid YAML: ${YAML_PROBLEMS[code] ?? YAML_DEFAULT_PROBLEM} (${code})`;
}

function describeEnvProblem(problem: EnvProblem, doc: ParsedYaml, index: LineIndex): ConfigProblem {
  const message = looksLikeVariableName(problem.variable)
    ? `is \${${problem.variable}}, but that environment variable is not set or is empty`
    : "refers to an environment variable that is not set or is empty (its name is too long or unusual to show)";
  return at(index, problem.path, message, locate(doc, keysOf(problem.path)));
}

function looksLikeVariableName(name: string): boolean {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name)) return false;
  return name.length < MIN_SECRET_LENGTH || /^[A-Z_][A-Z0-9_]*$/u.test(name);
}

function describeIssue(issue: z.core.$ZodIssue, doc: ParsedYaml, index: LineIndex): ConfigProblem {
  const keys: Key[] = issue.path.filter((key): key is Key => typeof key !== "symbol");
  const stray = issue.code === "unrecognized_keys" ? issue.keys[0] : undefined;
  const lookup = stray === undefined ? keys : [...keys, stray];
  const offset = locate(doc, lookup) ?? locate(doc, lookup.slice(0, -1));
  const hideable = issue.code === "unrecognized_keys" && !issue.keys.every(looksLikeSettingName);
  return at(index, keys.join("."), hideable ? HIDDEN_NAME : issue.message, offset);
}

function looksLikeSettingName(key: string): boolean {
  return key.length < MIN_SECRET_LENGTH && /^[A-Za-z_][A-Za-z0-9_-]*$/u.test(key);
}

function locate(doc: ParsedYaml, keys: readonly Key[]): number | undefined {
  let node: unknown = doc.contents;
  for (let depth = 0; depth < keys.length; depth++) {
    const key = keys[depth];
    if (key === undefined) return undefined;
    if (isMap(node)) {
      const pair = node.items.find((candidate) => (isScalar(candidate.key) ? candidate.key.value : candidate.key) === key);
      if (pair === undefined) return undefined;
      if (depth === keys.length - 1) return offsetOf(pair.key) ?? offsetOf(pair.value);
      node = pair.value;
    } else if (isSeq(node)) {
      if (typeof key !== "number") return undefined;
      const item = node.items[key];
      if (item === undefined || item === null) return undefined;
      if (depth === keys.length - 1) return offsetOf(item);
      node = item;
    } else return undefined;
  }
  return undefined;
}

function offsetOf(node: unknown): number | undefined {
  return isNode(node) ? node.range?.[0] : undefined;
}

function keysOf(dotted: string): Key[] {
  return dotted === "" ? [] : dotted.split(".").map((key) => (/^\d+$/u.test(key) ? Number(key) : key));
}

function at(index: LineIndex, keyPath: string, message: string, offset?: number | undefined): ConfigProblem {
  return { keyPath, message, ...index.position(offset) };
}

function unplaced(message: string): ConfigProblem {
  return { keyPath: "", message, line: undefined, column: undefined };
}

function byPosition(a: ConfigProblem, b: ConfigProblem): number {
  if (a.line !== b.line) return (a.line ?? Number.MAX_SAFE_INTEGER) - (b.line ?? Number.MAX_SAFE_INTEGER);
  return (a.column ?? 0) - (b.column ?? 0);
}

function materialize(config: Config, raw: unknown, runtime: RuntimeEnvironment, cwd: string): Config {
  return {
    ...config,
    sync: { ...config.sync, rootDir: resolvePath(config.sync.rootDir, runtime, cwd) },
    storage: {
      ...config.storage,
      sqlitePath:
        config.storage.sqlitePath === DEFAULT_SQLITE_PATH
          ? path.join(dataDir(runtime), SQLITE_FILE_NAME)
          : resolvePath(config.storage.sqlitePath, runtime, cwd),
    },
    log: {
      ...config.log,
      dir: config.log.dir === DEFAULT_LOG_DIR ? logDir(runtime) : resolvePath(config.log.dir, runtime, cwd),
      destination: isDocker(runtime) && !statesDestination(raw) ? "stdout" : config.log.destination,
    },
  };
}

function statesDestination(raw: unknown): boolean {
  if (raw === null || typeof raw !== "object") return false;
  const log = (raw as { log?: unknown }).log;
  if (log === null || typeof log !== "object") return false;
  const destination = (log as { destination?: unknown }).destination;
  return destination !== undefined && destination !== null;
}

class LineIndex {
  private readonly starts: number[];

  constructor(source: string) {
    this.starts = [0];
    for (let found = source.indexOf("\n"); found !== -1; found = source.indexOf("\n", found + 1)) {
      this.starts.push(found + 1);
    }
  }

  position(offset: number | undefined): Pick<ConfigProblem, "line" | "column"> {
    if (offset === undefined) return { line: undefined, column: undefined };
    const line = this.starts.findLastIndex((start) => start <= offset);
    const start = this.starts[line];
    return { line: line + 1, column: start === undefined ? 1 : offset - start + 1 };
  }
}
