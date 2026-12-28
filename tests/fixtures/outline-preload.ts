// Loaded with bun --preload into a child process, so that the real entry point can be exercised
// end to end without any network access: every call to the Outline origin is answered from a file.
import { writeFileSync } from "node:fs";
import { OutlineApi, type OutlineState } from "./outline-api";

const spec = process.env.FAKE_OUTLINE;

if (spec !== undefined && spec !== "") {
  const api = new OutlineApi((await Bun.file(spec).json()) as OutlineState);
  globalThis.fetch = Object.assign(api.fetch, { preconnect: globalThis.fetch.preconnect });
  const record = process.env.FAKE_OUTLINE_LOG;
  if (record !== undefined) {
    process.on("exit", () => {
      writeFileSync(record, `${api.calls.join("\n")}\n`);
    });
  }
}
