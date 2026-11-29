import type { NextFunction, Request, Response } from "express";
import helmet from "helmet";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { SESSION_COOKIE, verifySession } from "../services/session";

const isProduction = process.env.NODE_ENV === "production";

/**
 * Which proxy hops to trust for req.ip (used by the rate limiter):
 * - production: exactly one hop, Caddy, which sets X-Forwarded-For
 * - development: only loopback, i.e. the Vite dev proxy on the same machine
 */
export const TRUST_PROXY = isProduction ? 1 : "loopback";

// Security headers. In development the page itself is served by Vite, so the CSP only
// applies to the production build that Express serves. The Vite build is plain files
// (no inline scripts or <style> tags); React's style={...} attributes need style-src-attr.
export const securityHeaders = helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      "default-src": ["'self'"],
      "script-src": ["'self'"],
      "script-src-attr": ["'none'"],
      "style-src": ["'self'"],
      "style-src-attr": ["'unsafe-inline'"],
      // Discord avatars and server icons; data: for the inline SVG select arrow
      "img-src": ["'self'", "data:", "https://cdn.discordapp.com"],
      "font-src": ["'self'", "data:"],
      "connect-src": ["'self'"],
      "object-src": ["'none'"],
      "base-uri": ["'self'"],
      "form-action": ["'self'"],
      "frame-ancestors": ["'none'"],
    },
  },
  // Caddy sets HSTS for the real domain; sending it from Express too would pin
  // localhost to HTTPS when testing the production build locally
  strictTransportSecurity: false,
});

// Rate limit per signed-in user when possible (so people behind one shared IP don't
// throttle each other), otherwise per IP. IPv6 addresses are grouped by subnet.
function userOrIpKey(req: Request) {
  const claims = verifySession(req.cookies?.[SESSION_COOKIE]);
  return claims ? `user:${claims.userId}` : `ip:${ipKeyGenerator(req.ip ?? "")}`;
}

// The Discord login flow: two requests per login, so this is generous for people and
// tight for scripts hammering the OAuth endpoints
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  // Browsers navigate here directly, so reply with text rather than JSON
  message: "Too many login attempts. Wait a few minutes and try again.",
});

const isMutation = (req: Request) => !["GET", "HEAD", "OPTIONS"].includes(req.method);

// Writes (POST/PUT/PATCH/DELETE) under /api. Reads aren't limited.
export const mutationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: (req) => !isMutation(req),
  keyGenerator: userOrIpKey,
  handler: (_req, res, _next, options) => {
    res.status(options.statusCode).json({ error: "Too many changes in a short time. Wait a few minutes and try again." });
  },
});

export const CSRF_HEADER = "x-requested-with";

function allowedOrigin(clientUrl = process.env.CLIENT_URL) {
  try {
    return clientUrl ? new URL(clientUrl).origin : null;
  } catch {
    return null;
  }
}

/**
 * CSRF defence for state-changing requests, on top of the sameSite=lax cookie:
 * - a custom X-Requested-With header, which a cross-site page can't send without a CORS
 *   preflight (and there is no CORS here, so it never succeeds)
 * - an Origin header equal to CLIENT_URL's origin. Browsers always send Origin on these
 *   requests, so a missing one is rejected too.
 */
export function csrfProtection(req: Request, res: Response, next: NextFunction) {
  if (!isMutation(req)) {
    next();
    return;
  }
  const origin = req.get("origin");
  const expected = allowedOrigin();
  if (!req.get(CSRF_HEADER) || !origin || !expected || origin !== expected) {
    res.status(403).json({ error: "This request was blocked because it didn't come from the app. Reload the page and try again." });
    return;
  }
  next();
}
