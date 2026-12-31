// WeildBuild server, logger.
// Scoped, leveled, single-line JSON logs. Nothing else in the code base calls console.log
// (tests grep for that rule), so every line in the log has the same shape and can be filtered.

import { loadConfig } from "./config";

export type LogLevel = "debug" | "info" | "warn" | "error";
const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

/** Collects log lines in memory for tests and for the laptop status page. */
export type Sink = (line: string, level: LogLevel) => void;
const sinks = new Set<Sink>();

export function addLogSink(s: Sink): () => void {
  sinks.add(s);
  return () => sinks.delete(s);
}

function emit(level: LogLevel, scope: string, msg: string, data?: Record<string, unknown>): void {
  if (ORDER[level] < ORDER[loadConfig().logLevel]) return;
  const entry: Record<string, unknown> = { t: new Date().toISOString(), level, scope, msg };
  if (data) {
    for (const [k, v] of Object.entries(data)) {
      if (v instanceof Error) entry[k] = v.message;
      else entry[k] = v;
    }
  }
  const line = JSON.stringify(entry);
  for (const sink of sinks) sink(line, level);
  // One write per line; stderr for warnings and errors so they are never lost.
  (ORDER[level] >= ORDER.warn ? process.stderr : process.stdout).write(line + "\n");
}

export function createLogger(scope: string): Logger {
  return {
    debug: (msg, data) => emit("debug", scope, msg, data),
    info: (msg, data) => emit("info", scope, msg, data),
    warn: (msg, data) => emit("warn", scope, msg, data),
    error: (msg, data) => emit("error", scope, msg, data),
    child: (child) => createLogger(`${scope}:${child}`),
  };
}
