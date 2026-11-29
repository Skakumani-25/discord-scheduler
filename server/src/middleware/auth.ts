import type { Request, Response, NextFunction } from "express";
import { prisma } from "../db";
import { SESSION_COOKIE, verifySession } from "../services/session";

// Requires a valid login cookie whose tokenVersion still matches the user's (so tokens
// stop working after logout) and whose user still exists. Sets res.locals.userId.
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  const token = req.cookies?.[SESSION_COOKIE];
  if (typeof token !== "string" || !token) {
    res.status(401).json({ error: "Not logged in" });
    return;
  }
  const claims = verifySession(token);
  if (!claims) {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }
  const user = await prisma.user.findUnique({
    where: { id: claims.userId },
    select: { tokenVersion: true },
  });
  if (!user || user.tokenVersion !== claims.version) {
    res.status(401).json({ error: "Your session has ended. Log in again." });
    return;
  }
  res.locals.userId = claims.userId;
  next();
}
