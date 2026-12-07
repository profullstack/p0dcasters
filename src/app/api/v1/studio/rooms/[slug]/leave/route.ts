import { errorResponse, leave } from "@/lib/studio/core";
import { json, participantIn, roomOr404, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const room = await roomOr404(slug);
    const me = await participantIn(req, room);
    await leave(me);
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
