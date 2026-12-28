import { describe, expect, test } from "bun:test";
import { loadConfig, type LoadedConfig } from "../../src/config/loader";
import { WEBHOOK_EVENTS } from "../../src/outline/events";
import { assessWebhook, BAD_WEBHOOK_URL_MESSAGE, isLoopbackHost, isWildcardHost, parseWebhookUrl, runWebhookRegister, webhookUrlFor, WILDCARD_URL_MESSAGE } from "../../src/app/webhook";
import { FAKE_KEY, FAKE_SECRET, MAC, MINIMAL_YAML, useCleanSecrets, useTempDirs, writeConfig } from "../helpers";
import { API_ORIGIN } from "../fixtures/outline-api";
import { outlineRoutes, page, subscription, SUBSCRIPTION_ID, type Subscription } from "../fixtures/outline-routes";

const ONLINE = MINIMAL_YAML.replace("outline:\n", `outline:\n  baseUrl: ${API_ORIGIN}\n`);

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { out: (text: string) => void out.push(text), err: (text: string) => void err.push(text) }, out: () => out.join(""), err: () => err.join("") };
}

function setup(dir: string, host?: string) {
  const file = writeConfig(dir, host === undefined ? ONLINE : ONLINE.replace("server:\n", `server:\n  host: ${host}\n`));
  const loaded: LoadedConfig = loadConfig({ configPath: file, env: { OUTLINE_API_KEY: FAKE_KEY, OUTLINE_WEBHOOK_SECRET: FAKE_SECRET }, runtime: MAC, cwd: dir });
  return { loaded, out: capture() };
}

const options = { clientOptions: { maxRetries: 0, sleep: async () => undefined } };
const wanted = { url: "http://192.168.100.29:48127/webhook", events: WEBHOOK_EVENTS, secret: FAKE_SECRET };

describe("webhook address", () => {
  test("is built from the host and port, with an IPv6 literal bracketed", () => {
    expect(webhookUrlFor({ host: "192.168.100.29", port: 48127 })).toBe("http://192.168.100.29:48127/webhook");
    expect(webhookUrlFor({ host: "::1", port: 48127 })).toBe("http://[::1]:48127/webhook");
    expect(webhookUrlFor({ host: "[fd00::5]", port: 1 })).toBe("http://[fd00::5]:1/webhook");
  });

  test("a wildcard host cannot be posted to, and loopback is recognised", () => {
    for (const host of ["0.0.0.0", "::", "[::]", " "]) expect(isWildcardHost(host), host).toBe(true);
    for (const host of ["127.0.0.1", "::1", "localhost", "LOCALHOST.", "127.9.9.9"]) expect(isLoopbackHost(host), host).toBe(true);
    for (const host of ["192.168.100.29", "0.0.0.1", "outline.example.com", "::"]) expect(isLoopbackHost(host), host).toBe(false);
  });
});

describe("assessWebhook", () => {
  const full = (patch: Partial<Subscription> = {}) => subscription({ events: WEBHOOK_EVENTS, secret: FAKE_SECRET, ...patch });

  test("nothing there is missing", () => {
    expect(assessWebhook([], wanted)).toEqual({ kind: "missing", existing: 0 });
  });

  test("the address decides before the name; a trailing slash is not a difference", () => {
    const other = full({ name: "someone else", url: "http://192.168.100.29:48127/webhook/" });
    const ours = full({ url: "http://10.0.0.9:48127/webhook" });
    const byAddress = assessWebhook([ours, other], wanted);
    expect(byAddress.kind === "drift" && byAddress.subscription.name).toBe("someone else");
    expect(assessWebhook([full({ name: "someone else" }), ours], wanted)).toMatchObject({ kind: "drift", changes: ["its name"] });
    expect(assessWebhook([full(), ours], wanted)).toMatchObject({ kind: "match" });
  });

  test("a webhook with this app's name at another address is found by name and reported as drifted", () => {
    const assessment = assessWebhook([full({ url: "http://10.0.0.9:48127/webhook" })], wanted);
    expect(assessment).toMatchObject({ kind: "drift", changes: ["its address, now http://10.0.0.9:48127/webhook"] });
  });

  test("every difference is named, and a secret Outline does not show is not guessed", () => {
    const drifted = assessWebhook([full({ name: "old", events: ["documents.update"], enabled: false, secret: "ol_whs_something-else-entirely" })], wanted);
    expect(drifted.kind === "drift" && drifted.changes).toEqual([
      "its name",
      `its events (missing ${WEBHOOK_EVENTS.filter((event) => event !== "documents.update").join(", ")})`,
      "its enabled state: Outline had switched it off",
      "its secret",
    ]);
    expect(assessWebhook([full({ secret: undefined })], wanted)).toMatchObject({ kind: "match", secretCompared: false });
  });
});

describe("webhook register", () => {
  useCleanSecrets();
  const tmp = useTempDirs();

  test("creates the webhook when none matches, with every event and the configured secret", async () => {
    const routes = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([subscription({ name: "Other tool", url: "https://elsewhere.example/hook" })]) : method === "webhookSubscriptions.create" ? Response.json({ data: subscription({ events: WEBHOOK_EVENTS, secret: FAKE_SECRET }) }) : undefined));
    try {
      const { loaded, out } = setup(tmp("create"), "192.168.100.29");
      expect(await runWebhookRegister(loaded, out.io, options)).toBe(0);
      expect(out.err()).toBe("");
      expect(out.out().split("\n")).toEqual([
        "Webhook created",
        "  address   http://192.168.100.29:48127/webhook",
        "  name      outlineSync",
        `  events    ${WEBHOOK_EVENTS.length}`,
        `  id        ${SUBSCRIPTION_ID}`,
        "  enabled   yes",
        "",
      ]);
      expect(routes.calls.map((call) => call.method)).toEqual(["webhookSubscriptions.list", "webhookSubscriptions.create"]);
      expect(routes.calls[1]?.body).toEqual({ name: "outlineSync", url: "http://192.168.100.29:48127/webhook", events: [...WEBHOOK_EVENTS], secret: FAKE_SECRET });
      expect(out.out()).not.toContain(FAKE_SECRET.slice(2));
      expect(out.out()).not.toContain(FAKE_KEY.slice(2));
    } finally {
      routes.restore();
    }
  });

  test("repairs a drifted webhook in one update, which also switches a disabled one back on", async () => {
    const routes = outlineRoutes((method) =>
      method === "webhookSubscriptions.list"
        ? page([subscription({ url: "http://10.0.0.9:48127/webhook", events: ["documents.update"], enabled: false })])
        : method === "webhookSubscriptions.update"
          ? Response.json({ data: subscription({ events: WEBHOOK_EVENTS, enabled: true }) })
          : undefined,
    );
    try {
      const { loaded, out } = setup(tmp("update"), "192.168.100.29");
      expect(await runWebhookRegister(loaded, out.io, options)).toBe(0);
      expect(routes.calls.map((call) => call.method)).toEqual(["webhookSubscriptions.list", "webhookSubscriptions.update"]);
      expect(routes.calls[1]?.body).toEqual({ id: SUBSCRIPTION_ID, name: "outlineSync", url: "http://192.168.100.29:48127/webhook", events: [...WEBHOOK_EVENTS], secret: FAKE_SECRET });
      expect(out.out()).toContain("Webhook updated: its address, now http://10.0.0.9:48127/webhook, its events (missing documents.create");
      expect(out.out()).toContain("; updating switched it back on\n");
      expect(out.out()).toContain("  enabled   yes");
    } finally {
      routes.restore();
    }
  });

  test("a differing secret is sent again; a matching one is left out of the update", async () => {
    const differs = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([subscription({ secret: "ol_whs_something-else-entirely" })]) : method === "webhookSubscriptions.update" ? Response.json({ data: subscription() }) : undefined));
    try {
      const { loaded, out } = setup(tmp("secret-differs"));
      expect(await runWebhookRegister(loaded, out.io, options)).toBe(0);
      expect(differs.calls[1]?.body?.secret).toBe(FAKE_SECRET);
      expect(out.out()).toMatch(/^Webhook updated: its address, now http:\/\/192\.168\.100\.29:48127\/webhook, its events \(missing documents\.create/m);
      expect(out.out()).toContain(", its secret\n");
    } finally {
      differs.restore();
    }
    const same = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([subscription({ events: WEBHOOK_EVENTS, secret: FAKE_SECRET })]) : method === "webhookSubscriptions.update" ? Response.json({ data: subscription() }) : undefined));
    try {
      const { loaded, out } = setup(tmp("secret-same"));
      expect(await runWebhookRegister(loaded, out.io, options)).toBe(0);
      expect(same.calls[1]?.body).toEqual({ id: SUBSCRIPTION_ID, name: "outlineSync", url: "http://127.0.0.1:48127/webhook", events: [...WEBHOOK_EVENTS] });
      expect(out.out()).toContain("Webhook updated: its address, now http://192.168.100.29:48127/webhook\n");
    } finally {
      same.restore();
    }
  });

  test("a matching webhook is left alone, and a secret Outline did not show is said so", async () => {
    const routes = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([subscription({ events: WEBHOOK_EVENTS })]) : undefined));
    try {
      const { loaded, out } = setup(tmp("noop"), "192.168.100.29");
      expect(await runWebhookRegister(loaded, out.io, options)).toBe(0);
      expect(routes.calls.map((call) => call.method)).toEqual(["webhookSubscriptions.list"]);
      expect(out.out()).toContain("Webhook unchanged: already registered and enabled\n");
      expect(out.out()).toContain("Note: Outline did not show the stored secret for this webhook, so it was not compared.\n");
      expect(out.err()).toBe("");
    } finally {
      routes.restore();
    }
  });

  test("at the team limit nothing is created and the limit is named", async () => {
    const routes = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page(Array.from({ length: 10 }, (_, index) => subscription({ id: `sub-${index}`, name: `tool ${index}`, url: `https://elsewhere.example/hook-${index}` }))) : undefined));
    try {
      const { loaded, out } = setup(tmp("limit"), "192.168.100.29");
      expect(await runWebhookRegister(loaded, out.io, options)).toBe(1);
      expect(out.out()).toBe("");
      expect(out.err()).toMatch(/^outline-sync: Outline allows 10 webhooks per team and this team already has 10; remove one under Settings > Webhooks, or reuse it by renaming it "outlineSync"\n$/);
      expect(routes.calls.map((call) => call.method)).toEqual(["webhookSubscriptions.list"]);
    } finally {
      routes.restore();
    }
  });

  test("a refused create is explained without a word of Outline's reply", async () => {
    const routes = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([]) : Response.json({ ok: false, error: "upstream-leak-text-0123456789" }, { status: 400 })));
    try {
      const { loaded, out } = setup(tmp("refused"), "192.168.100.29");
      const error = (await runWebhookRegister(loaded, out.io, options).catch((caught: unknown) => caught)) as Error;
      expect(error.name).toBe("RunError");
      expect(error.message).toBe("Outline refused to create the webhook (HTTP 400). A team may have at most 10 webhooks, and on Outline Cloud the address must be https.");
    } finally {
      routes.restore();
    }
  });

  test("a key that may not manage webhooks gets the auth error with a hint", async () => {
    const routes = outlineRoutes(() => Response.json({ ok: false }, { status: 403 }));
    try {
      const { loaded, out } = setup(tmp("auth"), "192.168.100.29");
      const error = (await runWebhookRegister(loaded, out.io, options).catch((caught: unknown) => caught)) as Error;
      expect(error.message).toBe("Outline refused webhookSubscriptions.list (HTTP 403); check the API key, its scopes and the user's role. Managing webhooks needs an API key of an admin.");
    } finally {
      routes.restore();
    }
  });

  test("a loopback host is warned about, and a wildcard host is refused before Outline is asked", async () => {
    const routes = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([]) : method === "webhookSubscriptions.create" ? Response.json({ data: subscription() }) : undefined));
    try {
      const loopback = setup(tmp("loopback"));
      expect(await runWebhookRegister(loopback.loaded, loopback.out.io, options)).toBe(0);
      expect(loopback.out.err()).toMatch(/^warning: server\.host is 127\.0\.0\.1, which only this machine can reach\. Outline's server cannot reach this machine's loopback; set server\.host to the address Outline will POST to, such as the LAN IP\n$/);
      expect(routes.calls[1]?.body.url).toBe("http://127.0.0.1:48127/webhook");

      const wildcard = setup(tmp("wildcard"), "0.0.0.0");
      const before = routes.calls.length;
      expect(await runWebhookRegister(wildcard.loaded, wildcard.out.io, options)).toBe(1);
      expect(wildcard.out.out()).toBe("");
      expect(wildcard.out.err()).toMatch(/^outline-sync: server\.host is "0\.0\.0\.0", which names every interface; Outline needs one address to POST to\./);
      expect(routes.calls.length).toBe(before);
    } finally {
      routes.restore();
    }
  });
});

describe("webhook register --url", () => {
  useCleanSecrets();
  const tmp = useTempDirs();
  const LAN = "http://192.168.100.29:48127/webhook";
  const LOOPBACK_IN_URL = /^warning: the address in --url is \S+, which only this machine can reach\. Outline's server cannot reach this machine's loopback; give --url the address Outline will POST to, such as the LAN IP\n$/u;

  test("is what Outline is given, so a wildcard server.host is allowed: it creates with that address", async () => {
    const routes = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([]) : method === "webhookSubscriptions.create" ? Response.json({ data: subscription({ events: WEBHOOK_EVENTS, secret: FAKE_SECRET }) }) : undefined));
    try {
      const { loaded, out } = setup(tmp("url-create"), "0.0.0.0");
      expect(await runWebhookRegister(loaded, out.io, { ...options, url: `  ${LAN}  ` })).toBe(0);
      expect(out.err()).toBe("");
      expect(out.out().split("\n").slice(0, 3)).toEqual(["Webhook created", `  address   ${LAN}`, "  name      outlineSync"]);
      expect(routes.calls.map((call) => call.method)).toEqual(["webhookSubscriptions.list", "webhookSubscriptions.create"]);
      expect(routes.calls[1]?.body).toEqual({ name: "outlineSync", url: LAN, events: [...WEBHOOK_EVENTS], secret: FAKE_SECRET });
      expect(out.out()).not.toContain(FAKE_SECRET.slice(2));
    } finally {
      routes.restore();
    }
  });

  test("matches an existing webhook by that address, so a second run changes nothing; another address is repointed", async () => {
    const atAddress = (url: string) => outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([subscription({ events: WEBHOOK_EVENTS, url, secret: FAKE_SECRET })]) : method === "webhookSubscriptions.update" ? Response.json({ data: subscription({ events: WEBHOOK_EVENTS, url: LAN }) }) : undefined));
    const same = atAddress(LAN);
    let moved: ReturnType<typeof outlineRoutes> | undefined;
    try {
      const found = setup(tmp("url-match"), "0.0.0.0");
      expect(await runWebhookRegister(found.loaded, found.out.io, { ...options, url: LAN })).toBe(0);
      expect(found.out.out().split("\n")).toContain("Webhook unchanged: already registered and enabled");
      expect(same.calls.map((call) => call.method)).toEqual(["webhookSubscriptions.list"]);
      same.restore();

      moved = atAddress("http://10.0.0.9:48127/webhook");
      const repoint = setup(tmp("url-repoint"), "0.0.0.0");
      expect(await runWebhookRegister(repoint.loaded, repoint.out.io, { ...options, url: LAN })).toBe(0);
      expect(repoint.out.out().split("\n")[0]).toBe("Webhook updated: its address, now http://10.0.0.9:48127/webhook");
      expect(moved.calls[1]?.body).toMatchObject({ id: SUBSCRIPTION_ID, url: LAN, events: [...WEBHOOK_EVENTS] });
      expect(moved.calls[1]?.body).not.toHaveProperty("secret");
    } finally {
      same.restore();
      moved?.restore();
    }
  });

  test("a loopback address in --url is still warned about; any other address is not", async () => {
    const routes = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([]) : method === "webhookSubscriptions.create" ? Response.json({ data: subscription() }) : undefined));
    try {
      const loopback = ["http://127.0.0.1:48127/webhook", "http://[::1]:48127/webhook", "http://localhost:48127/webhook"];
      for (const [index, url] of loopback.entries()) {
        const { loaded, out } = setup(tmp(`url-loopback-${index}`), "0.0.0.0");
        expect(await runWebhookRegister(loaded, out.io, { ...options, url })).toBe(0);
        expect(out.err(), url).toMatch(LOOPBACK_IN_URL);
        expect(out.out().split("\n")[1]).toBe(`  address   ${url}`);
      }
      expect(routes.calls.filter((call) => call.method === "webhookSubscriptions.create").map((call) => call.body.url)).toEqual(loopback);
      const lan = setup(tmp("url-lan"), "0.0.0.0");
      expect(await runWebhookRegister(lan.loaded, lan.out.io, { ...options, url: "https://hooks.example.com/outlineSync" })).toBe(0);
      expect(lan.out.err()).toBe("");
    } finally {
      routes.restore();
    }
  });

  test("what is not a plain http(s) address is refused before Outline is asked, and the typed value is not repeated", async () => {
    const { loaded } = setup(tmp("url-bad"), "0.0.0.0");
    const bad = [
      "", "   ", "192.168.100.29:48127/webhook", "/webhook", "ftp://192.168.100.29/webhook", "file:///etc/passwd",
      "http://192.168.100.29/webhook?x=1", "http://192.168.100.29/webhook#", "http://192.168.100.29/webhook?",
      "http://user:correct-horse@192.168.100.29/webhook", "http://user@192.168.100.29/webhook",
      // Read another way by other URL parsers, or printed to the terminal as typed.
      "http://192.168.100.29/web hook", "http://192.168.100.29/web\thook", "http://192.168.100.29/web\nhook", "http://192.168.100.29/web\\hook",
      "http://192.168.100.29\\@10.0.0.9/webhook", "http://192.168.100.29/web\u001b[31mhook", "http://192.168.100.29/web\u202ehook", "http://192.168.100.29/web\u00a0hook",
      "http://ho\tst:48127/webhook",
      // No port Outline can POST to, or no host where one is written.
      "http://192.168.100.29:99999/webhook", "http://192.168.100.29:65536/webhook", "http://192.168.100.29:0/webhook", "http://192.168.100.29:/webhook",
      "http://[::1]:/webhook", "http:192.168.100.29/webhook", "http:///webhook", "https:/hooks.example.com/webhook",
      // A path this app answers with 404.
      "http://192.168.100.29/webhook/", "http://192.168.100.29:48127/", "https://hooks.example.com/outlineSync/",
    ];
    for (const url of bad) {
      const out = capture();
      expect(await runWebhookRegister(loaded, out.io, { ...options, url }), url).toBe(1);
      expect(out.out(), url).toBe("");
      expect(out.err(), url).toBe(BAD_WEBHOOK_URL_MESSAGE);
      expect(out.err(), url).not.toContain("correct-horse");
    }
    expect(parseWebhookUrl("https://hooks.example.com:8443/outlineSync")).toBe("https://hooks.example.com:8443/outlineSync");
    expect(parseWebhookUrl("http://192.168.100.29:65535/webhook")).toBe("http://192.168.100.29:65535/webhook");
    expect(parseWebhookUrl("HTTPS://Hooks.Example.com/webhook")).toBe("HTTPS://Hooks.Example.com/webhook");
    expect(parseWebhookUrl(`  ${LAN}  `)).toBe(LAN);
  });

  test("a wildcard address in --url is refused like a wildcard server.host, with nothing asked of Outline", async () => {
    const routes = outlineRoutes((method) => (method === "webhookSubscriptions.list" ? page([]) : Response.json({ data: subscription() })));
    try {
      for (const url of ["http://0.0.0.0:48127/webhook", "http://[::]:48127/webhook", "https://0.0.0.0/webhook"]) {
        const { loaded, out } = setup(tmp(`url-wildcard-${url.length}`), "0.0.0.0");
        expect(await runWebhookRegister(loaded, out.io, { ...options, url }), url).toBe(1);
        expect(out.out(), url).toBe("");
        expect(out.err(), url).toBe(WILDCARD_URL_MESSAGE);
      }
      expect(routes.calls).toEqual([]);
    } finally {
      routes.restore();
    }
  });
});
