import type { Podcast } from "@/lib/db";
import { all, count, one } from "@/lib/db";
import { now, token } from "@/lib/auth/crypto";
import type { User } from "@/lib/auth/session";
import { closeTruncatedFeed, MAX_FEED_BYTES } from "@/lib/feed-body";
import { networkHost } from "@/lib/networks";
import { platformName } from "@/lib/platforms";
import { registrableDomain } from "@/lib/domain";
import type { ProfileRow } from "@/lib/openprofile/store";
import { ConversionError, ensureConversionTables, withLock, type Tx } from "./db";
import { dropOthersEdits } from "./listing-row";
import {
  CLAIM_PREFIX,
  checkClaimProof,
  feedKey,
  feedProofText,
  fileProofText,
  isSharedName,
  newClaimChallenge,
  pageProofText,
  siteKey,
  siteUrl,
  TXT_LABEL,
  WELL_KNOWN,
  type Method,
} from "./proof";
import { readPublic, readTxt } from "./public-read";

/**
 * Claiming a show. A signed-in person gets a code, publishes it where only
 * the show's owner can, and we go and look. An address in the feed is not
 * proof: anyone can read it. The owner is kept on podcast_profiles, the same
 * row the OpenProfile claim uses, so a show has one owner whichever way they
 * came in; `verified_*` says which feed and site the proof was about.
 */
const STARTS_PER_HOUR = 5;
const CHECKS_PER_CODE = 10;

type VerifiedRow = ProfileRow & {
  verified_user_id: number | null;
  verified_at: number | null;
  verified_method: Method | null;
  verified_feed: string | null;
  verified_site: string | null;
};

export type Ownership =
  | { state: "none" }
  | { state: "claimed"; userId: number }
  | { state: "verified" | "lapsed"; userId: number; method: Method; at: number };

/**
 * Who has proved this show is theirs, for the show as it is listed now.
 * `claimed` is an OpenProfile claim without a published code. `lapsed` is a
 * proof about a feed or a site the show no longer has.
 */
export async function ownership(p: Podcast): Promise<Ownership> {
  await ensureConversionTables();
  return read(p, await one<VerifiedRow>("SELECT * FROM podcast_profiles WHERE slug = ?", [p.slug]));
}
function read(p: Podcast, r: VerifiedRow | null): Ownership {
  if (!r?.claimed_at || !r.owner_user_id) return { state: "none" };
  if (!r.verified_user_id || r.verified_user_id !== r.owner_user_id) return { state: "claimed", userId: r.owner_user_id };
  const current = r.verified_feed === feedKey(p.feed_url) && r.verified_site === siteKey(p);
  return { state: current ? "verified" : "lapsed", userId: r.verified_user_id, method: r.verified_method ?? "feed", at: Number(r.verified_at) };
}

export async function requireOwner(p: Podcast, user: User | null): Promise<User> {
  if (!user) throw new ConversionError(401, "sign_in_required", "Sign in first.");
  const o = await ownership(p);
  if ((o.state === "verified" || o.state === "lapsed") && o.userId === user.id) {
    if (o.state === "verified") return user;
    throw new ConversionError(403, "verify_again", "This show's feed or site changed since you claimed it. Claim it again to carry on.");
  }
  throw new ConversionError(403, "not_owner", "Only the show's verified owner can do this. Claim the show first.");
}

/** Whether DNS and site proof can say anything about this show, and if not, why. */
export async function siteProofBlocked(p: Podcast): Promise<string | null> {
  const host = siteUrl(p)?.hostname;
  const why = (h: string) => `${h} is shared by many shows, so it cannot prove this one. Put the code in the feed instead.`;
  if (!host) return "This show lists no site of its own. Put the code in the feed instead.";
  if (isSharedName(host) || platformName(host)) return why(registrableDomain(host));
  if (networkHost(host)) return null;
  // Fails closed: if the measured list cannot be read, only the feed counts.
  const shared = await count("SELECT COUNT(*) AS n FROM platform_hosts WHERE host IN (?, ?)", [registrableDomain(host), host]).catch(() => 1);
  return shared > 0 ? why(registrableDomain(host)) : null;
}

export type Challenge = { publish: string; expiresAt: number };

export async function startClaim(p: Podcast, user: User): Promise<Challenge> {
  const o = await ownership(p);
  if (o.state === "verified" && o.userId === user.id) throw new ConversionError(409, "already_yours", "You have already claimed this show.");
  return withLock(`claims:${user.id}`, async (tx) => {
    if (await tx.row("SELECT 1 FROM show_disputes WHERE slug = ? AND claimant_user_id = ? AND status = 'open'", [p.slug, user.id]))
      throw new ConversionError(409, "in_dispute", "Your proof is already with our staff, because someone else holds this show. We will look at both.");
    const at = now();
    const recent = await tx.row<{ n: number }>("SELECT COUNT(*) AS n FROM show_claims WHERE user_id = ? AND created_at > ?", [user.id, at - 3600]);
    if (Number(recent?.n) >= STARTS_PER_HOUR) throw new ConversionError(429, "too_many", "Too many codes in one hour. Use the last one you got, or try again in an hour.");
    const c = newClaimChallenge(at);
    await tx.run(
      "INSERT INTO show_claims(id, slug, user_id, token_hash, feed_key, site_key, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?) RETURNING id",
      [token(12), p.slug, user.id, c.hash, feedKey(p.feed_url), siteKey(p), at, c.expiresAt],
    );
    return { publish: c.publish, expiresAt: c.expiresAt };
  });
}

type ClaimRow = {
  id: string;
  token_hash: string;
  feed_key: string;
  site_key: string;
  expires_at: number;
  attempts: number;
  used_at: number | null;
};

/** The newest code this person has for this show. Starting again replaces the one before. */
export const latestClaim = async (slug: string, userId: number): Promise<ClaimRow | null> => {
  await ensureConversionTables();
  return one<ClaimRow>("SELECT * FROM show_claims WHERE slug = ? AND user_id = ? ORDER BY seq DESC LIMIT 1", [slug, userId]);
};

/** Where proofs are read from. Tests pass their own. */
export type ProofIo = { read: typeof readPublic; txt: typeof readTxt };
const realIo: ProofIo = { read: readPublic, txt: readTxt };

export function dnsNames(p: Podcast): string[] {
  const host = siteUrl(p)?.hostname.replace(/^www\./, "") ?? "";
  const domain = registrableDomain(host);
  return [...new Set([`${TXT_LABEL}.${domain}`, domain, host])];
}

async function look(p: Podcast, method: Method, io: ProofIo): Promise<{ found: string[]; where: string; problem?: string }> {
  if (method === "feed") {
    const r = await io.read(p.feed_url, { maxBytes: MAX_FEED_BYTES, allowHttp: true, timeoutMs: 20_000 });
    if (!r.ok) return { found: [], where: "the feed", problem: r.reason };
    return { found: feedProofText(r.truncated ? closeTruncatedFeed(r.text) ?? "" : r.text), where: "the feed's channel or its newest episode" };
  }
  if (method === "dns") {
    const names = dnsNames(p);
    return { found: (await Promise.all(names.map((n) => io.txt(n)))).flat(), where: `a TXT record on ${names.slice(0, 2).join(" or ")}` };
  }
  const page = siteUrl(p)!;
  const file = new URL(WELL_KNOWN, page);
  const own = registrableDomain(page.hostname);
  const allow = (u: URL) => registrableDomain(u.hostname) === own;
  const [f, h] = await Promise.all([
    io.read(file.toString(), { maxBytes: 16 * 1024, allow }),
    io.read(page.toString(), { maxBytes: 512 * 1024, allow }),
  ]);
  return {
    found: [...(f.ok ? fileProofText(f.text) : []), ...(h.ok ? pageProofText(h.text) : [])],
    where: `${file} or the head of ${page}`,
    ...(!f.ok && !h.ok ? { problem: h.reason } : {}),
  };
}

const AGAIN = "Get a new code and publish that one.";

export type VerifyResult = { result: "verified" } | { result: "dispute" };

export async function verifyClaim(p: Podcast, user: User, method: Method, io: ProofIo = realIo): Promise<VerifyResult> {
  const c = await latestClaim(p.slug, user.id);
  if (!c) throw new ConversionError(404, "no_code", "You have no code for this show. Get one first, then publish it.");
  const state = { hash: c.token_hash, expiresAt: Number(c.expires_at), usedAt: c.used_at };
  const refuse = (r: string): never => {
    if (r === "used") throw new ConversionError(409, "used", `That code has been used already. Each code works once. ${AGAIN}`);
    throw new ConversionError(410, "expired", `That code is over 24 hours old. ${AGAIN}`);
  };
  const before = checkClaimProof([], state, now());
  if (before === "used" || before === "expired") refuse(before);
  if (c.feed_key !== feedKey(p.feed_url) || c.site_key !== siteKey(p))
    throw new ConversionError(409, "show_changed", `The show's feed or site changed after you got that code. ${AGAIN}`);
  if (method !== "feed") {
    const blocked = await siteProofBlocked(p);
    if (blocked) throw new ConversionError(422, "shared_host", blocked);
  }

  // Counted before the fetch, so checks in parallel cannot run past the limit.
  const allowed = await withLock(`claims:${user.id}`, (tx) =>
    tx.run("UPDATE show_claims SET attempts = attempts + 1 WHERE id = ? AND attempts < ? AND used_at IS NULL", [c.id, CHECKS_PER_CODE]),
  );
  if (!allowed) throw new ConversionError(429, "too_many", `We have checked that code ${CHECKS_PER_CODE} times. ${AGAIN}`);

  const seen = await look(p, method, io);
  const verdict = checkClaimProof(seen.found, state, now());
  if (verdict === "expired") refuse(verdict);
  if (verdict === "wrong")
    throw new ConversionError(422, "wrong_code", `There is a claim code in ${seen.where}, but it is not your newest one for this show. Replace it with the newest, or get a new one.`);
  if (verdict !== "ok")
    throw new ConversionError(
      422,
      "not_found",
      seen.problem
        ? `We could not read ${seen.where}: ${seen.problem}. Check it opens in a browser, then check again.`
        : `We did not find the code in ${seen.where}. Publish the whole line starting ${CLAIM_PREFIX}, give it a few minutes, then check again.`,
    );

  return withLock(`show:${p.slug}`, async (tx) => {
    const at = now();
    // Single use, decided by the database: of two checks at once, one gets the row.
    if (!(await tx.run("UPDATE show_claims SET used_at = ?, method = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?", [at, method, c.id, at]))) refuse("used");
    if (await setOwner(tx, { slug: p.slug, userId: user.id, email: user.email, method, feedKey: c.feed_key, siteKey: c.site_key, at })) return { result: "verified" as const };
    const holder = await tx.row<{ owner_user_id: number }>("SELECT owner_user_id FROM podcast_profiles WHERE slug = ?", [p.slug]);
    await tx.run(
      `INSERT INTO show_disputes(id, slug, claim_id, claimant_user_id, owner_user_id, method, feed_key, site_key, created_at)
       VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING id`,
      [token(12), p.slug, c.id, user.id, holder!.owner_user_id, method, c.feed_key, c.site_key, at],
    );
    return { result: "dispute" as const };
  });
}

/** Write the owner, unless somebody else holds the show (`force` is staff settling a dispute). */
async function setOwner(
  tx: Tx,
  o: { slug: string; userId: number; email: string; method: Method; feedKey: string; siteKey: string; at: number },
  force = false,
): Promise<boolean> {
  const n = await tx.run(
    `INSERT INTO podcast_profiles(slug, public, owner_user_id, owner_email, claimed_at, claim_method, updated_at,
         verified_user_id, verified_at, verified_method, verified_feed, verified_site)
     VALUES(?,1,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(slug) DO UPDATE SET
       owner_principal = CASE WHEN podcast_profiles.owner_user_id = excluded.owner_user_id THEN podcast_profiles.owner_principal END,
       owner_user_id = excluded.owner_user_id, owner_email = excluded.owner_email, claimed_at = excluded.claimed_at,
       claim_method = excluded.claim_method, updated_at = excluded.updated_at, verified_user_id = excluded.verified_user_id,
       verified_at = excluded.verified_at, verified_method = excluded.verified_method,
       verified_feed = excluded.verified_feed, verified_site = excluded.verified_site
     WHERE ${force ? "1 = 1" : "podcast_profiles.claimed_at IS NULL OR podcast_profiles.owner_user_id IS NULL OR podcast_profiles.owner_user_id = excluded.owner_user_id"}
     RETURNING slug`,
    [o.slug, o.userId, o.email, o.at, `code-${o.method}`, o.at, o.userId, o.at, o.method, o.feedKey, o.siteKey],
  );
  if (n) await dropOthersEdits(tx, o.slug, o.userId);
  return n > 0;
}

// --- disputes, for staff -------------------------------------------------------

export type Dispute = {
  id: string;
  slug: string;
  method: Method;
  created_at: number;
  claimant_email: string | null;
  owner_email: string | null;
  owner_method: string | null;
};

export async function openDisputes(): Promise<Dispute[]> {
  await ensureConversionTables();
  return all<Dispute>(
    `SELECT d.id, d.slug, d.method, d.created_at, c.email AS claimant_email, pp.owner_email, pp.claim_method AS owner_method
       FROM show_disputes d LEFT JOIN users c ON c.id = d.claimant_user_id LEFT JOIN podcast_profiles pp ON pp.slug = d.slug
      WHERE d.status = 'open' ORDER BY d.created_at LIMIT 200`,
  );
}

export async function resolveDispute(id: string, decision: "grant" | "decline", by: string, note: string | null): Promise<{ slug: string }> {
  await ensureConversionTables();
  const known = await one<{ slug: string }>("SELECT slug FROM show_disputes WHERE id = ?", [id]);
  if (!known) throw new ConversionError(404, "not_found", "No such dispute.");
  return withLock(`show:${known.slug}`, async (tx) => {
    const at = now();
    const d = await tx.row<{ slug: string; claimant_user_id: number; method: Method; feed_key: string; site_key: string }>(
      "UPDATE show_disputes SET status = ?, resolved_at = ?, resolved_by = ?, note = ? WHERE id = ? AND status = 'open' RETURNING *",
      [decision === "grant" ? "granted" : "declined", at, by, note, id],
    );
    if (!d) throw new ConversionError(409, "already_settled", "That dispute is already settled.");
    if (decision === "grant") {
      const u = await tx.row<{ email: string }>("SELECT email FROM users WHERE id = ?", [d.claimant_user_id]);
      if (!u) throw new ConversionError(409, "no_account", "The claimant's account no longer exists.");
      await setOwner(tx, { slug: d.slug, userId: d.claimant_user_id, email: u.email, method: d.method, feedKey: d.feed_key, siteKey: d.site_key, at }, true);
    }
    return { slug: d.slug };
  });
}
