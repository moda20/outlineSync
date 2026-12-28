const PLACEHOLDER = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

export type EnvSource = Readonly<Record<string, string | undefined>>;
export type EnvRefs = ReadonlyMap<string, string>;
export type Trail = readonly (string | number)[];

export interface EnvProblem {
  readonly path: string;
  readonly variable: string;
}

interface EnvResolution {
  readonly value: unknown;
  readonly refs: EnvRefs;
  readonly problems: readonly EnvProblem[];
}

interface Context {
  readonly env: EnvSource;
  readonly refs: Map<string, string>;
  readonly problems: EnvProblem[];
}

export function dottedPath(trail: Trail): string {
  return trail.join(".");
}

export function resolveEnv(value: unknown, env: EnvSource = process.env): EnvResolution {
  const context: Context = { env, refs: new Map<string, string>(), problems: [] };
  return { value: visit(value, [], context), refs: context.refs, problems: context.problems };
}

function visit(value: unknown, trail: Trail, context: Context): unknown {
  if (typeof value === "string") return resolveString(value, trail, context);
  if (Array.isArray(value)) return value.map((item, index) => visit(item, [...trail, index], context));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item, [...trail, key], context)]));
  }
  return value;
}

function resolveString(value: string, trail: Trail, context: Context): string {
  if (!PLACEHOLDER.test(value)) return value;
  const variable = value.slice(2, -1);
  const fromEnv = context.env[variable];
  if (fromEnv === undefined || fromEnv.trim() === "") {
    context.problems.push({ path: dottedPath(trail), variable });
    return value;
  }
  context.refs.set(dottedPath(trail), variable);
  return fromEnv;
}
