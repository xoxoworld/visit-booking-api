import type { RequestHandler } from "express";

/**
 * CORS for the public booking routes, for sites in `origins` only.
 * Authorization is not an allowed header, so admin calls stay server-to-server.
 * Other origins get no CORS headers (the browser blocks them) and no preflight.
 */
export function cors(origins: readonly string[]): RequestHandler {
  const allowed = new Set(origins);
  return (req, res, next) => {
    res.vary("Origin");
    const origin = req.headers.origin;
    if (!origin || !allowed.has(origin)) return next();

    res.set("Access-Control-Allow-Origin", origin);
    res.set("Access-Control-Expose-Headers", "Idempotent-Replayed, Retry-After");
    if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
      res.set("Access-Control-Allow-Methods", "GET, POST");
      res.set("Access-Control-Allow-Headers", "Content-Type, Idempotency-Key");
      res.set("Access-Control-Max-Age", "600");
      res.status(204).end();
      return;
    }
    next();
  };
}

/** "https://a.com, https://b.com" → ["https://a.com", "https://b.com"]. Rejects anything that is not a bare origin. */
export function parseOrigins(value: string | undefined): string[] {
  const list = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const origin of list) {
    if (origin === "*" || new URL(origin).origin !== origin) {
      throw new Error(`CORS_ORIGINS entry "${origin}" must be an exact origin like https://example.com (no path, no trailing slash)`);
    }
  }
  return list;
}
