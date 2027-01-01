import { currentUser } from "@/lib/auth/session";
import { answer, reply, showOr404 } from "@/lib/conversions/http";
import { buy } from "@/lib/conversions/placements";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** POST /api/podcast/{slug}/featured: hold a week for the verified owner and answer with the CoinPay page. */
export async function POST(_req: Request, { params }: { params: Promise<{ slug: string }> }) {
  return answer(async () => {
    const user = await currentUser();
    const r = await buy(await showOr404(params), user);
    return reply({ url: r.url });
  });
}
