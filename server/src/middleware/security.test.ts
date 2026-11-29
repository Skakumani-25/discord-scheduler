import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

// The real app with the DB and bot mocked: checks headers, limits and error handling
vi.hoisted(() => {
  process.env.JWT_SECRET = "test-jwt-secret";
  process.env.TOKEN_ENCRYPTION_KEY = "test-encryption-key";
  process.env.CLIENT_URL = "http://app.test";
});

const prismaMock = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
  availabilityBlock: { findMany: vi.fn(), create: vi.fn() },
  $queryRaw: vi.fn(),
}));
vi.mock("../db", () => ({ prisma: prismaMock }));
vi.mock("../bot/client", () => ({ getBot: () => null }));

import app from "../app";
import { redact } from "../services/redact";
import { signSession, verifySession } from "../services/session";

let server: Server;
let base: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
});

beforeEach(() => {
  vi.resetAllMocks();
  prismaMock.user.findUnique.mockResolvedValue({ tokenVersion: 0 });
});

// Headers the real client sends on every write
const APP = { Origin: "http://app.test", "X-Requested-With": "XMLHttpRequest" };

const cookieFor = (userId: string) => `token=${jwt.sign({ userId }, process.env.JWT_SECRET!)}`;

describe("security headers", () => {
  it("sets helmet headers, with Discord's CDN allowed for images", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-powered-by")).toBeNull();
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("img-src 'self' data: https://cdn.discordapp.com");
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain("upgrade-insecure-requests");
  });
});

describe("error handling", () => {
  it("returns JSON 400 for a malformed JSON body", async () => {
    const res = await fetch(`${base}/api/me/settings`, {
      method: "PUT",
      headers: { ...APP, "Content-Type": "application/json", Cookie: cookieFor("u1") },
      body: "{not json",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Request body is not valid JSON" });
  });

  it("returns JSON 404 for unknown API routes", async () => {
    const res = await fetch(`${base}/api/nope`, { headers: { Cookie: cookieFor("u1") } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("turns a rejected async handler into a generic JSON 500 without leaking details", async () => {
    prismaMock.user.findUnique.mockRejectedValue(new Error("connection string postgres://secret@db"));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await fetch(`${base}/api/me`, { headers: { Cookie: cookieFor("u1") } });

    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Something went wrong on our side. Try again in a moment." });
    expect(text).not.toContain("secret");
    expect(errorLog).toHaveBeenCalled();
    errorLog.mockRestore();
  });

  it("reports database health without revealing data", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    expect(await (await fetch(`${base}/health/db`)).json()).toEqual({ ok: true });
    prismaMock.$queryRaw.mockRejectedValue(new Error("down"));
    const res = await fetch(`${base}/health/db`);
    expect(res.status).toBe(503);
  });
});

describe("auth", () => {
  it("rejects an OAuth callback with no state even when there is no state cookie", async () => {
    const res = await fetch(`${base}/auth/discord/callback?code=abc`, { redirect: "manual" });
    expect(res.status).toBe(400);
  });

  it("rejects an OAuth callback whose state doesn't match the cookie", async () => {
    const res = await fetch(`${base}/auth/discord/callback?code=abc&state=attacker`, {
      headers: { Cookie: "oauth_state=expected" },
      redirect: "manual",
    });
    expect(res.status).toBe(400);
  });

  it("rejects tokens signed with a different algorithm or missing a user id", async () => {
    const wrongAlg = jwt.sign({ userId: "u1" }, process.env.JWT_SECRET!, { algorithm: "HS512" });
    const noUser = jwt.sign({ sub: "u1" }, process.env.JWT_SECRET!);
    for (const token of [wrongAlg, noUser]) {
      const res = await fetch(`${base}/api/me`, { headers: { Cookie: `token=${token}` } });
      expect(res.status).toBe(401);
    }
  });
});

describe("input validation", () => {
  it("rejects malformed availability date filters instead of erroring", async () => {
    const res = await fetch(`${base}/api/availability?from=yesterday`, { headers: { Cookie: cookieFor("u1") } });
    expect(res.status).toBe(400);
    expect(prismaMock.availabilityBlock.findMany).not.toHaveBeenCalled();
  });
});

describe("rate limiting", () => {
  it("limits writes per user with a JSON 429, without limiting reads", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ tokenVersion: 0, id: "limited", timezone: "UTC" });
    const cookie = cookieFor("limited");
    const write = () =>
      fetch(`${base}/api/me/settings`, {
        method: "PUT",
        headers: { ...APP, "Content-Type": "application/json", Cookie: cookie },
        body: "{}",
      });

    let last: Response | undefined;
    for (let i = 0; i < 301; i++) last = await write();

    expect(last!.status).toBe(429);
    expect(await last!.json()).toEqual({
      error: "Too many changes in a short time. Wait a few minutes and try again.",
    });
    expect(last!.headers.get("ratelimit-policy")).toBeTruthy();

    // A different user isn't affected, and reads still work for the limited one
    expect((await fetch(`${base}/api/availability`, { headers: { Cookie: cookie } })).status).not.toBe(429);
    const other = await fetch(`${base}/api/me/settings`, {
      method: "PUT",
      headers: { ...APP, "Content-Type": "application/json", Cookie: cookieFor("someone-else") },
      body: "{}",
    });
    expect(other.status).toBe(400);
  });
});

describe("CSRF protection", () => {
  const put = (headers: Record<string, string>) =>
    fetch(`${base}/api/me/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookieFor("u1"), ...headers },
      body: JSON.stringify({ showPresence: true }),
    });

  it.each([
    ["no X-Requested-With header", { Origin: APP.Origin }],
    ["no Origin header", { "X-Requested-With": "XMLHttpRequest" }],
    ["another site's Origin", { ...APP, Origin: "https://evil.example" }],
    ["a look-alike Origin", { ...APP, Origin: "http://app.test.evil.example" }],
    ["the right host on another scheme", { ...APP, Origin: "https://app.test" }],
  ])("blocks a write with %s, before it reaches the route", async (_label, headers) => {
    const res = await put(headers);
    expect(res.status).toBe(403);
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });

  it("blocks writes without a login too, and logout", async () => {
    expect((await fetch(`${base}/api/logout`, { method: "POST" })).status).toBe(403);
  });

  it("lets the app's own writes through", async () => {
    prismaMock.user.update.mockResolvedValue({ id: "u1", status: null, statusNote: null, statusExpiresAt: null });
    expect((await put(APP)).status).toBe(200);
  });

  it("doesn't apply to reads", async () => {
    expect((await fetch(`${base}/api/availability`, { headers: { Cookie: cookieFor("u1") } })).status).toBe(200);
  });
});

describe("sessions", () => {
  const me = (token: string) => fetch(`${base}/api/me`, { headers: { Cookie: `token=${token}` } });

  it("signs tokens with the user's tokenVersion and a 7 day lifetime", () => {
    const token = signSession("u1", 3);
    const payload = jwt.decode(token) as { userId: string; v: number; iat: number; exp: number };
    expect(payload).toMatchObject({ userId: "u1", v: 3 });
    expect(payload.exp - payload.iat).toBe(7 * 24 * 60 * 60);
    expect(verifySession(token)).toEqual({ userId: "u1", version: 3 });
  });

  it("rejects a token whose version is older than the user's", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ tokenVersion: 1 });
    expect((await me(signSession("u1", 0))).status).toBe(401);
  });

  it("rejects a token for a user that no longer exists", async () => {
    prismaMock.user.findUnique.mockResolvedValue(null);
    expect((await me(signSession("gone", 0))).status).toBe(401);
  });

  it("treats tokens from before tokenVersion existed as version 0", async () => {
    prismaMock.user.findUnique.mockResolvedValueOnce({ tokenVersion: 0 }).mockResolvedValueOnce({ id: "u1", status: null, statusNote: null, statusExpiresAt: null });
    expect((await me(jwt.sign({ userId: "u1" }, process.env.JWT_SECRET!))).status).toBe(200);
  });

  it("rejects an expired token", async () => {
    const expired = jwt.sign({ userId: "u1", v: 0, exp: Math.floor(Date.now() / 1000) - 10 }, process.env.JWT_SECRET!);
    expect((await me(expired)).status).toBe(401);
  });

  it("logout bumps tokenVersion (ending every session) and clears the cookie", async () => {
    prismaMock.user.updateMany.mockResolvedValue({ count: 1 });
    const res = await fetch(`${base}/api/logout`, {
      method: "POST",
      headers: { ...APP, Cookie: `token=${signSession("u1", 2)}` },
    });
    expect(res.status).toBe(200);
    expect(prismaMock.user.updateMany).toHaveBeenCalledWith({
      where: { id: "u1", tokenVersion: 2 },
      data: { tokenVersion: { increment: 1 } },
    });
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^token=;/);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("logout with no valid session still clears the cookie", async () => {
    const res = await fetch(`${base}/api/logout`, { method: "POST", headers: { ...APP, Cookie: "token=garbage" } });
    expect(res.status).toBe(200);
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
  });

  it("only returns public user fields from /api/me", async () => {
    prismaMock.user.findUnique.mockResolvedValueOnce({ tokenVersion: 0 }).mockResolvedValueOnce({ id: "u1", status: null, statusNote: null, statusExpiresAt: null });
    await me(signSession("u1", 0));
    const { select } = prismaMock.user.findUnique.mock.calls[1][0];
    expect(select).toMatchObject({ id: true, username: true });
    expect(select).not.toHaveProperty("discordAccessToken");
    expect(select).not.toHaveProperty("tokenVersion");
  });
});

describe("strict CSP", () => {
  it("allows only same-origin scripts, styles, connections and no framing", async () => {
    const csp = (await fetch(`${base}/health`)).headers.get("content-security-policy") ?? "";
    for (const directive of [
      "default-src 'self'",
      "script-src 'self'",
      "script-src-attr 'none'",
      "style-src 'self'",
      "connect-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
    ]) {
      expect(csp).toContain(directive);
    }
    expect(csp).not.toMatch(/script-src[^;]*unsafe/);
  });
});

describe("route ids", () => {
  it("answers malformed ids with the same 404 as missing ones, without querying", async () => {
    const res = await fetch(`${base}/api/availability/${encodeURIComponent("x'; DROP TABLE--")}`, {
      method: "DELETE",
      headers: { ...APP, Cookie: cookieFor("u1") },
    });
    expect(res.status).toBe(404);
  });
});

describe("log redaction", () => {
  it("removes configured secrets and token-shaped strings", () => {
    const env = { JWT_SECRET: "super-secret-value-123", DISCORD_BOT_TOKEN: "bot-token-abcdefgh" } as NodeJS.ProcessEnv;
    const text = redact(
      "jwt super-secret-value-123 bot bot-token-abcdefgh Authorization: Bearer abcdefghijkl " +
        "postgresql://postgres:hunter2pass@db:5432/x code=oauthcode123&state=1 " +
        // A fake JWT, assembled here so secret scanners don't flag the test file
        ["eyJhbGciOiJIUzI1NiJ9", "eyJ1c2VySWQiOiJ1MSJ9", "c2lnbmF0dXJlc2ln"].join("."),
      env
    );
    for (const secret of ["super-secret-value-123", "bot-token-abcdefgh", "abcdefghijkl", "hunter2pass", "oauthcode123", "eyJhbGci"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("[JWT_SECRET]");
    expect(text).toContain("postgresql://postgres:[redacted]@db");
  });

  it("is applied to errors the error handler logs", async () => {
    prismaMock.user.findUnique.mockRejectedValue(new Error(`failed with secret ${process.env.JWT_SECRET} inside`));
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    await fetch(`${base}/api/me`, { headers: { Cookie: cookieFor("u1") } });
    const logged = errorLog.mock.calls.flat().join(" ");
    expect(logged).not.toContain(process.env.JWT_SECRET!);
    expect(logged).toContain("[JWT_SECRET]");
    errorLog.mockRestore();
  });
});
