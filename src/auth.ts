import bcrypt from "bcryptjs";
import type { RequestHandler, Response } from "express";
import { decodeProtectedHeader, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose";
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

export const ROLES = ["owner", "staff", "demo"] as const;
export type Role = (typeof ROLES)[number];
export type Actor = { id: string; role: Role };
/** Where to verify Supabase-issued (ES256) tokens: the expected issuer and its public keys. */
export type SupabaseAuth = { issuer: string; jwks: JWTVerifyGetKey };

export const actorOf = (res: Response): Actor => res.locals.actor as Actor;

const unauthorized = () => new HttpError(401, "UNAUTHORIZED", "로그인이 필요합니다.");

/** Accepts the API's own HS256 admin token (owner) and, when configured, Supabase ES256 tokens with an app_role claim. */
export function requireAdmin(secret: string, supabase?: SupabaseAuth): RequestHandler {
  const key = encoder.encode(secret);
  return async (req, res, next) => {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) return next(unauthorized());
    let actor: Actor | undefined;
    try {
      const { alg } = decodeProtectedHeader(token);
      if (alg === "HS256") {
        const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
        if (payload.role !== "admin") throw new Error("not admin");
        actor = { id: "admin:" + payload.sub, role: "owner" };
      } else if (alg === "ES256" && supabase) {
        const { payload } = await jwtVerify(token, supabase.jwks, {
          algorithms: ["ES256"],
          issuer: supabase.issuer,
          audience: "authenticated",
        });
        const role = ROLES.find((r) => r === payload.app_role);
        if (!role || !payload.sub) return next(new HttpError(403, "FORBIDDEN", "권한이 없습니다. 다시 로그인해 주세요."));
        actor = { id: payload.sub, role };
      } else {
        throw new Error("unsupported token");
      }
    } catch {
      return next(unauthorized());
    }
    res.locals.actor = actor;
    next();
  };
}
