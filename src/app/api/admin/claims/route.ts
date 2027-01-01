import { revalidatePath } from "next/cache";
import { currentUser } from "@/lib/auth/session";
import { resolveDispute } from "@/lib/conversions/claims";
import { ConversionError } from "@/lib/conversions/db";
import { answer, jsonBody, reply } from "@/lib/conversions/http";
import { flushOutbox } from "@/lib/conversions/outbox";
import { recordRefund } from "@/lib/conversions/placements";
import { isAdmin } from "@/lib/review";

export const dynamic = "force-dynamic";

/** POST /api/admin/claims { dispute, decision: "grant"|"decline", note? } or { refund: orderId, reference } */
export async function POST(req: Request) {
  return answer(async () => {
    const user = await currentUser();
    if (!user || !isAdmin(user)) throw new ConversionError(403, "staff_only", "Sign in as an admin.");
    const b = await jsonBody(req);
    if (typeof b.refund === "string") {
      await recordRefund(b.refund, typeof b.reference === "string" ? b.reference : "", user.email);
      void flushOutbox();
      return reply({});
    }
    if (typeof b.dispute !== "string" || (b.decision !== "grant" && b.decision !== "decline"))
      throw new ConversionError(400, "bad_request", "Send dispute with decision grant or decline, or refund with reference.");
    const { slug } = await resolveDispute(b.dispute, b.decision, user.email, typeof b.note === "string" ? b.note.trim().slice(0, 500) || null : null);
    revalidatePath(`/podcast/${slug}`);
    revalidatePath(`/podcast/${slug}/profile`);
    return reply({});
  });
}
