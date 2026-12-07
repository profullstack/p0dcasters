import { errorResponse, sendSignal } from "@/lib/studio/core";
import { body, json, participantIn, roomOr404, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** WebRTC relay: { to, kind: offer|answer|ice|bye, data }. */
export async function POST(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const room = await roomOr404(slug);
    const me = await participantIn(req, room);
    const b = await body<{ to?: string; kind?: string; data?: unknown }>(req);
    await sendSignal(room, me, String(b.to ?? ""), String(b.kind ?? ""), b.data);
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
