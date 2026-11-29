// Scrubs secrets from text before it's logged: the configured secret values themselves,
// plus anything shaped like a bearer token or a password in a connection string.

const SECRET_ENV = [
  "JWT_SECRET",
  "TOKEN_ENCRYPTION_KEY",
  "DISCORD_CLIENT_SECRET",
  "DISCORD_BOT_TOKEN",
  "POSTGRES_PASSWORD",
] as const;

const PATTERNS: [RegExp, string][] = [
  // Authorization headers and OAuth tokens
  [/\b(Bearer|Bot)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]"],
  [/\b(access_token|refresh_token|client_secret|code)=([^&\s"']+)/gi, "$1=[redacted]"],
  // postgres://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)[^@\s]+@/gi, "$1[redacted]@"],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted jwt]"],
];

export function redact(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  for (const name of SECRET_ENV) {
    const value = env[name];
    // Very short values would redact ordinary words; real secrets are long
    if (value && value.length >= 8) out = out.split(value).join(`[${name}]`);
  }
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

// For logging a caught error: its message (and stack when there is one), redacted
export function describeError(err: unknown): string {
  const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
  return redact(text);
}
