import path from "node:path";
import pino, { type LogFn, type Logger } from "pino";
import { parseSize } from "../config/size";
import type { LogConfig } from "../config/schema";
import { scrub, scrubText } from "./scrub";
import { RotatingFileSink, StdoutSink } from "./sink";

const LOG_FILE_NAME = "app.log";

const REDACT_BY_KEY = [
  "apiKey",
  "webhookSecret",
  "token",
  "password",
  "secret",
  "authorization",
  "*.apiKey",
  "*.webhookSecret",
  "*.token",
  "*.password",
  "*.secret",
  "*.authorization",
  "headers.authorization",
  "headers.Authorization",
];

export function logFilePath(dir: string): string {
  return path.join(dir, LOG_FILE_NAME);
}

// Where the log is written: the file, or nothing when it goes to standard output.
export function logTarget(log: LogConfig): string | null {
  return log.destination === "stdout" ? null : logFilePath(log.dir);
}

export function createLogger(log: LogConfig): Logger {
  const sink = log.destination === "stdout" ? new StdoutSink() : new RotatingFileSink(logFilePath(log.dir), parseSize(log.maxSize), log.keepFiles);
  return pino(
    {
      level: log.level,
      redact: { paths: REDACT_BY_KEY },
      hooks: {
        logMethod(args, method) {
          return method.apply(this, args.map((arg) => scrub(arg)) as Parameters<LogFn>);
        },
        streamWrite: (line) => scrubText(line),
      },
    },
    sink,
  );
}
