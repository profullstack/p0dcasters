import { createHash, randomBytes } from "node:crypto";
import { equals, now, sha256 } from "@/lib/auth/crypto";
import { createApiKey } from "./auth";
import { StudioError } from "./core";
import { exec, n, q1 } from "./db";

/**
 * `p0d login`: OAuth 2.1 authorization code + PKCE (S256) for a native app
 * (RFC 8252). The CLI listens on a loopback port and opens
 * /cli/authorize?redirect_uri=http://127.0.0.1:<port>/callback&code_challenge=..&state=..
 * The person signs in however they like (magic link, passkey, Sign in with
 * CoinPay), approves, and the browser lands on the loopback with ?code&state.
 * Over SSH, `p0d login --paste` uses redirect_uri=oob: the page shows the
 * code to paste back. Either way the CLI trades code + verifier at
 * /api/v1/cli/token for a personal Studio key (p0ds_), the same key /studio
 * makes by hand, so revoking it there logs the CLI out.
 *
 * A code is single-use, lives two minutes and is worthless without the
 * verifier, which never leaves the CLI.
 */

export const OOB = "oob";
const CODE_TTL = 120;

export function validRedirect(raw: unknown): string | null {
  if (raw === OOB) return OOB;
  if (typeof raw !== "string") return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  // Loopback only, any port (RFC 8252 §7.3); never a hostname that DNS could point elsewhere besides localhost.
  if (u.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(u.hostname) || !u.port) return null;
  if (u.username || u.password || u.hash) return null;
  return u.toString();
}

export function validChallenge(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9_-]{43,128}$/.test(v);
}

export function cleanLabel(v: unknown): string {
  const s = typeof v === "string" ? v.replace(/[^\w .@-]/g, "").trim().slice(0, 60) : "";
  return s ? `p0d CLI (${s})` : "p0d CLI";
}

export async function issueCode(userId: number, challenge: string, redirect: string, label: string): Promise<string> {
  const code = randomBytes(24).toString("base64url");
  await exec("DELETE FROM studio_cli_codes WHERE expires_at < ?", [now()]);
  await exec("INSERT INTO studio_cli_codes(code_hash, user_id, challenge, redirect_uri, label, expires_at) VALUES(?,?,?,?,?,?)", [
    sha256(code),
    userId,
    challenge,
    redirect,
    label,
    now() + CODE_TTL,
  ]);
  return code;
}

export async function redeemCode(code: unknown, verifier: unknown, redirect: unknown): Promise<string> {
  const bad = () => new StudioError(400, "invalid_grant", "That code is wrong, used or expired: run p0d login again.");
  if (typeof code !== "string" || typeof verifier !== "string" || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw bad();
  const row = await q1<{ user_id: number; challenge: string; redirect_uri: string; label: string; expires_at: number }>(
    "SELECT user_id, challenge, redirect_uri, label, expires_at FROM studio_cli_codes WHERE code_hash = ?",
    [sha256(code)],
  );
  // Spent whatever happens next.
  await exec("DELETE FROM studio_cli_codes WHERE code_hash = ?", [sha256(code)]);
  if (!row || n(row.expires_at) < now()) throw bad();
  if (validRedirect(redirect) !== row.redirect_uri) throw bad();
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  if (!equals(challenge, row.challenge)) throw bad();
  return createApiKey(n(row.user_id), row.label);
}
