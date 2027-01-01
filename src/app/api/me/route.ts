import { currentUser } from "@/lib/auth/session";
import { effectivePlan } from "@/lib/studio/auth";
import { isPaidPlan } from "@/lib/studio/plans";

export const dynamic = "force-dynamic";

/**
 * Who is signed in, asked from the browser. The nav and the follow button read
 * this instead of the layout reading cookies, because a single `cookies()` call
 * in the root layout would opt all 22k show pages out of static rendering.
 */
export async function GET() {
  const user = await currentUser();
  // Paid Studio plans see no ads. A plan that cannot be read counts as paid.
  const adFree = user
    ? await effectivePlan(user).then((eff) => isPaidPlan(eff.plan.id), () => true)
    : false;
  return Response.json(
    user ? { signedIn: true, email: user.email, adFree } : { signedIn: false },
    { headers: { "cache-control": "private, no-store" } },
  );
}
