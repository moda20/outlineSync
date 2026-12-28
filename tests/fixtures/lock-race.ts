// One starter in a race for a lock: says it is ready, waits for the signal file, tries to take
// the lock, says what happened, and holds the lock until the release file appears.
import { existsSync } from "node:fs";
import { acquireLock, AlreadyRunningError } from "../../src/app/lock";

const [file, start, release] = process.argv.slice(2);
process.stdout.write(`ready ${process.pid}\n`);
while (!existsSync(start ?? "")) await Bun.sleep(1);
try {
  const lock = acquireLock(file ?? "");
  process.stdout.write(`acquired ${process.pid}\n`);
  while (!existsSync(release ?? "")) await Bun.sleep(1);
  lock.release();
} catch (error) {
  if (!(error instanceof AlreadyRunningError)) throw error;
  process.stdout.write(`refused ${error.pid}\n`);
}
