import { errorResponse } from "@/lib/studio/core";
import { disconnect, providerOr404 } from "@/lib/studio/connect";
import { json, requireUser, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** Unlink: revokes our tokens at the provider and forgets them. */
export async function DELETE(req: Request, ctx: Params<{ provider: string }>) {
  try {
    const user = await requireUser(req);
    const p = providerOr404((await ctx.params).provider);
    return json({ ok: await disconnect(user.id, p.id) });
  } catch (e) {
    return errorResponse(e);
  }
}
