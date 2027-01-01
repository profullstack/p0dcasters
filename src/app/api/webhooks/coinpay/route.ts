import { handleCoinpayWebhook } from "@/lib/studio/billing";

export const dynamic = "force-dynamic";

/**
 * CoinPay's webhook for the p0dcasters.com business (set by
 * `coinpay-onboard site p0dcasters.com --webhook https://p0dcasters.com/api/webhooks/coinpay`).
 * Signed with COINPAY_WEBHOOK_SECRET. It grants Studio plans and settles
 * featured placements.
 */
export async function POST(req: Request) {
  const raw = await req.text();
  const r = await handleCoinpayWebhook(raw, req.headers.get("x-coinpay-signature"));
  return Response.json(r.body, { status: r.status });
}
