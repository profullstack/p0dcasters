import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { secret } from "@/lib/auth/crypto";

/**
 * Encryption at rest for third-party OAuth tokens (nixamp, PairUX).
 *
 * `seal()` in lib/auth/crypto only signs, which is right for a cookie we hand
 * back to the same browser but wrong for a refresh token sitting in the
 * database: anyone who reads the table would hold the user's nixamp account.
 * AES-256-GCM with a key derived from the site secret, a fresh 12-byte IV per
 * value, and the column name as associated data so a ciphertext cannot be
 * moved from one column to another.
 */

function key(): Buffer {
  return createHash("sha256").update(`studio-vault:v1:${secret()}`).digest();
}

export function encrypt(plain: string, aad: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return `v1.${iv.toString("base64url")}.${body.toString("base64url")}.${c.getAuthTag().toString("base64url")}`;
}

export function decrypt(sealed: string | null | undefined, aad: string): string | null {
  if (!sealed) return null;
  const [v, iv, body, tag] = sealed.split(".");
  if (v !== "v1" || !iv || !body || !tag) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", key(), Buffer.from(iv, "base64url"));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(body, "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}
