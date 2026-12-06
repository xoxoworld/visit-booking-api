import bcrypt from "bcryptjs";
import type { RequestHandler } from "express";
import { jwtVerify, SignJWT } from "jose";
import type { Db } from "./db.ts";
import { HttpError } from "./errors.ts";

const encoder = new TextEncoder();
// Compared against when the email is unknown, so both failures take the same time.
const DUMMY_HASH = bcrypt.hashSync("dummy-password", 10);

export async function createAdmin(db: Db, email: string, password: string) {
  const hash = await bcrypt.hash(password, 10);
  await db.query("insert into admins (email, password_hash) values ($1, $2)", [email.toLowerCase(), hash]);
}

export async function login(db: Db, secret: string, email: string, password: string) {
  const { rows } = await db.query<{ id: number; password_hash: string }>(
    "select id, password_hash from admins where email = $1",
    [email.toLowerCase()],
  );
  const admin = rows[0];
  const ok = await bcrypt.compare(password, admin?.password_hash ?? DUMMY_HASH);
  if (!admin || !ok) throw new HttpError(401, "INVALID_CREDENTIALS", "이메일 또는 비밀번호가 올바르지 않습니다.");
  return new SignJWT({ role: "admin" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(String(admin.id))
    .setIssuedAt()
    .setExpirationTime("8h")
    .sign(encoder.encode(secret));
}

export function requireAdmin(secret: string): RequestHandler {
  const key = encoder.encode(secret);
  return async (req, _res, next) => {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return next(new HttpError(401, "UNAUTHORIZED", "로그인이 필요합니다."));
    try {
      const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
      if (payload.role !== "admin") throw new Error("not admin");
      next();
    } catch {
      next(new HttpError(401, "UNAUTHORIZED", "로그인이 필요합니다."));
    }
  };
}
