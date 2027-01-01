import { randomBytes } from "node:crypto";
import { promoBlock } from "@profullstack/cross-promo";
import { sendMail } from "@/lib/auth/mail";
import { now } from "@/lib/auth/crypto";
import { exec, n, q, q1 } from "./db";

/**
 * Referrals: refer a podcaster, get 50% off.
 *
 * Every signed-in user has one referral link, /studio/ref/<code>. Opening it
 * drops a 60-day cookie (REF_COOKIE) naming the referrer. When the visitor
 * later buys their FIRST paid Studio plan, the referrer is sent a single-use
 * coupon for REFERRAL_PERCENT off any one Studio purchase (either plan, either
 * term), shown on their dashboard and emailed to them.
 *
 * Only a real paid purchase earns a coupon, so throwaway sign-ups earn
 * nothing; one coupon per referred buyer; nobody can refer themselves. A
 * coupon only works for the account it was issued to (checked in pay(), so a
 * shared code is refused before any money moves).
 */

export const REFERRAL_PERCENT = 50;
export const REF_COOKIE = "p0d_ref";
export const REF_COOKIE_DAYS = 60;

// No 0/O/1/I: codes get read aloud and typed from emails.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function randomCode(len: number): string {
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

/** Codes are case-insensitive: trimmed and upper-cased everywhere. */
export function normCode(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, "")
    .slice(0, 40);
}

/** The user's referral code, made on first ask. */
export async function referralCodeFor(userId: number): Promise<string> {
  const hit = await q1<{ code: string }>("SELECT code FROM studio_referral_codes WHERE user_id = ?", [userId]);
  if (hit) return hit.code;
  for (let i = 0; i < 5; i++) {
    const code = randomCode(8);
    const ok = await exec(
      "INSERT INTO studio_referral_codes(user_id, code, created_at) VALUES(?,?,?) ON CONFLICT DO NOTHING",
      [userId, code, now()],
    );
    if (ok) return code;
    // Lost a race to our own other request, or (rarely) the code was taken.
    const again = await q1<{ code: string }>("SELECT code FROM studio_referral_codes WHERE user_id = ?", [userId]);
    if (again) return again.code;
  }
  throw new Error("could not allocate a referral code");
}

export async function referrerByCode(raw: unknown): Promise<number | null> {
  const code = normCode(raw);
  if (!code) return null;
  const row = await q1<{ user_id: number }>("SELECT user_id FROM studio_referral_codes WHERE code = ?", [code]);
  return row ? n(row.user_id) : null;
}

/** The referral cookie's code from a request's Cookie header, if any. */
export function refFromRequest(req: Request | null | undefined): string {
  const header = req?.headers.get("cookie") || "";
  for (const part of header.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === REF_COOKIE) return normCode(decodeURIComponent(v.join("=")));
  }
  return "";
}

export type Coupon = {
  code: string;
  owner_id: number;
  percent: number;
  reason: string;
  created_at: number;
  redeemed_at: number | null;
};

export async function couponByCode(raw: unknown): Promise<Coupon | null> {
  const code = normCode(raw);
  if (!code) return null;
  const row = await q1<Coupon>("SELECT * FROM studio_coupons WHERE code = ?", [code]);
  return row ? { ...row, owner_id: n(row.owner_id), percent: n(row.percent), redeemed_at: row.redeemed_at == null ? null : n(row.redeemed_at) } : null;
}

/**
 * What checkout's discount() answers: an unused coupon's percent. Who may use
 * it is checked later in pay(), where the signed-in account is known.
 */
export async function discountFor(raw: string): Promise<{ percent: number; label: string } | null> {
  const c = await couponByCode(raw);
  if (!c || c.redeemed_at) return null;
  return { percent: c.percent, label: `Referral reward: ${c.percent}% off` };
}

/** Refuse a coupon the buyer may not use. Throws { code } for checkout's error page. */
export async function assertCouponUsable(raw: string, accountId: string | number): Promise<void> {
  if (!raw) return;
  const c = await couponByCode(raw);
  if (!c) return; // not one of ours: discount() already refused it
  if (String(c.owner_id) !== String(accountId)) throw Object.assign(new Error("coupon belongs to another account"), { code: "coupon_not_yours" });
  if (c.redeemed_at) throw Object.assign(new Error("coupon already used"), { code: "coupon_used" });
}

/**
 * The price a webhook should require for a grant: the plan price, less the
 * coupon's percent when the order carried a coupon that belongs to the buyer.
 * Mirrors @profullstack/checkout's quote(): off = round(subtotal * pct / 100).
 */
export async function requiredCents(priceCents: number, rawCode: string, userId: number): Promise<{ cents: number; coupon: Coupon | null }> {
  const c = rawCode ? await couponByCode(rawCode) : null;
  if (!c || c.owner_id !== userId) return { cents: priceCents, coupon: null };
  return { cents: priceCents - Math.round((priceCents * c.percent) / 100), coupon: c };
}

/** Mark a coupon used by a payment. False when it was already used. */
export async function redeemCoupon(code: string, ownerId: number, paymentRef: string): Promise<boolean> {
  const done = await exec(
    "UPDATE studio_coupons SET redeemed_at = ?, redeemed_ref = ? WHERE code = ? AND owner_id = ? AND redeemed_at IS NULL",
    [now(), paymentRef, normCode(code), ownerId],
  );
  return done > 0;
}

/**
 * Called after a plan grant. When this was the buyer's first Studio payment
 * and they arrived on someone's referral link, issue that someone a coupon.
 * Returns the new coupon code, or null when nothing was earned.
 */
export async function rewardReferral(input: { buyerId: number; refCode: string; paymentRef: string }): Promise<string | null> {
  const referrerId = await referrerByCode(input.refCode);
  if (!referrerId || referrerId === input.buyerId) return null;
  // First purchase only: the grant has just written this payment, so exactly one row.
  const paid = await q1<{ c: number }>("SELECT count(*) AS c FROM studio_payments WHERE user_id = ? AND plan IN ('solo','studio')", [input.buyerId]);
  if (n(paid?.c) !== 1) return null;
  const coupon = `REF50-${randomCode(8)}`;
  const at = now();
  const claimed = await exec(
    `INSERT INTO studio_referrals(referred_user_id, referrer_id, payment_ref, coupon_code, created_at)
     VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`,
    [input.buyerId, referrerId, input.paymentRef, coupon, at],
  );
  if (!claimed) return null;
  await exec(
    "INSERT INTO studio_coupons(code, owner_id, percent, reason, created_at) VALUES(?,?,?,?,?)",
    [coupon, referrerId, REFERRAL_PERCENT, "referral", at],
  );
  await mailReward(referrerId, coupon).catch((err) => console.error("[studio] referral mail failed:", err instanceof Error ? err.message : err));
  return coupon;
}

export function rewardMail(coupon: string, promo: { text: string; html: string }): { subject: string; text: string; html: string } {
  const url = `https://p0dcasters.com/studio/checkout/solo?code=${encodeURIComponent(coupon)}`;
  const subject = `You earned ${REFERRAL_PERCENT}% off p0dcasters Studio`;
  const text = [
    `Someone you referred just bought a p0dcasters Studio plan. Thank you.`,
    "",
    `Your code: ${coupon}`,
    `It takes ${REFERRAL_PERCENT}% off one Studio purchase, Solo or Studio, monthly or yearly. It works on your account only and can be used once.`,
    "",
    `Use it: ${url}`,
    `Your codes and your referral link are on your dashboard: https://p0dcasters.com/studio#referrals`,
    "",
    promo.text,
  ].join("\n").trim() + "\n";
  const html = `<p>Someone you referred just bought a p0dcasters Studio plan. Thank you.</p>
<p>Your code: <b style="font-family:monospace;font-size:1.2em">${coupon}</b></p>
<p>It takes ${REFERRAL_PERCENT}% off one Studio purchase, Solo or Studio, monthly or yearly. It works on your account only and can be used once.</p>
<p><a href="${url}">Use it now</a> · <a href="https://p0dcasters.com/studio#referrals">Your codes and referral link</a></p>
${promo.html}`;
  return { subject, text, html };
}

async function mailReward(userId: number, coupon: string): Promise<void> {
  const u = await q1<{ email: string }>("SELECT email FROM users WHERE id = ?", [userId]);
  if (!u?.email) return;
  const promo = await promoBlock({ site: "p0dcasters.com", audience: "podcasters", seed: u.email }).catch(() => ({ text: "", html: "" }));
  const m = rewardMail(coupon, promo);
  await sendMail(u.email, m.subject, m.html, m.text);
}

export async function couponsOf(userId: number): Promise<Coupon[]> {
  const rows = await q<Coupon>("SELECT * FROM studio_coupons WHERE owner_id = ? ORDER BY created_at DESC LIMIT 50", [userId]);
  return rows.map((r) => ({ ...r, owner_id: n(r.owner_id), percent: n(r.percent), created_at: n(r.created_at), redeemed_at: r.redeemed_at == null ? null : n(r.redeemed_at) }));
}

export async function referralCount(userId: number): Promise<number> {
  const r = await q1<{ c: number }>("SELECT count(*) AS c FROM studio_referrals WHERE referrer_id = ?", [userId]);
  return n(r?.c);
}
