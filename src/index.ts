import { loadDotEnv } from "./config/dotenv";
import { runtimeProblem } from "./platform/runtime";

const problem = runtimeProblem();
if (problem !== undefined) {
  process.stderr.write(problem);
  process.exitCode = 1;
} else {
  loadDotEnv();
  // Imported only after the floor holds: node:sqlite loads at import time, and a machine below
  // the floor must hear the friendly reason instead of a module-not-found crash.
  const { runCli } = await import("./cli/program");
  process.exitCode = await runCli(process.argv, {
    out: (text) => void process.stdout.write(text),
    err: (text) => void process.stderr.write(text),
  });
}
