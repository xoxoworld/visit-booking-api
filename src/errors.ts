import type { ErrorRequestHandler, RequestHandler } from "express";
import { reqLog } from "./log.ts";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound: RequestHandler = (_req, _res, next) => next(new HttpError(404, "NOT_FOUND", "없는 경로입니다."));

export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    return;
  }
  if (err?.type === "entity.parse.failed") {
    res.status(400).json({ error: { code: "INVALID_JSON", message: "JSON 형식이 올바르지 않습니다." } });
    return;
  }
  reqLog(res.locals).error("unhandled error", { method: req.method, path: req.originalUrl.split("?")[0], err });
  res.status(500).json({ error: { code: "INTERNAL", message: "서버 오류가 발생했습니다." } });
};

/** Postgres error code helper (pg and PGlite both expose `code`). */
export const pgCode = (err: unknown) => (err as { code?: string } | null)?.code;
