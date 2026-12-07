import { studioCheckout } from "@/lib/studio/billing";
import { type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** The checkout form posts here; answers 303 to the CoinPay payment page. */
export async function POST(req: Request, { params }: Params<{ tier: string }>) {
  const { tier } = await params;
  if (tier !== "solo" && tier !== "studio") return Response.json({ error: "not_found" }, { status: 404 });
  return studioCheckout(tier).POST(req);
}
