import type { z } from "zod";
import { HttpError } from "./errors.ts";

export function parse<S extends z.ZodType>(schema: S, input: unknown): z.infer<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const details = result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    throw new HttpError(400, "VALIDATION_FAILED", "요청 값이 올바르지 않습니다.", details);
  }
  return result.data;
}
