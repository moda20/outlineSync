import { describe, expect, test } from "bun:test";
import pino from "pino";
import { buildServer, inspectPort } from "../../src/server/server";

const DEPS = {
  server: { host: "127.0.0.1", port: 0, webhookSecret: "s".repeat(24), signatureMaxAgeMs: 60_000 },
  logger: pino({ level: "silent" }),
  store: { recordDelivery: () => true },
  onEvent: () => undefined,
};

describe("inspectPort", () => {
  test("a port nothing listens on is free, and port 0 always is", async () => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
    const port = probe.port ?? 0;
    probe.stop(true);
    expect(await inspectPort("127.0.0.1", port)).toBe("free");
    expect(await inspectPort("127.0.0.1", 0)).toBe("free");
  });

  test("a copy of this app is recognised by its health answer, and another service is not", async () => {
    const ours = await buildServer(DEPS);
    try {
      expect(await inspectPort("127.0.0.1", ours.port)).toBe("outline-sync");
    } finally {
      await ours.stop();
    }

    const other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("hello") });
    try {
      expect(await inspectPort("127.0.0.1", other.port ?? 0)).toBe("other");
    } finally {
      other.stop(true);
    }
  });
});
