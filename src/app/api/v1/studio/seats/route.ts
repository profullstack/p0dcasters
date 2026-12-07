import { now } from "@/lib/auth/crypto";
import { effectivePlan } from "@/lib/studio/auth";
import { StudioError, cleanEmails, errorResponse } from "@/lib/studio/core";
import { exec, q } from "@/lib/studio/db";
import { body, json, requireUser } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

async function list(ownerId: number) {
  return (await q<{ email: string }>("SELECT email FROM studio_seats WHERE owner_id = ? ORDER BY created_at", [ownerId])).map((r) => r.email);
}

/** Studio owner: the people sharing the plan (each records with Solo limits). */
export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    return json({ seats: await list(user.id) });
  } catch (e) {
    return errorResponse(e);
  }
}

export async function POST(req: Request) {
  try {
    const user = await requireUser(req);
    const eff = await effectivePlan(user);
    if (eff.source !== "own" || eff.plan.seats <= 1) {
      throw new StudioError(403, "plan_limit", "Seats are part of the Studio plan.", { limit: "seats", plan: eff.plan.id, upgrade: "/studio/checkout/studio" });
    }
    const [email] = cleanEmails((await body<{ email?: string }>(req)).email, 1);
    if (!email) throw new StudioError(400, "bad_email", "That does not look like an email address.");
    const have = await list(user.id);
    // The owner holds one of the seats.
    if (!have.includes(email) && have.length + 1 >= eff.plan.seats) {
      throw new StudioError(403, "plan_limit", `The Studio plan has ${eff.plan.seats} seats, yours included.`, { limit: "seats", plan: eff.plan.id });
    }
    await exec("INSERT INTO studio_seats(owner_id, email, created_at) VALUES(?,?,?) ON CONFLICT DO NOTHING", [user.id, email, now()]);
    return json({ seats: await list(user.id) }, 201);
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request) {
  try {
    const user = await requireUser(req);
    const [email] = cleanEmails((await body<{ email?: string }>(req)).email, 1);
    if (email) await exec("DELETE FROM studio_seats WHERE owner_id = ? AND email = ?", [user.id, email]);
    return json({ seats: await list(user.id) });
  } catch (e) {
    return errorResponse(e);
  }
}
