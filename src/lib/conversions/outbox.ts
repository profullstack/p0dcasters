import { createHash, createHmac } from "node:crypto";
import { all, db, args } from "@/lib/db";
import { env, now } from "@/lib/auth/crypto";
import { ensureConversionTables, type Tx } from "./db";

/**
 * Order events for CrawlProof's Conversions ledger. Each is written in the
 * same transaction as the change it reports and sent later, so a CrawlProof
 * outage can delay a report and can never touch a sale. Without
 * CONVERSIONS_MERCHANT_SECRET nothing is sent; the rows simply wait.
 */
export const MERCHANT_ID = "p0dcasters";
const MAX_ATTEMPTS = 20;

export type OrderStatus = "created" | "failed" | "settled" | "refunded" | "fulfilled";
export type OrderEvent = {
  orderId: string;
  status: OrderStatus;
  customerKey?: string;
  product?: string;
  currency?: string;
  eligibleNetMinor?: number;
  priorOrders?: number;
  internal?: boolean;
  refundId?: string;
  refundMinor?: number;
  reason?: "declined" | "expired" | "cancelled" | "underpaid" | "provider_error" | "unknown";
};

/** One inbox, one customer, as CrawlProof counts them. The address itself is never sent. */
export function customerKey(email: string): string {
  const [local = "", domain = ""] = email.trim().toLowerCase().split("@");
  const host = domain === "googlemail.com" ? "gmail.com" : domain;
  const base = local.split("+")[0];
  return createHash("sha256").update(`${host === "gmail.com" ? base.replace(/\./g, "") : base}@${host}`).digest("hex");
}

export function signRequest(secret: string, merchant: string, body: string, nowMs = Date.now()): string {
  const t = String(Math.floor(nowMs / 1000));
  return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${merchant}.${body}`).digest("hex")}`;
}

/** Queue an event. One per order and status: a second try at the same one is dropped. */
export async function queueEvent(tx: Tx, e: OrderEvent): Promise<void> {
  const at = now();
  const eventId = `${e.orderId}:${e.status}`;
  const body = JSON.stringify({ schema: 1, eventId, source: "p0dcasters.com", merchantId: MERCHANT_ID, ...e, occurredAt: new Date(at * 1000).toISOString() });
  await tx.run("INSERT INTO conversion_outbox(event_id, body, created_at, next_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING RETURNING event_id", [eventId, body, at, at]);
}

/** Send what is due. Never throws: the caller is a sweep or a webhook that has already done its job. */
export async function flushOutbox(o: { fetch?: typeof fetch; limit?: number } = {}): Promise<{ sent: number; failed: number }> {
  const out = { sent: 0, failed: 0 };
  const secret = env("CONVERSIONS_MERCHANT_SECRET");
  if (!secret) return out;
  const url = `${(env("CONVERSIONS_BASE_URL") || "https://crawlproof.com").replace(/\/+$/, "")}/api/conversions/orders`;
  try {
    await ensureConversionTables();
    const at = now();
    // Taking a row books its next try (1 min doubling to 6 h), so two servers never send the same one at once.
    const rows = await all<{ event_id: string; seq: number; body: string }>(
      `UPDATE conversion_outbox SET attempts = attempts + 1, next_at = ? + LEAST(21600, 60 * power(2, LEAST(attempts, 10)))::bigint
        WHERE event_id IN (SELECT event_id FROM conversion_outbox WHERE sent_at IS NULL AND next_at <= ? AND attempts < ${MAX_ATTEMPTS}
                            ORDER BY seq LIMIT ? FOR UPDATE SKIP LOCKED)
        RETURNING event_id, seq, body`,
      [at, at, o.limit ?? 25],
    );
    rows.sort((a, b) => Number(a.seq) - Number(b.seq));
    for (const r of rows) {
      let error: string | null = null;
      try {
        const res = await (o.fetch ?? fetch)(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-conversions-merchant": MERCHANT_ID, "x-conversions-signature": signRequest(secret, MERCHANT_ID, r.body) },
          body: r.body,
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) error = `HTTP ${res.status}`;
        res.body?.cancel().catch(() => {});
      } catch (e) {
        error = e instanceof Error ? e.name : "failed";
      }
      await db().execute({
        sql: "UPDATE conversion_outbox SET sent_at = ?, last_error = ? WHERE event_id = ?",
        args: args([error ? null : now(), error, r.event_id]),
      });
      out[error ? "failed" : "sent"] += 1;
    }
  } catch (e) {
    console.error("[conversions] outbox:", e instanceof Error ? e.message : e);
  }
  return out;
}
