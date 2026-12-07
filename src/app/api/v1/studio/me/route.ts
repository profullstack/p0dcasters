import { effectivePlan, secondsThisMonth } from "@/lib/studio/auth";
import { errorResponse, roomsOf } from "@/lib/studio/core";
import { driver } from "@/lib/studio/storage";
import { json, requireUser } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** The caller's plan, this month's usage and limits. */
export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    const [eff, used, rooms] = await Promise.all([effectivePlan(user), secondsThisMonth(user.id), roomsOf(user.id)]);
    return json({
      user: { id: user.id, email: user.email },
      plan: eff.plan,
      source: eff.source,
      expiresAt: eff.expiresAt,
      seatOwner: eff.seatOwner,
      usage: { secondsThisMonth: used, minutesLeft: Math.max(0, Math.floor((eff.plan.minutesPerMonth * 60 - used) / 60)) },
      rooms: rooms.length,
      storage: driver(),
    });
  } catch (e) {
    return errorResponse(e);
  }
}
