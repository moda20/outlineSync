import path from "node:path";
import { z } from "zod";
import { isValidSize, SIZE_HINT } from "./size";

z.config(z.locales.en());

const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
const DEFAULT_BASE_URL = "https://app.getoutline.com";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 48127;
const DEFAULT_ROOT_DIR = "./docs";

export const MIN_SECRET_LENGTH = 20;
const MIN_SIGNATURE_MAX_AGE_MS = 1000;
const DEFAULT_SIGNATURE_MAX_AGE_MS = 300_000;

// The two "auto" values are replaced by platform folders when the config is loaded.
export const DEFAULT_LOG_DIR = "auto";
export const DEFAULT_SQLITE_PATH = "auto";

const PORT_MESSAGE = "port must be a number from 1 to 65535, written as digits like 48127";
const PATH_ESCAPE_MESSAGE = "path must stay inside rootDir (\"..\" is not allowed)";
const ROOT_MESSAGE = "the config file must contain a mapping of settings (key: value)";
const TRAILING_SLASHES = /\/+$/;
// The URL parser accepts a scheme in any case; the API client only takes it in lower case.
const SCHEME = /^[a-z]+/iu;
const NO_WHITESPACE_MESSAGE = "must not contain spaces or line breaks (check the environment variable for a trailing newline)";
const COLLECTION_MESSAGE = "collection is required (name, urlId or id)";
const KEEP_FILES_MESSAGE = "keepFiles must be a whole number from 1 to 100";
const TARGETS_MESSAGE = "targets must be a list with at least one document or collection to sync";
const BASE_URL_QUERY_MESSAGE = 'baseUrl must not contain "?" or "#": it is the address of the instance only, and the app adds the API path itself';
const RECONCILE_MESSAGE = "reconcileIntervalSeconds must be a whole number of seconds from 0 to 86400 (0 turns reconciliation off)";
const DEBOUNCE_MESSAGE = "debounceMs must be a whole number of milliseconds from 0 to 60000";
const SIGNATURE_MAX_AGE_MESSAGE = "signatureMaxAgeMs must be a whole number of milliseconds of at least 1000";
const TITLE_HEADING_MESSAGE = "includeTitleHeading must be true or false";

export function describePathProblem(value: string): string | undefined {
  if (value.trim() === "") return "path must not be empty";
  if (value !== value.trim()) return "path must not start or end with a space";
  if (value.includes("\0")) return "path must not contain null bytes";
  if (value.includes("\\")) return "path must use \"/\" as its separator";
  if (value.startsWith("/") || /^[A-Za-z]:\//.test(value)) return "path must be relative to rootDir";
  if (value.startsWith("~")) return "path must be relative to rootDir, not start with \"~\"";
  return undefined;
}

export function escapesRoot(rootDir: string, relative: string): boolean {
  const root = path.resolve(rootDir);
  const back = path.relative(root, path.resolve(root, relative));
  return back === ".." || back.startsWith("../") || path.isAbsolute(back);
}

function section<S extends z.ZodType>(schema: S) {
  return z.preprocess((value: unknown) => value ?? {}, schema);
}

const withoutNullBytes = (label: string) =>
  z.refine<string>((value) => !value.includes("\0"), { error: `${label} must not contain null bytes` });

function requiredSecret(label: string, trim: boolean) {
  const text = z.string({ error: `${label} is required (at least ${MIN_SECRET_LENGTH} characters)` });
  const whitespace = `${label} ${NO_WHITESPACE_MESSAGE}`;
  return (trim ? text.trim() : text)
    .min(MIN_SECRET_LENGTH, { error: `${label} must be at least ${MIN_SECRET_LENGTH} characters` })
    .refine((value) => !/\s/u.test(value), { error: whitespace });
}

const Port = z
  .union([z.number(), z.string().trim().regex(/^\d+$/, { error: PORT_MESSAGE })], { error: PORT_MESSAGE })
  .transform(Number)
  .refine((port) => Number.isInteger(port) && port >= 1 && port <= 65535, { error: "port must be between 1 and 65535" });

const BaseUrl = z
  .url({ protocol: /^https?$/, error: "baseUrl must be an http(s) URL" })
  .refine((url) => !/[?#]/u.test(url), { error: BASE_URL_QUERY_MESSAGE })
  .transform((url) => url.replace(SCHEME, (scheme) => scheme.toLowerCase()).replace(TRAILING_SLASHES, ""));

function wholeNumber(min: number, max: number | undefined, message: string) {
  return z
    .number({ error: message })
    .refine((value) => Number.isInteger(value) && value >= min && (max === undefined || value <= max), { error: message });
}

const RelativePath = z
  .string()
  .superRefine((value, ctx) => {
    const problem = describePathProblem(value);
    if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
  })
  .transform((value) => path.posix.normalize(value).replace(TRAILING_SLASHES, "") || ".");

// An absent path and an empty "path:" both mean "no path".
const OptionalPath = z.preprocess((value: unknown) => value ?? undefined, RelativePath.optional());

const Collection = z.string({ error: COLLECTION_MESSAGE }).trim().min(1, { error: COLLECTION_MESSAGE });

const DOCUMENT_MESSAGE = "document is required when kind is \"document\" (title, urlId or id)";

const DocumentTarget = z.strictObject({
  kind: z.literal("document"),
  collection: Collection,
  document: z.string({ error: DOCUMENT_MESSAGE }).trim().min(1, { error: DOCUMENT_MESSAGE }),
  path: OptionalPath,
});

const CollectionTarget = z.strictObject(
  { kind: z.literal("collection"), collection: Collection, path: OptionalPath },
  {
    error: (issue) =>
      issue.code === "unrecognized_keys" && issue.keys.includes("document")
        ? "a target with kind \"collection\" must not set document"
        : undefined,
  },
);

const Target = z.discriminatedUnion("kind", [DocumentTarget, CollectionTarget]);

// What tells one target from another in the store, where its resolved ids are kept.
export function targetKey(target: z.output<typeof Target>): string {
  const document = target.kind === "document" ? target.document : "";
  return `${target.kind}\u0000${target.collection}\u0000${document}`;
}

const Sync = z
  .strictObject({
    rootDir: z
      .string()
      .trim()
      .min(1, { error: "rootDir must not be empty" })
      .check(withoutNullBytes("rootDir"))
      .default(DEFAULT_ROOT_DIR),
    targets: z.array(Target, { error: TARGETS_MESSAGE }).min(1, { error: "at least one target is required" }),
    reconcileIntervalSeconds: wholeNumber(0, 86400, RECONCILE_MESSAGE).default(300),
    includeTitleHeading: z.boolean({ error: TITLE_HEADING_MESSAGE }).default(true),
    debounceMs: wholeNumber(0, 60000, DEBOUNCE_MESSAGE).default(1500),
    deletion: section(
      z.strictObject({ propagate: z.boolean({ error: "propagate must be true or false" }).default(false) }),
    ),
    conflict: section(
      z.strictObject({
        mode: z.enum(["overwrite", "skip"], { error: "mode must be \"overwrite\" or \"skip\"" }).default("overwrite"),
      }),
    ),
  })
  .superRefine((sync, ctx) => {
    const firstSeen = new Map<string, number>();
    sync.targets.forEach((target, index) => {
      if (target.path !== undefined && escapesRoot(sync.rootDir, target.path)) {
        ctx.addIssue({ code: "custom", path: ["targets", index, "path"], message: PATH_ESCAPE_MESSAGE });
      }
      const key = targetKey(target);
      const first = firstSeen.get(key);
      if (first === undefined) firstSeen.set(key, index);
      else {
        ctx.addIssue({
          code: "custom",
          path: ["targets", index],
          message: `this repeats target ${first}: the same ${target.kind === "document" ? "document in the same collection" : "collection"}`,
        });
      }
    });
  });

const Server = z.strictObject({
  host: z
    .string()
    .trim()
    .min(1, { error: "host must not be empty" })
    .refine((host) => !/[\s/]/u.test(host), { error: "host must be an IP address or host name, like 127.0.0.1" })
    .default(DEFAULT_HOST),
  port: Port.default(DEFAULT_PORT),
  signatureMaxAgeMs: wholeNumber(MIN_SIGNATURE_MAX_AGE_MS, undefined, SIGNATURE_MAX_AGE_MESSAGE).default(DEFAULT_SIGNATURE_MAX_AGE_MS),
  webhookSecret: requiredSecret("webhookSecret", false),
});

const Outline = z.strictObject({
  baseUrl: BaseUrl.default(DEFAULT_BASE_URL),
  apiKey: requiredSecret("apiKey", true),
});

const Storage = z.strictObject({
  sqlitePath: z
    .string()
    .trim()
    .min(1, { error: "sqlitePath must not be empty (use \"auto\" for the platform default)" })
    .check(withoutNullBytes("sqlitePath"))
    .default(DEFAULT_SQLITE_PATH),
});

const Log = z.strictObject({
  level: z.enum(LOG_LEVELS, { error: `level must be one of ${LOG_LEVELS.join(", ")}` }).default("info"),
  dir: z
    .string()
    .trim()
    .min(1, { error: "dir must not be empty (use \"auto\" for the platform default)" })
    .check(withoutNullBytes("dir"))
    .default(DEFAULT_LOG_DIR),
  maxSize: z.string().trim().refine(isValidSize, { error: `maxSize must be ${SIZE_HINT}` }).default("10m"),
  keepFiles: z
    .number({ error: KEEP_FILES_MESSAGE })
    .refine((count) => Number.isInteger(count) && count >= 1 && count <= 100, { error: KEEP_FILES_MESSAGE })
    .default(5),
  destination: z.enum(["file", "stdout"], { error: "destination must be \"file\" or \"stdout\"" }).default("file"),
});

export const ConfigSchema = z.strictObject(
  { server: section(Server), outline: section(Outline), sync: section(Sync), storage: section(Storage), log: section(Log) },
  { error: (issue) => (issue.code === "invalid_type" ? ROOT_MESSAGE : undefined) },
);

export type Config = z.output<typeof ConfigSchema>;
export type LogConfig = Config["log"];
