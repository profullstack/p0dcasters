import { currentUser, type User } from "@/lib/auth/session";
import { now, sha256, token } from "@/lib/auth/crypto";
import { bearerPrincipal } from "@/lib/openaccess";
import { exec, n, q1, q } from "./db";
import { PLANS, SEAT_PLAN, isPlanId, type Plan, type PlanId } from "./plans";

/**
 * Who is calling a Studio route.
 *
 * A browser is signed in by the site's session cookie. The CLI and MCP send
 * `Authorization: Bearer p0ds_...`, a personal Studio key made on /studio
 * (only its hash is stored). An OpenAccess token that carries the email scope
 * also works for an account that already exists. Guests in a room are none of
 * these: they hold a per-room participant token (x-studio-token), see room.ts.
 */
export async function studioUser(req: Request): Promise<User | null> {
  const viaCookie = await currentUser().catch(() => null);
  if (viaCookie) return viaCookie;
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization")?.trim() ?? "");
  if (!m) return null;
  return userFromBearer(m[1], req);
}

export async function userFromBearer(raw: string, req?: Request): Promise<User | null> {
  if (raw.startsWith("p0ds_")) {
    const row = await q1<{ id: number; email: string; created_at: number }>(
      `SELECT u.id, u.email, u.created_at FROM studio_api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?`,
      [sha256(raw)],
    );
    if (!row) return null;
    await exec("UPDATE studio_api_keys SET last_used_at = ? WHERE key_hash = ?", [now(), sha256(raw)]).catch(() => 0);
    return { id: n(row.id), email: row.email, created_at: n(row.created_at) };
  }
  if (!req) return null;
  const principal = await bearerPrincipal(req);
  if (!principal?.email) return null;
  const row = await q1<{ id: number; email: string; created_at: number }>(
    "SELECT id, email, created_at FROM users WHERE email = ?",
    [principal.email],
  );
  return row ? { id: n(row.id), email: row.email, created_at: n(row.created_at) } : null;
}

/** Mint a personal key. The raw value is shown once and never stored. */
export async function createApiKey(userId: number, label: string): Promise<string> {
  const raw = `p0ds_${token(24)}`;
  await exec("INSERT INTO studio_api_keys(key_hash, user_id, label, created_at) VALUES(?,?,?,?)", [
    sha256(raw),
    userId,
    label.slice(0, 80) || "key",
    now(),
  ]);
  return raw;
}

export async function listApiKeys(userId: number) {
  const rows = await q<{ key_hash: string; label: string; created_at: number; last_used_at: number | null }>(
    "SELECT key_hash, label, created_at, last_used_at FROM studio_api_keys WHERE user_id = ? ORDER BY created_at DESC",
    [userId],
  );
  return rows.map((r) => ({
    id: r.key_hash.slice(0, 12),
    label: r.label,
    created_at: n(r.created_at),
    last_used_at: r.last_used_at == null ? null : n(r.last_used_at),
  }));
}

export async function deleteApiKey(userId: number, id: string): Promise<boolean> {
  if (!/^[0-9a-f]{12}$/.test(id)) return false;
  return (await exec("DELETE FROM studio_api_keys WHERE user_id = ? AND key_hash LIKE ?", [userId, `${id}%`])) > 0;
}

export type Effective = {
  plan: Plan;
  /** Where the plan comes from: their own purchase, a Studio seat, or nothing. */
  source: "own" | "seat" | "free";
  /** When it ends (unix seconds), for paid plans. */
  expiresAt: number | null;
  term: string | null;
  /** The Studio owner paying for a seat. */
  seatOwner: string | null;
};

export async function effectivePlan(user: { id: number; email: string }): Promise<Effective> {
  const t = now();
  const own = await q1<{ plan: string; term: string; expires_at: number }>(
    "SELECT plan, term, expires_at FROM studio_plans WHERE user_id = ?",
    [user.id],
  );
  if (own && isPlanId(own.plan) && n(own.expires_at) > t) {
    return { plan: PLANS[own.plan as PlanId], source: "own", expiresAt: n(own.expires_at), term: own.term, seatOwner: null };
  }
  const seat = await q1<{ email: string; expires_at: number }>(
    `SELECT u.email, p.expires_at FROM studio_seats s
       JOIN studio_plans p ON p.user_id = s.owner_id
       JOIN users u ON u.id = s.owner_id
      WHERE s.email = ? AND p.plan = 'studio' AND p.expires_at > ?
      ORDER BY p.expires_at DESC LIMIT 1`,
    [user.email.toLowerCase(), t],
  );
  if (seat) {
    return { plan: PLANS[SEAT_PLAN], source: "seat", expiresAt: n(seat.expires_at), term: null, seatOwner: seat.email };
  }
  return { plan: PLANS.free, source: "free", expiresAt: null, term: null, seatOwner: null };
}

/** Seconds recorded by this owner's sessions since the start of the UTC month. */
export async function secondsThisMonth(ownerId: number, at = now()): Promise<number> {
  const d = new Date(at * 1000);
  const start = Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
  const row = await q1<{ s: number }>(
    `SELECT COALESCE(SUM(COALESCE(stopped_at, ?) - started_at), 0) AS s
       FROM studio_sessions WHERE owner_id = ? AND started_at >= ?`,
    [at, ownerId, start],
  );
  return Math.max(0, n(row?.s));
}
