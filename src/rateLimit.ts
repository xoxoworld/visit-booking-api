import type { RequestHandler } from "express";
import { HttpError } from "./errors.ts";

export type RateLimitOptions = { windowMs: number; max: number };

/**
 * Fixed-window limiter per client IP, kept in memory. Enough for a single
 * instance; several instances would need a shared store (e.g. Redis).
 */
export function rateLimit({ windowMs, max }: RateLimitOptions, now: () => number = Date.now): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req, res, next) => {
    const key = req.ip ?? "unknown";
    const t = now();
    let entry = hits.get(key);
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= t) hits.delete(k);
    if (!entry || entry.resetAt <= t) {
      entry = { count: 0, resetAt: t + windowMs };
      hits.set(key, entry);
    }
    entry.count++;
    if (entry.count > max) {
      res.setHeader("Retry-After", Math.ceil((entry.resetAt - t) / 1000));
      return next(new HttpError(429, "TOO_MANY_REQUESTS", "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요."));
    }
    next();
  };
}
