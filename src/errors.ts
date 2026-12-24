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
  // Express and its body parser mark the client's mistakes (body too large, bad % in the URL) with a 4xx status.
  if (err?.status >= 400 && err?.status < 500) {
    const tooLarge = err.status === 413;
    res.status(err.status).json({
      error: { code: tooLarge ? "PAYLOAD_TOO_LARGE" : "BAD_REQUEST", message: tooLarge ? "요청 본문이 너무 큽니다." : "요청 형식이 올바르지 않습니다." },
    });
    return;
  }
  // Class 22: a value Postgres cannot store (an id over int4, a NUL character, a date out of range).
  if (pgCode(err)?.startsWith("22")) {
    reqLog(res.locals).warn("value refused by the database", { err });
    res.status(400).json({ error: { code: "VALIDATION_FAILED", message: "입력값을 확인해 주세요." } });
    return;
  }
  reqLog(res.locals).error("unhandled error", { method: req.method, path: req.originalUrl.split("?")[0], err });
  res.status(500).json({ error: { code: "INTERNAL", message: "서버 오류가 발생했습니다." } });
};

/** Postgres error code helper (pg and PGlite both expose `code`). */
export const pgCode = (err: unknown) => (err as { code?: string } | null)?.code;
