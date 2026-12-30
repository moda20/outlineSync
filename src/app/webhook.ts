import type { LoadedConfig } from "../config/loader";
import { scrubText } from "../logging/scrub";
import { OutlineClient, type ClientOptions } from "../outline/client";
import { OutlineError, OutlineRequestError } from "../outline/errors";
import { WEBHOOK_EVENTS } from "../outline/events";
import type { WebhookSubscription } from "../outline/types";
import { RunError, type CommandOutput } from "./run";

export const WEBHOOK_NAME = "outlineSync";
// Outline refuses to create more webhooks than this for one team.
export const MAX_WEBHOOKS_PER_TEAM = 10;
const PAGE_SIZE = 100;
const MAX_PAGES = 100;
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|::1|localhost\.?)$/iu;
const WILDCARD = /^(0\.0\.0\.0|::|\[::\]|)$/u;

export interface ListedWebhook {
  readonly id: string;
  readonly name: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly enabled: boolean;
  readonly secret?: string | undefined;
}

export interface WantedWebhook {
  readonly url: string;
  readonly events: readonly string[];
  readonly secret: string;
}

export type WebhookAssessment =
  | { readonly kind: "missing"; readonly existing: number }
  | { readonly kind: "match"; readonly subscription: ListedWebhook; readonly secretCompared: boolean }
  | { readonly kind: "drift"; readonly subscription: ListedWebhook; readonly changes: string[]; readonly secretCompared: boolean };

export interface WebhookOptions {
  readonly clientOptions?: ClientOptions | undefined;
  // The address Outline must POST to, as typed. It stands in for the one made from server.host and
  // server.port, which is no address at all where the app listens on every interface.
  readonly url?: string | undefined;
}

export const BAD_WEBHOOK_URL_MESSAGE =
  'outline-sync: --url must be one full http or https address, such as http://192.168.1.10:48127/webhook, with a port from 1 to 65535 or none. Not allowed: a user name or password, a query string, "#", whitespace, a control character, or a trailing "/"\n';
export const WILDCARD_URL_MESSAGE =
  "outline-sync: --url names every interface, so it is no address Outline can POST to. Give the one reachable address of the machine Outline will call, such as its LAN IP. Inside a container that is the host machine's address, not the container's own 0.0.0.0.\n";

// The address Outline must POST to. An IPv6 literal is bracketed, as a URL needs.
export function webhookUrlFor(server: { readonly host: string; readonly port: number }): string {
  const host = server.host.includes(":") && !server.host.startsWith("[") ? `[${server.host}]` : server.host;
  return `http://${host}:${server.port}/webhook`;
}

export const isWildcardHost = (host: string): boolean => WILDCARD.test(host.trim());
export const isLoopbackHost = (host: string): boolean => LOOPBACK.test(host.trim());

// The address is taken as typed, so that Outline is given exactly what was written. What it could
// not POST to, or what would carry a secret or a choice the app makes itself, is refused.
export function parseWebhookUrl(value: string): string | undefined {
  const url = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  // Without a host right after "//" the URL object takes a path segment for the host, or the host
  // for a path.
  if (!/^https?:\/\/[^/?#]/iu.test(url)) return undefined;
  // A lone "?" or "#" opens an empty query or fragment, which the URL object does not report.
  if (/[?#]/u.test(url) || parsed.hostname === "" || parsed.username !== "" || parsed.password !== "") return undefined;
  // Whitespace, a backslash or a control character is dropped or read as a path separator by other
  // URL parsers, and the address is printed as typed. The URL object reports a port of 0, and one
  // written as nothing ("host:"), as a port that is merely absent. A trailing "/" is a path this app
  // does not answer.
  if (/[\s\\\p{C}]/u.test(url) || parsed.port === "0" || hasEmptyPort(url) || url.endsWith("/")) return undefined;
  return url;
}

function hasEmptyPort(url: string): boolean {
  const authority = /^https?:\/\/[^/?#]*/iu.exec(url)?.[0] ?? "";
  return authority.slice(authority.lastIndexOf("@") + 1).endsWith(":");
}

const hostOfUrl = (url: string): string => new URL(url).hostname.replace(/^\[|\]$/gu, "");

const normalise = (url: string): string => {
  try {
    return new URL(url).href.replace(/\/$/u, "");
  } catch {
    return url;
  }
};

export async function listWebhooks(client: Pick<OutlineClient, "webhookSubscriptionsList">): Promise<WebhookSubscription[]> {
  const all: WebhookSubscription[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = await client.webhookSubscriptionsList({ limit: PAGE_SIZE, offset: page * PAGE_SIZE });
    all.push(...result.data);
    if (result.data.length < PAGE_SIZE) return all;
  }
  return all;
}

// Outline has no "make sure this webhook exists" call, so the list is read and matched: by the
// address first, then by the name this app gives its webhook.
export function assessWebhook(subscriptions: readonly ListedWebhook[], wanted: WantedWebhook): WebhookAssessment {
  const url = normalise(wanted.url);
  const subscription = subscriptions.find((candidate) => normalise(candidate.url) === url) ?? subscriptions.find((candidate) => candidate.name === WEBHOOK_NAME);
  if (subscription === undefined) return { kind: "missing", existing: subscriptions.length };
  const changes: string[] = [];
  if (normalise(subscription.url) !== url) changes.push(`its address, now ${scrubText(subscription.url)}`);
  if (subscription.name !== WEBHOOK_NAME) changes.push("its name");
  const missing = wanted.events.filter((event) => !subscription.events.includes(event));
  if (missing.length > 0) changes.push(`its events (missing ${missing.join(", ")})`);
  if (!subscription.enabled) changes.push("its enabled state: Outline had switched it off");
  // Outline shows the stored secret only to a key that may manage webhooks.
  const secretCompared = subscription.secret !== undefined;
  if (subscription.secret !== undefined && subscription.secret !== wanted.secret) changes.push("its secret");
  return changes.length === 0 ? { kind: "match", subscription, secretCompared } : { kind: "drift", subscription, changes, secretCompared };
}

export async function runWebhookRegister(loaded: LoadedConfig, io: CommandOutput, options: WebhookOptions = {}): Promise<number> {
  const { config } = loaded;
  const address = options.url === undefined ? addressFromConfig(io, config.server) : addressFromOption(io, options.url);
  if (address === undefined) return 1;
  const wanted: WantedWebhook = { url: address, events: WEBHOOK_EVENTS, secret: config.server.webhookSecret };
  const client = new OutlineClient(config.outline, options.clientOptions);
  let subscriptions: WebhookSubscription[];
  try {
    subscriptions = await listWebhooks(client);
  } catch (error) {
    throw registerError(error, "webhookSubscriptions.list");
  }
  const assessment = assessWebhook(subscriptions, wanted);
  const shared = { name: WEBHOOK_NAME, url: wanted.url, events: [...wanted.events] };
  try {
    if (assessment.kind === "missing") {
      if (assessment.existing >= MAX_WEBHOOKS_PER_TEAM) {
        io.err(
          `outline-sync: Outline allows ${MAX_WEBHOOKS_PER_TEAM} webhooks per team and this team already has ${assessment.existing}; remove one under Settings > Webhooks, or reuse it by renaming it "${WEBHOOK_NAME}"\n`,
        );
        return 1;
      }
      const created = await client.webhookSubscriptionsCreate({ ...shared, secret: wanted.secret });
      return report(io, wanted, "created", created);
    }
    if (assessment.kind === "match") {
      if (!assessment.secretCompared) io.out("Note: Outline did not show the stored secret for this webhook, so it was not compared.\n");
      return report(io, wanted, "unchanged: already registered and enabled", assessment.subscription);
    }
    // An update also switches a webhook back on that Outline had disabled.
    const { subscription, changes } = assessment;
    const updated = await client.webhookSubscriptionsUpdate({
      id: subscription.id,
      ...shared,
      ...(subscription.secret === undefined || subscription.secret !== wanted.secret ? { secret: wanted.secret } : {}),
    });
    return report(io, wanted, `updated: ${changes.join(", ")}${subscription.enabled ? "" : "; updating switched it back on"}`, updated);
  } catch (error) {
    throw registerError(error, assessment.kind === "missing" ? "webhookSubscriptions.create" : "webhookSubscriptions.update");
  }
}

function addressFromConfig(io: CommandOutput, server: { readonly host: string; readonly port: number }): string | undefined {
  if (isWildcardHost(server.host)) {
    io.err(
      `outline-sync: server.host is "${server.host}", which names every interface, not one address Outline can POST to. Set 0.0.0.0 only when this app runs in a container, and give the machine's reachable address (its LAN IP or host name) to "webhook register --url" instead (DOCKER.md). Outside a container, set server.host to this machine's reachable address, such as its LAN IP.\n`,
    );
    return undefined;
  }
  warnIfLoopback(io, server.host, "server.host", "set server.host to");
  return webhookUrlFor(server);
}

function addressFromOption(io: CommandOutput, value: string): string | undefined {
  const url = parseWebhookUrl(value);
  if (url === undefined) {
    io.err(BAD_WEBHOOK_URL_MESSAGE);
    return undefined;
  }
  const host = hostOfUrl(url);
  if (isWildcardHost(host)) {
    io.err(WILDCARD_URL_MESSAGE);
    return undefined;
  }
  warnIfLoopback(io, host, "the address in --url", "give --url");
  return url;
}

function warnIfLoopback(io: CommandOutput, host: string, what: string, fix: string): void {
  if (isLoopbackHost(host)) {
    io.err(
      `warning: ${what} is ${host}, which only this machine can reach. Outline's server cannot reach this machine's loopback; ${fix} the address Outline will POST to, such as the LAN IP\n`,
    );
  }
}

function report(io: CommandOutput, wanted: WantedWebhook, outcome: string, subscription: ListedWebhook): number {
  io.out(
    scrubText(
      [
        `Webhook ${outcome}`,
        `  address   ${wanted.url}`,
        `  name      ${WEBHOOK_NAME}`,
        `  events    ${wanted.events.length}`,
        `  id        ${subscription.id}`,
        `  enabled   ${subscription.enabled ? "yes" : "no"}`,
        "",
      ].join("\n"),
    ),
  );
  return 0;
}

function registerError(error: unknown, method: string): unknown {
  if (error instanceof OutlineRequestError && method === "webhookSubscriptions.create") {
    return new RunError(
      `Outline refused to create the webhook (HTTP ${error.status}). A team may have at most ${MAX_WEBHOOKS_PER_TEAM} webhooks, and on Outline Cloud the address must be https.`,
      { cause: error },
    );
  }
  if (error instanceof OutlineError) {
    const hint = error.kind === "auth" ? " Managing webhooks needs an API key of an admin." : "";
    return new RunError(`${error.message}.${hint}`, { cause: error });
  }
  return error;
}
