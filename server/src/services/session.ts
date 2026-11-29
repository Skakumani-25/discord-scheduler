import type { Response } from "express";
import jwt from "jsonwebtoken";
import { statusSelect } from "./userStatus";

// Login sessions: a signed JWT in an httpOnly cookie. The token carries the user's
// tokenVersion; bumping that column (on logout) invalidates every token issued before.

export const SESSION_COOKIE = "token";
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const cookieOptions = () => ({
  httpOnly: true,
  sameSite: "lax" as const,
  secure: process.env.NODE_ENV === "production",
  path: "/",
});

// The user fields any API response may contain. Never the Discord token or tokenVersion.
export const publicUserSelect = {
  id: true,
  discordId: true,
  username: true,
  avatar: true,
  timezone: true,
  reminderMinutes: true,
  showPresence: true,
  ...statusSelect,
} as const;

export type SessionClaims = { userId: string; version: number };

export function signSession(userId: string, tokenVersion: number) {
  return jwt.sign({ userId, v: tokenVersion }, process.env.JWT_SECRET!, {
    algorithm: "HS256",
    expiresIn: SESSION_MAX_AGE_MS / 1000,
  });
}

// The token's claims if it's validly signed and unexpired; null otherwise. Tokens from
// before tokenVersion existed have no `v` and count as version 0.
export function verifySession(token: unknown): SessionClaims | null {
  if (typeof token !== "string" || !token) return null;
  try {
    // Pin the algorithm so a token signed any other way is rejected
    const payload = jwt.verify(token, process.env.JWT_SECRET!, { algorithms: ["HS256"] }) as {
      userId?: unknown;
      v?: unknown;
    };
    if (typeof payload.userId !== "string") return null;
    if (payload.v !== undefined && !Number.isInteger(payload.v)) return null;
    return { userId: payload.userId, version: (payload.v as number | undefined) ?? 0 };
  } catch {
    return null;
  }
}

export function setSessionCookie(res: Response, userId: string, tokenVersion: number) {
  res.cookie(SESSION_COOKIE, signSession(userId, tokenVersion), { ...cookieOptions(), maxAge: SESSION_MAX_AGE_MS });
}

export function clearSessionCookie(res: Response) {
  res.clearCookie(SESSION_COOKIE, cookieOptions());
}
