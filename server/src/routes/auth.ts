import { Router } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { prisma } from "../db";
import { encryptSecret } from "../services/tokenCrypto";
import { redact } from "../services/redact";
import { setSessionCookie } from "../services/session";

const router = Router();
const DISCORD_API = "https://discord.com/api";
const isProduction = process.env.NODE_ENV === "production";

type DiscordToken = { access_token?: unknown; expires_in?: unknown };
type DiscordProfile = { id?: unknown; username?: unknown; global_name?: unknown; avatar?: unknown };

// Step 1: send the user to Discord
router.get("/discord", (_req, res) => {
  const state = crypto.randomBytes(16).toString("hex");
  res.cookie("oauth_state", state, {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    maxAge: 10 * 60 * 1000,
  });

  const params = new URLSearchParams({
    client_id: process.env.DISCORD_CLIENT_ID!,
    redirect_uri: process.env.DISCORD_REDIRECT_URI!,
    response_type: "code",
    scope: "identify guilds",
    state,
  });
  res.redirect(`https://discord.com/oauth2/authorize?${params}`);
});

// What Discord sends back. If the user cancels, Discord sends ?error=... instead of a code,
// which fails this schema; the error text is never logged or shown.
const callbackQuery = z.object({
  code: z.string().min(1).max(512),
  state: z.string().regex(/^[0-9a-f]{32}$/),
});

// Step 2: Discord sends them back here with a code
router.get("/discord/callback", async (req, res) => {
  const query = callbackQuery.safeParse(req.query);
  const expectedState = req.cookies?.oauth_state;

  // Both must be present and equal; a missing state on both sides must not pass
  if (!query.success || typeof expectedState !== "string" || query.data.state !== expectedState) {
    res.clearCookie("oauth_state", { httpOnly: true, sameSite: "lax", secure: isProduction });
    res.status(400).send("Invalid or expired login request. Go back and try logging in again.");
    return;
  }
  const { code } = query.data;
  res.clearCookie("oauth_state", { httpOnly: true, sameSite: "lax", secure: isProduction });

  let token: DiscordToken;
  let profile: DiscordProfile;
  try {
    // Exchange the code for an access token
    const tokenRes = await fetch(`${DISCORD_API}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.DISCORD_CLIENT_ID!,
        client_secret: process.env.DISCORD_CLIENT_SECRET!,
        grant_type: "authorization_code",
        code,
        redirect_uri: process.env.DISCORD_REDIRECT_URI!,
      }),
    });
    if (!tokenRes.ok) {
      // Status only: the body can echo request details, and nothing from OAuth is logged
      console.error(`Discord token exchange failed with status ${tokenRes.status}`);
      res.status(400).send("Discord login failed. Go back and try again.");
      return;
    }
    token = (await tokenRes.json()) as DiscordToken;
    if (typeof token.access_token !== "string" || typeof token.expires_in !== "number") {
      console.error("Token exchange returned an unexpected response");
      res.status(502).send("Discord login failed. Go back and try again.");
      return;
    }

    // Fetch the Discord profile
    const userRes = await fetch(`${DISCORD_API}/users/@me`, {
      headers: { Authorization: `Bearer ${token.access_token}` },
    });
    if (!userRes.ok) {
      console.error(`Discord profile request failed (${userRes.status})`);
      res.status(502).send("Couldn't read your Discord profile. Go back and try again.");
      return;
    }
    profile = (await userRes.json()) as DiscordProfile;
  } catch (err) {
    console.error("Couldn't reach Discord during login:", redact((err as Error).message));
    res.status(502).send("Couldn't reach Discord. Check your connection and try logging in again.");
    return;
  }

  if (typeof profile.id !== "string" || typeof profile.username !== "string") {
    console.error("Discord profile response was missing id or username");
    res.status(502).send("Couldn't read your Discord profile. Go back and try again.");
    return;
  }
  const username = typeof profile.global_name === "string" && profile.global_name ? profile.global_name : profile.username;
  const avatar = typeof profile.avatar === "string" ? profile.avatar : null;

  // Kept (encrypted) so we can list the user's servers later; never returned or logged
  const discordAuth = {
    discordAccessToken: encryptSecret(token.access_token),
    discordTokenExpiresAt: new Date(Date.now() + token.expires_in * 1000),
  };

  // Create or update the user in our database
  const user = await prisma.user.upsert({
    where: { discordId: profile.id },
    update: { username: username.slice(0, 100), avatar, ...discordAuth },
    create: { discordId: profile.id, username: username.slice(0, 100), avatar, ...discordAuth },
    select: { id: true, tokenVersion: true },
  });

  // Log them in with a signed cookie (7 days)
  setSessionCookie(res, user.id, user.tokenVersion);

  res.redirect(process.env.CLIENT_URL!);
});

export default router;
