import { coinpay, createCheckout, readOrder, type Checkout } from "@profullstack/checkout";
import { readWebhook, verifyWebhook } from "@profullstack/coinpay-onboard";
import { currentUser } from "@/lib/auth/session";
import { now } from "@/lib/auth/crypto";
import { exec, n, q1 } from "./db";
import { PLANS, TERM_MONTHS, isPaidPlan, type Term } from "./plans";
import { flushOutbox } from "@/lib/conversions/outbox";
import { OFFER, settle } from "@/lib/conversions/placements";
import { assertCouponUsable, discountFor, redeemCoupon, refFromRequest, requiredCents, rewardReferral } from "./referrals";

/**
 * Buying a plan: CoinPay only (no cards). One @profullstack/checkout page per
 * tier at /studio/checkout/<tier>, whose options are the two terms. The POST
 * opens a CoinPay checkout session (any coin the business takes, or PayPal);
 * CoinPay's signed webhook at /api/webhooks/coinpay grants the plan for the
 * term. Nothing renews: when the term ends the account is back on Free.
 */

function env(key: string): string | undefined {
  return process.env[key];
}

const SITE = "p0dcasters.com";
const SITE_URL = "https://p0dcasters.com";

const cache = new Map<string, Checkout>();

export function studioCheckout(tier: "solo" | "studio"): Checkout {
  const hit = cache.get(tier);
  if (hit) return hit;
  const plan = PLANS[tier];
  const price = plan.price!;
  const c = createCheckout({
    site: SITE,
    siteUrl: SITE_URL,
    title: `p0dcasters Studio ${plan.name}`,
    subtitle: plan.tagline,
    action: `/api/v1/studio/checkout/${tier}`,
    page: `/studio/checkout/${tier}`,
    options: [
      {
        id: "year",
        name: "Yearly",
        price: price.year,
        months: 12,
        popular: true,
        detail: `${plan.minutesPerMonth / 60} hours a month, ${plan.retentionDays}-day storage${plan.seats > 1 ? `, ${plan.seats} seats` : ""}`,
      },
      { id: "month", name: "Monthly", price: price.month, months: 1, detail: "One month, no renewal" },
    ],
    cta: "Continue to payment",
    processor: "Paid in crypto or PayPal through CoinPay. No card, no auto-renewal.",
    compare: {
      title: "Paying monthly vs yearly",
      unit: "/y",
      items: [{ label: "12 months, paid monthly", price: price.month * 12 }],
      ours: { label: "Yearly", price: price.year },
    },
    requireAccount: true,
    signIn: "/login",
    signInCta: "Sign in to buy",
    account: async () => {
      const u = await currentUser().catch(() => null);
      return u ? { id: String(u.id), email: u.email } : null;
    },
    discountLabel: "Have a referral code?",
    discount: (code: string) => discountFor(code),
    errors: {
      coupon_not_yours: "That code belongs to another account. Codes work only for the person who earned them.",
      coupon_used: "That code has already been used.",
    },
    // A coupon is checked against the signed-in buyer before any money moves,
    // and the referral cookie (if any) rides along in the payment metadata.
    pay: async (order, ctx) => {
      await assertCouponUsable(order.code, order.account.id);
      const ref = refFromRequest(ctx?.request);
      return coinpay({
        apiKey: () => env("COINPAY_API_KEY") || env("COINPAY_X402_KEY") || "",
        property: SITE,
        successUrl: `${SITE_URL}/studio?paid=1`,
        cancelUrl: `${SITE_URL}/studio/checkout/${tier}`,
        metadata: (o: { option: { id: string } }) => ({
          type: "studio_plan",
          studio_plan: tier,
          studio_term: o.option.id,
          ...(ref ? { studio_ref: ref } : {}),
        }),
      })(order);
    },
  });
  cache.set(tier, c);
  return c;
}

function addMonths(fromSeconds: number, months: number): number {
  const d = new Date(fromSeconds * 1000);
  d.setUTCMonth(d.getUTCMonth() + months);
  return Math.floor(d.getTime() / 1000);
}

/**
 * Grant a paid term, once per payment reference (the checkout session id, else
 * the payment id). Buying the plan you already hold extends it from its
 * current end; switching plan starts the new one now.
 */
export async function grantPlan(input: {
  ref: string;
  userId: number;
  plan: "solo" | "studio";
  term: Term;
  amountCents: number;
  paymentId?: string | null;
  at?: number;
}): Promise<{ granted: boolean; expiresAt: number | null }> {
  const at = input.at ?? now();
  const months = TERM_MONTHS[input.term];
  const user = await q1<{ id: number }>("SELECT id FROM users WHERE id = ?", [input.userId]);
  if (!user) return { granted: false, expiresAt: null };
  const first = await exec(
    `INSERT INTO studio_payments(ref, user_id, plan, term, months, amount_cents, payment_id, created_at)
     VALUES(?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
    [input.ref, input.userId, input.plan, input.term, months, input.amountCents, input.paymentId ?? null, at],
  );
  if (!first) return { granted: false, expiresAt: null };
  const cur = await q1<{ plan: string; expires_at: number }>("SELECT plan, expires_at FROM studio_plans WHERE user_id = ?", [input.userId]);
  const from = cur && cur.plan === input.plan && n(cur.expires_at) > at ? n(cur.expires_at) : at;
  const expiresAt = addMonths(from, months);
  await exec(
    `INSERT INTO studio_plans(user_id, plan, term, expires_at, updated_at) VALUES(?,?,?,?,?)
     ON CONFLICT (user_id) DO UPDATE SET plan = excluded.plan, term = excluded.term, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
    [input.userId, input.plan, input.term, expiresAt, at],
  );
  return { granted: true, expiresAt };
}

/**
 * The CoinPay webhook. Verifies `X-CoinPay-Signature` against
 * COINPAY_WEBHOOK_SECRET, then grants a Studio plan for a paid session that
 * carries our metadata, or settles a featured placement
 * (src/lib/conversions/placements.ts). Every other event is acknowledged and ignored.
 */
export async function handleCoinpayWebhook(rawBody: string, signature: string | null): Promise<{ status: number; body: Record<string, unknown> }> {
  const secret = env("COINPAY_WEBHOOK_SECRET");
  if (!secret) return { status: 503, body: { error: "webhook_not_configured" } };
  if (!verifyWebhook(rawBody, signature, secret)) return { status: 401, body: { error: "bad_signature" } };
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "bad_json" } };
  }
  const ev = readWebhook(payload);
  const meta = ev.metadata ?? {};
  if (meta.type === OFFER.id) {
    if (!ev.paid) return { status: 200, body: { ok: true, ignored: `status ${ev.status || ev.type}` } };
    const r = await settle({
      orderId: String(meta.placement_order ?? ""),
      ref: ev.checkoutSessionId || ev.paymentId || ev.eventId,
      paymentId: ev.paymentId || null,
      // What was paid, as CoinPay reports it; the order's own total only when it reports none.
      paidCents: ev.amountUsd > 0 ? Math.round(ev.amountUsd * 100) : (readOrder(meta)?.totalCents ?? 0),
    });
    // Reporting it is not part of the sale: never awaited, never throws.
    void flushOutbox();
    return { status: 200, body: { ok: true, ...r } };
  }
  if (meta.type !== "studio_plan") return { status: 200, body: { ok: true, ignored: "not a studio payment" } };
  if (!ev.paid) return { status: 200, body: { ok: true, ignored: `status ${ev.status || ev.type}` } };
  const plan = meta.studio_plan;
  const order = readOrder(meta);
  const term: Term | null = order?.option === "year" || meta.studio_term === "year" ? "year" : order?.option === "month" || meta.studio_term === "month" ? "month" : null;
  const userId = Number(ev.accountId);
  if (!isPaidPlan(plan) || !term || !Number.isInteger(userId) || userId <= 0) {
    return { status: 200, body: { ok: true, ignored: "incomplete studio metadata" } };
  }
  // Charged amount must cover the price of what is being granted, less the
  // buyer's own referral coupon when the order carried one.
  const priceCents = PLANS[plan].price![term] * 100;
  const { cents: dueCents, coupon } = await requiredCents(priceCents, order?.code ?? "", userId);
  const paidCents = order?.totalCents ?? Math.round(ev.amountUsd * 100);
  if (paidCents < dueCents) return { status: 200, body: { ok: true, ignored: "amount below the plan price" } };
  const ref = ev.checkoutSessionId || ev.paymentId || ev.eventId;
  const r = await grantPlan({ ref, userId, plan, term, amountCents: paidCents, paymentId: ev.paymentId });
  let referral: string | null = null;
  if (r.granted) {
    // Paid at the coupon's price: the coupon is spent (a second concurrent
    // checkout with the same code still gets what it paid for).
    if (coupon && !(await redeemCoupon(coupon.code, userId, ref))) console.warn(`[studio] coupon ${coupon.code} was already used; granted ${ref} anyway`);
    referral = await rewardReferral({ buyerId: userId, refCode: String(meta.studio_ref ?? ""), paymentRef: ref }).catch((err) => {
      console.error("[studio] referral reward failed:", err instanceof Error ? err.message : err);
      return null;
    });
  }
  return { status: 200, body: { ok: true, granted: r.granted, plan, term, expiresAt: r.expiresAt, ...(coupon ? { coupon: coupon.code } : {}), ...(referral ? { referralReward: true } : {}) } };
}
