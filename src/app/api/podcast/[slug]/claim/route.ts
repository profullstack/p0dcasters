import { revalidatePath } from "next/cache";
import { currentUser } from "@/lib/auth/session";
import { startClaim, verifyClaim } from "@/lib/conversions/claims";
import { ConversionError } from "@/lib/conversions/db";
import { answer, jsonBody, reply, showOr404 } from "@/lib/conversions/http";
import { isMethod } from "@/lib/conversions/proof";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/podcast/{slug}/claim
 *   { "action": "start" }                                a code to publish, shown once
 *   { "action": "verify", "method": "dns|site|feed" }    go and look for it
 */
export async function POST(req: Request, { params }: { params: Promise<{ slug: string }> }) {
  return answer(async () => {
    const user = await currentUser();
    if (!user) throw new ConversionError(401, "sign_in_required", "Sign in first.");
    const p = await showOr404(params);
    const body = await jsonBody(req);
    if (body.action === "start") {
      const c = await startClaim(p, user);
      return reply({ publish: c.publish, expiresAt: new Date(c.expiresAt * 1000).toISOString() });
    }
    if (body.action !== "verify" || !isMethod(body.method)) throw new ConversionError(400, "bad_request", "action is start, or verify with method dns, site or feed.");
    const r = await verifyClaim(p, user, body.method);
    revalidatePath(`/podcast/${p.slug}`);
    revalidatePath(`/podcast/${p.slug}/profile`);
    return r.result === "verified"
      ? reply({ result: r.result, message: "Verified. This show is yours." })
      : reply({ result: r.result, message: "Your proof is good, but someone else already holds this show. Our staff will look at both claims. Nothing changes until they decide." }, 202);
  });
}
