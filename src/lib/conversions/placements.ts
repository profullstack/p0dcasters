import { coinpay, type Order } from "@profullstack/checkout";
import { all, type Podcast } from "@/lib/db";
import { env, now, token } from "@/lib/auth/crypto";
import type { User } from "@/lib/auth/session";
import { isAdmin } from "@/lib/review";
import { ownership, requireOwner } from "./claims";
import { ConversionError, ensureConversionTables, withLock, type Tx } from "./db";
import { customerKey, queueEvent } from "./outbox";
import { feedKey } from "./proof";

/**
 * The one paid offer: a show is featured on /podcasts for seven days, marked
 * "Sponsored". A fixed number of slots a day, booked in the database before
 * the buyer is sent to pay. Payment is believed only when the signed CoinPay
 * webhook says so, and is written to studio_payments like every other sale.
 *
 * held -> scheduled -> active -> completed is the good path. A hold nobody
 * paid for becomes expired. Money for a placement we could not give (no free
 * week, or the show left the directory) is tried for a day, then refund_due.
 */
export const OFFER = { id: "featured_week", name: "Featured for 7 days", days: 7, priceCents: 1900, slotsPerDay: 2 } as const;
/** How far ahead a week may start. */
const HORIZON_DAYS = 30;
/** Long enough to open the payment page; then the hold covers the page's own hour plus time to confirm. */
const OPENING_HOLD_S = 5 * 60;
const SESSION_MINUTES = 60;
const PAYING_HOLD_S = 90 * 60;
/** How long a paid placement is retried before the money is owed back. */
const RETRY_S = 24 * 3600;
const ORDERS_PER_HOUR = 5;
const HOLDS_PER_USER = 2;
const DAY = 86400;
const LOCK = "placements";

/** Off unless switched on: the price needs the owner's sign-off. */
export const salesOn = () => env("PLACEMENT_SALES") === "on";

type Status = "held" | "failed" | "expired" | "paid" | "scheduled" | "active" | "completed" | "refund_due" | "refunded";
export type PlacementOrder = {
  id: string;
  slug: string;
  user_id: number;
  feed_key: string;
  status: Status;
  amount_cents: number;
  internal: number;
  created_at: number;
  hold_expires_at: number;
  checkout_url: string | null;
  payment_ref: string | null;
  payment_id: string | null;
  paid_at: number | null;
  paid_cents: number | null;
  start_day: number | null;
  started_at: number | null;
  ended_at: number | null;
  fault_since: number | null;
  reason: string | null;
  staff_note: string | null;
};
const dayOf = (s: number) => Math.floor(s / DAY);
export const dayStart = (day: number) => day * DAY;

// --- inventory -----------------------------------------------------------------

/** Book the first free run of whole days from tomorrow. Returns the first day, or null when the horizon is full. */
async function allocate(tx: Tx, orderId: string, at: number): Promise<number | null> {
  const first = dayOf(at) + 1;
  const taken = new Set(
    (await tx.rows<{ day: number; slot: number }>("SELECT day, slot FROM placement_days WHERE day >= ? AND day < ?", [first, first + HORIZON_DAYS + OFFER.days])).map(
      (r) => `${r.day}:${r.slot}`,
    ),
  );
  const freeSlot = (day: number) => {
    for (let slot = 1; slot <= OFFER.slotsPerDay; slot++) if (!taken.has(`${day}:${slot}`)) return slot;
    return 0;
  };
  for (let start = first; start < first + HORIZON_DAYS; start++) {
    const days = Array.from({ length: OFFER.days }, (_, i) => ({ day: start + i, slot: freeSlot(start + i) }));
    if (days.some((d) => !d.slot)) continue;
    for (const d of days) {
      // The lock makes a clash impossible and the primary key makes it harmless: the transaction fails.
      const ok = await tx.run("INSERT INTO placement_days(day, slot, order_id) VALUES(?,?,?) ON CONFLICT DO NOTHING RETURNING day", [d.day, d.slot, orderId]);
      if (!ok) throw new Error("placement slot taken");
    }
    return start;
  }
  return null;
}
const release = (tx: Tx, orderId: string, fromDay = 0) => tx.run("DELETE FROM placement_days WHERE order_id = ? AND day >= ?", [orderId, fromDay]);

async function releaseExpired(tx: Tx, at: number): Promise<number> {
  const gone = await tx.rows<{ id: string }>("UPDATE placement_orders SET status = 'expired', reason = 'not paid in time' WHERE status = 'held' AND hold_expires_at <= ? RETURNING id", [at]);
  for (const o of gone) {
    await release(tx, o.id);
    await queueEvent(tx, { orderId: o.id, status: "failed", reason: "expired" });
  }
  return gone.length;
}

async function oweRefund(tx: Tx, o: { id: string }, reason: string, at: number): Promise<void> {
  await release(tx, o.id, dayOf(at));
  await tx.run("UPDATE placement_orders SET status = 'refund_due', reason = ? WHERE id = ?", [reason, o.id]);
}

// --- buying --------------------------------------------------------------------

type Reserved = { id: string; url: string | null; startDay: number };

/** Hold a week for this show. The caller has checked ownership; `at` is a parameter so tests can move time. */
export async function reserve(p: Podcast, user: User, at = now()): Promise<Reserved> {
  return withLock(LOCK, async (tx) => {
    await releaseExpired(tx, at);
    const live = await tx.row<PlacementOrder>("SELECT * FROM placement_orders WHERE slug = ? AND status IN ('held','paid','scheduled','active')", [p.slug]);
    if (live) {
      if (live.status !== "held") throw new ConversionError(409, "already_booked", "This show already has a placement booked. You can buy another when it ends.");
      // The hold outlives the payment page by half an hour; do not send anyone to a page that has closed.
      const pageOpen = live.hold_expires_at - at > PAYING_HOLD_S - SESSION_MINUTES * 60;
      if (live.user_id === user.id && live.checkout_url && pageOpen) return { id: live.id, url: live.checkout_url, startDay: live.start_day! };
      throw new ConversionError(409, "checkout_open", "A checkout for this show is already open. Finish it, or try again in half an hour.");
    }
    const mine = await tx.row<{ recent: number; holds: number }>(
      "SELECT COUNT(*) FILTER (WHERE created_at > ?) AS recent, COUNT(*) FILTER (WHERE status = 'held') AS holds FROM placement_orders WHERE user_id = ?",
      [at - 3600, user.id],
    );
    if (Number(mine?.recent) >= ORDERS_PER_HOUR || Number(mine?.holds) >= HOLDS_PER_USER)
      throw new ConversionError(429, "too_many", "You have several checkouts open. Finish one, or try again in an hour.");

    const id = `plc_${token(12)}`;
    await tx.run(
      "INSERT INTO placement_orders(id, slug, user_id, feed_key, status, amount_cents, internal, created_at, hold_expires_at) VALUES(?,?,?,?,'held',?,?,?,?) RETURNING id",
      [id, p.slug, user.id, feedKey(p.feed_url), OFFER.priceCents, isAdmin(user) ? 1 : 0, at, at + OPENING_HOLD_S],
    );
    const startDay = await allocate(tx, id, at);
    if (startDay === null) throw new ConversionError(409, "sold_out", `Every slot in the next ${HORIZON_DAYS} days is taken. Nothing was charged. Try again tomorrow.`);
    await tx.run("UPDATE placement_orders SET start_day = ? WHERE id = ?", [startDay, id]);
    const prior = await tx.row<{ n: number }>("SELECT COUNT(*) AS n FROM studio_payments WHERE user_id = ?", [user.id]);
    await queueEvent(tx, {
      orderId: id,
      status: "created",
      customerKey: customerKey(user.email),
      product: OFFER.id,
      currency: "USD",
      eligibleNetMinor: OFFER.priceCents,
      priorOrders: Number(prior?.n ?? 0),
      internal: isAdmin(user),
    });
    return { id, url: null, startDay };
  });
}

export type OpenCheckout = (o: { id: string; slug: string; user: User }) => Promise<{ url: string }>;

const openCoinpay: OpenCheckout = ({ id, slug, user }) =>
  coinpay({
    apiKey: () => env("COINPAY_API_KEY") || env("COINPAY_X402_KEY") || "",
    property: "p0dcasters.com",
    successUrl: `https://p0dcasters.com/podcast/${encodeURIComponent(slug)}/claim?paid=1`,
    cancelUrl: `https://p0dcasters.com/podcast/${encodeURIComponent(slug)}/claim`,
    expiresInMinutes: SESSION_MINUTES,
    metadata: { type: OFFER.id, placement_order: id },
    fetch: (url: RequestInfo | URL, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) }),
  } as Parameters<typeof coinpay>[0])({
    site: "p0dcasters.com",
    option: { id: OFFER.id, name: OFFER.name, kind: "once", months: 0 },
    audience: "",
    quantity: 1,
    code: "",
    source: "",
    currency: "USD",
    unitCents: OFFER.priceCents,
    subtotalCents: OFFER.priceCents,
    discountCents: 0,
    totalCents: OFFER.priceCents,
    amount: OFFER.priceCents / 100,
    account: { id: String(user.id), email: user.email },
    description: `p0dcasters: ${OFFER.name} (sponsored listing)`,
  } satisfies Order);

/** The Buy button: check the owner, hold the week, then open the payment page. */
export async function buy(p: Podcast, user: User | null, open: OpenCheckout = openCoinpay): Promise<{ url: string; startDay: number }> {
  if (!salesOn()) throw new ConversionError(403, "not_on_sale", "Featured placements are not on sale yet.");
  const owner = await requireOwner(p, user);
  const r = await reserve(p, owner);
  if (r.url) return { url: r.url, startDay: r.startDay };
  let url: string;
  try {
    url = (await open({ id: r.id, slug: p.slug, user: owner })).url;
  } catch (e) {
    console.error("[placements] checkout:", e instanceof Error ? e.message : e);
    await withLock(LOCK, async (tx) => {
      if (!(await tx.run("UPDATE placement_orders SET status = 'failed', reason = 'payment page did not open' WHERE id = ? AND status = 'held'", [r.id]))) return;
      await release(tx, r.id);
      await queueEvent(tx, { orderId: r.id, status: "failed", reason: "provider_error" });
    });
    throw new ConversionError(502, "payment_unavailable", "The payment page did not open. Nothing was charged and nothing is held. Try again in a minute.");
  }
  const kept = await withLock(LOCK, (tx) =>
    tx.run("UPDATE placement_orders SET checkout_url = ?, hold_expires_at = ? WHERE id = ? AND status = 'held'", [url, now() + PAYING_HOLD_S, r.id]),
  );
  if (!kept) throw new ConversionError(409, "hold_expired", "That took too long and the week was let go. Nothing was charged. Try again.");
  return { url, startDay: r.startDay };
}

// --- payment, from the webhook only ----------------------------------------------

export type Settlement = { orderId: string; ref: string; paymentId: string | null; paidCents: number };

/** Money arrived. Called only after the webhook's signature was checked. Any number of deliveries settle once. */
export async function settle(s: Settlement, at = now()): Promise<{ settled: boolean; status: Status | "unknown"; note?: string }> {
  return withLock(LOCK, async (tx) => {
    const o = await tx.row<PlacementOrder>("SELECT * FROM placement_orders WHERE id = ? FOR UPDATE", [s.orderId]);
    if (!o) return { settled: false, status: "unknown" as const };
    if (o.payment_ref === s.ref || (s.paymentId && o.payment_id === s.paymentId)) return { settled: false, status: o.status, note: "duplicate" };
    // The same ledger as every other sale here, keyed by the payment, so it cannot be entered twice.
    const entered = await tx.run(
      `INSERT INTO studio_payments(ref, user_id, plan, term, months, amount_cents, payment_id, created_at)
       VALUES(?,?,?,'week',0,?,?,?) ON CONFLICT DO NOTHING RETURNING ref`,
      [s.ref, o.user_id, OFFER.id, s.paidCents, s.paymentId, at],
    );
    if (!entered) return { settled: false, status: o.status, note: "duplicate" };
    if (o.payment_ref) {
      await tx.run("UPDATE placement_orders SET staff_note = concat_ws('; ', staff_note, ?::text) WHERE id = ?", [`second payment ${s.ref} for ${s.paidCents} cents, refund it by hand`, o.id]);
      return { settled: false, status: o.status, note: "second payment" };
    }
    const user = await tx.row<{ email: string }>("SELECT email FROM users WHERE id = ?", [o.user_id]);
    const prior = await tx.row<{ n: number }>("SELECT COUNT(*) AS n FROM studio_payments WHERE user_id = ? AND ref <> ?", [o.user_id, s.ref]);
    await queueEvent(tx, {
      orderId: o.id,
      status: "settled",
      ...(user ? { customerKey: customerKey(user.email) } : {}),
      product: OFFER.id,
      currency: "USD",
      eligibleNetMinor: s.paidCents,
      priorOrders: Number(prior?.n ?? 0),
      internal: o.internal === 1,
    });
    await tx.run("UPDATE placement_orders SET payment_ref = ?, payment_id = ?, paid_at = ?, paid_cents = ? WHERE id = ?", [s.ref, s.paymentId, at, s.paidCents, o.id]);
    const done = async (status: Status) => ({ settled: true, status });
    if (s.paidCents < o.amount_cents) {
      await oweRefund(tx, o, "paid less than the price", at);
      return done("refund_due");
    }
    // A late payment for a hold that is gone, when the show has since booked again.
    if (await tx.row("SELECT 1 AS x FROM placement_orders WHERE slug = ? AND id <> ? AND status IN ('held','paid','scheduled','active')", [o.slug, o.id])) {
      await oweRefund(tx, o, "the show already has another placement booked", at);
      return done("refund_due");
    }
    return done(await place(tx, o, at));
  });
}

/** Give a paid order its week: the one it holds if that is still whole, else the next free one, else wait. */
async function place(tx: Tx, o: PlacementOrder, at: number): Promise<Status> {
  const held = o.status === "held" && o.start_day !== null && o.start_day > dayOf(at);
  let start = held ? o.start_day : null;
  if (!held) {
    await release(tx, o.id);
    start = await allocate(tx, o.id, at);
  }
  const status: Status = start === null ? "paid" : "scheduled";
  await tx.run("UPDATE placement_orders SET status = ?, start_day = ?, reason = ? WHERE id = ?", [status, start, start === null ? "waiting for a free week" : null, o.id]);
  return status;
}

// --- delivery --------------------------------------------------------------------

/** The show is still listed, and is still the show that was paid for. */
async function deliverable(o: PlacementOrder): Promise<boolean> {
  const p = (await all<Podcast>("SELECT * FROM podcasts WHERE slug = ?", [o.slug]))[0];
  if (!p) return false;
  if (feedKey(p.feed_url) === o.feed_key) return true;
  const own = await ownership(p);
  return own.state === "verified" && own.userId === o.user_id;
}

/** One pass over every open order. Safe to run any number of times, from any number of servers. */
export async function sweepPlacements(at = now()): Promise<{ expired: number; started: number; completed: number; refundDue: number }> {
  await ensureConversionTables();
  const open = await all<PlacementOrder>("SELECT * FROM placement_orders WHERE status IN ('scheduled','active')");
  // Read before the transaction, which must not wait for a second connection.
  const ok = new Map<string, boolean>();
  for (const o of open) ok.set(o.id, await deliverable(o));

  return withLock(LOCK, async (tx) => {
    const out = { expired: await releaseExpired(tx, at), started: 0, completed: 0, refundDue: 0 };
    const owe = async (o: PlacementOrder, reason: string) => {
      await oweRefund(tx, o, reason, at);
      out.refundDue += 1;
    };
    for (const o of await tx.rows<PlacementOrder>("SELECT * FROM placement_orders WHERE status IN ('paid','scheduled','active') ORDER BY paid_at FOR UPDATE")) {
      if (o.status === "paid") {
        if ((await place(tx, o, at)) === "paid" && at - Number(o.paid_at) > RETRY_S) await owe(o, "no free week");
        continue;
      }
      const begins = dayStart(o.start_day!);
      if (at < begins || !ok.has(o.id)) continue;
      const ends = begins + OFFER.days * DAY;
      // started_at is written by the page the first time it really shows the placement.
      if (o.started_at === null && at - begins > RETRY_S) {
        await owe(o, ok.get(o.id) ? "it was never shown" : "the show is no longer in the directory");
      } else if (o.status === "active" && at >= ends) {
        await tx.run("UPDATE placement_orders SET status = 'completed', ended_at = ?, fault_since = NULL WHERE id = ?", [ends, o.id]);
        await queueEvent(tx, { orderId: o.id, status: "fulfilled" });
        out.completed += 1;
      } else if (!ok.get(o.id)) {
        const since = o.fault_since ?? at;
        if (at - since > RETRY_S) await owe(o, "the show left the directory during the placement");
        else await tx.run("UPDATE placement_orders SET fault_since = ?, reason = 'the show is not in the directory, trying again' WHERE id = ?", [since, o.id]);
      } else {
        if (o.status === "scheduled") out.started += 1;
        await tx.run("UPDATE placement_orders SET status = 'active', fault_since = NULL, reason = NULL WHERE id = ?", [o.id]);
      }
    }
    return out;
  });
}

/**
 * The shows to draw in the sponsored row right now. Calling this is what
 * "shown" means, so the first call for an order records that it started.
 */
export async function sponsoredToday(at = now()): Promise<Podcast[]> {
  await ensureConversionTables();
  const rows = await all<Podcast & { o_id: string; o_started: number | null }>(
    `SELECT p.*, o.id AS o_id, o.started_at AS o_started
       FROM placement_days d JOIN placement_orders o ON o.id = d.order_id JOIN podcasts p ON p.slug = o.slug
      WHERE d.day = ? AND o.status = 'active' AND o.fault_since IS NULL ORDER BY d.slot`,
    [dayOf(at)],
  );
  const fresh = rows.filter((r) => r.o_started === null).map((r) => r.o_id);
  if (fresh.length)
    await all(`UPDATE placement_orders SET started_at = ? WHERE started_at IS NULL AND id IN (${fresh.map(() => "?").join(",")}) RETURNING id`, [at, ...fresh]);
  return rows;
}

// --- reading and staff -------------------------------------------------------------

export async function ordersFor(slug: string, userId: number): Promise<PlacementOrder[]> {
  await ensureConversionTables();
  return all<PlacementOrder>("SELECT * FROM placement_orders WHERE slug = ? AND user_id = ? AND (paid_at IS NOT NULL OR status = 'held') ORDER BY created_at DESC LIMIT 20", [slug, userId]);
}
export async function ordersForStaff(): Promise<(PlacementOrder & { email: string | null })[]> {
  await ensureConversionTables();
  return all("SELECT o.*, u.email FROM placement_orders o LEFT JOIN users u ON u.id = o.user_id WHERE o.status = 'refund_due' OR o.staff_note IS NOT NULL ORDER BY o.paid_at LIMIT 200");
}

/** Staff sent the money back through CoinPay and record it here. This moves no money itself. */
export async function recordRefund(orderId: string, reference: string, by: string): Promise<void> {
  const ref = reference.trim().slice(0, 200);
  if (!ref) throw new ConversionError(400, "no_reference", "Give the refund's reference from CoinPay.");
  await withLock(LOCK, async (tx) => {
    const o = await tx.row<PlacementOrder>(
      "UPDATE placement_orders SET status = 'refunded', refund_id = ?, refunded_at = ?, refunded_by = ? WHERE id = ? AND status = 'refund_due' RETURNING *",
      [ref, now(), by, orderId],
    );
    if (!o) throw new ConversionError(409, "not_due", "That order has no refund due.");
    if (Number(o.paid_cents) > 0) await queueEvent(tx, { orderId, status: "refunded", refundId: ref, refundMinor: Number(o.paid_cents) });
  });
}
