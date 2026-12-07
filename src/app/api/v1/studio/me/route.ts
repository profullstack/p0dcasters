import { effectivePlan, secondsThisMonth } from "@/lib/studio/auth";
import { errorResponse, roomsOf, siteBase } from "@/lib/studio/core";
import { REFERRAL_PERCENT, couponsOf, referralCodeFor, referralCount } from "@/lib/studio/referrals";
import { driver } from "@/lib/studio/storage";
import { json, requireUser } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** The caller's plan, this month's usage and limits, and their referral link and codes. */
export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    const [eff, used, rooms, refCode, coupons, referred] = await Promise.all([
      effectivePlan(user),
      secondsThisMonth(user.id),
      roomsOf(user.id),
      referralCodeFor(user.id),
      couponsOf(user.id),
      referralCount(user.id),
    ]);
    return json({
      user: { id: user.id, email: user.email },
      plan: eff.plan,
      source: eff.source,
      expiresAt: eff.expiresAt,
      seatOwner: eff.seatOwner,
      usage: { secondsThisMonth: used, minutesLeft: Math.max(0, Math.floor((eff.plan.minutesPerMonth * 60 - used) / 60)) },
      rooms: rooms.length,
      storage: driver(),
      referral: {
        link: `${siteBase()}/studio/ref/${refCode}`,
        percent: REFERRAL_PERCENT,
        referrals: referred,
        coupons: coupons.map((c) => ({ code: c.code, percent: c.percent, used: c.redeemed_at != null, createdAt: c.created_at })),
      },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
