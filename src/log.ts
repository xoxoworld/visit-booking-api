import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";

export type Level = "info" | "warn" | "error";
export type Fields = Record<string, unknown>;
export type LogEntry = { time: string; level: Level; msg: string } & Fields;

export type Logger = {
  info(msg: string, fields?: Fields): void;
  warn(msg: string, fields?: Fields): void;
  error(msg: string, fields?: Fields): void;
  /** A logger that adds `fields` to every entry (e.g. the request id). */
  child(fields: Fields): Logger;
};

/** Errors become plain objects; cycles and bigints become strings, so a log call never throws. */
function toPlain(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) {
    const { name, message, stack } = value;
    const extra = toPlain({ ...value }, seen) as Fields;
    return { name, message, stack, ...extra };
  }
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    if (Array.isArray(value)) return value.map((v) => toPlain(v, seen));
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toPlain(v, seen)]));
  }
  return value;
}

const defaultWrite = (line: string, level: Level) => (level === "info" ? process.stdout : process.stderr).write(line + "\n");

/**
 * Structured logs: one JSON object per line, which Render's log search can filter by field.
 * `sink` receives each entry (tests); otherwise `write` gets the serialized line.
 */
export function jsonLogger(
  sink?: (entry: LogEntry) => void,
  write: (line: string, level: Level) => void = defaultWrite,
  now: () => Date = () => new Date(),
  base: Fields = {},
): Logger {
  const emit = (level: Level, msg: string, fields: Fields = {}) => {
    const entry = toPlain({ time: now().toISOString(), level, msg, ...base, ...fields }) as LogEntry;
    if (sink) sink(entry);
    else write(JSON.stringify(entry), level);
  };
  return {
    info: (msg, fields) => emit("info", msg, fields),
    warn: (msg, fields) => emit("warn", msg, fields),
    error: (msg, fields) => emit("error", msg, fields),
    child: (fields) => jsonLogger(sink, write, now, { ...base, ...fields }),
  };
}

/** Drops everything: the default for createApp, so tests stay quiet unless they pass a logger. */
export const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};

const REQUEST_ID = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Gives each request an id (kept from X-Request-Id when well formed, so jayeon-platform can pass its own),
 * echoes it in the response, puts a child logger on res.locals.log, and writes one access line per request.
 * Health checks are not logged: the keep-alive job calls them every 10 minutes.
 */
export function requestLogging(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get("X-Request-Id");
    const requestId = incoming && REQUEST_ID.test(incoming) ? incoming : randomUUID();
    res.set("X-Request-Id", requestId);
    res.locals.requestId = requestId;
    res.locals.log = logger.child({ requestId });

    if (req.path === "/health" || req.path.startsWith("/health/")) return next();
    const path = req.path; // captured now: mounted routers rewrite req.url while handling
    const start = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10;
      const level: Level = res.statusCode >= 500 ? "error" : res.statusCode >= 400 ? "warn" : "info";
      (res.locals.log as Logger)[level]("request", { method: req.method, path, status: res.statusCode, durationMs });
    });
    next();
  };
}

/** The request's logger, or a silent one outside requestLogging (e.g. in unit tests of a single router). */
export const reqLog = (locals: Record<string, unknown>): Logger => (locals.log as Logger | undefined) ?? silentLogger;
