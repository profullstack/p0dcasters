import { errorResponse, poll } from "@/lib/studio/core";
import { json, participantIn, roomOr404, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** Every second from the room page: who is here, signals for me, the recording's state. */
export async function GET(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const room = await roomOr404(slug);
    const me = await participantIn(req, room);
    const since = Number(new URL(req.url).searchParams.get("since") || 0);
    return json(await poll(room, me, Number.isFinite(since) && since > 0 ? Math.floor(since) : 0));
  } catch (e) {
    return errorResponse(e);
  }
}
