import { createLogger } from "../../src/logging/logger";

const [destination, dir, countArg] = process.argv.slice(2);
const count = Number(countArg);
const log = createLogger({
  level: "info",
  dir: dir ?? ".",
  maxSize: "1m",
  keepFiles: 3,
  destination: destination === "stdout" ? "stdout" : "file",
});

for (let i = 0; i < count; i++) log.info({ i, pad: "x".repeat(80) }, "line");
process.exit(0);
