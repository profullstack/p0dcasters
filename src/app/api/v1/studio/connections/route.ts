import { errorResponse } from "@/lib/studio/core";
import { connectionsOf } from "@/lib/studio/connect";
import { json, requireUser } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** Which of nixamp and PairUX this account has linked, and the link to connect each. */
export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    return json({ connections: await connectionsOf(user.id) });
  } catch (e) {
    return errorResponse(e);
  }
}
