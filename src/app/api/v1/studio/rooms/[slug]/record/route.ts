import { errorResponse, liveSession, startRecording, stopRecording } from "@/lib/studio/core";
import { body, json, participantIn, roomOr404, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** Host only: { action: "start", video? } or { action: "stop" }. Everyone's page follows by poll. */
export async function POST(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const room = await roomOr404(slug);
    const me = await participantIn(req, room);
    const b = await body<{ action?: string; video?: boolean }>(req);
    if (b.action === "start") {
      const s = await startRecording(room, me, { video: b.video === true });
      return json({ ok: true, session: { id: s.id, status: s.status, startedAt: s.started_at, allowedUntil: s.allowed_until, video: s.video === 1 } }, 201);
    }
    if (b.action === "stop") {
      await stopRecording(room, me);
      return json({ ok: true, session: await liveSession(room.id) });
    }
    return json({ error: "bad_action", message: "action is start or stop" }, 400);
  } catch (e) {
    return errorResponse(e);
  }
}
