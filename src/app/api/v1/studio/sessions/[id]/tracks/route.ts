import { StudioError, errorResponse, roomById, sessionById, startTrack } from "@/lib/studio/core";
import { body, json, participantIn, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** A participant's browser opens its own track: { kind: audio|video, mime }. */
export async function POST(req: Request, { params }: Params<{ id: string }>) {
  try {
    const { id } = await params;
    const s = await sessionById(id);
    const room = s ? await roomById(s.room_id) : null;
    if (!s || !room) throw new StudioError(404, "not_found", "No such session.");
    const me = await participantIn(req, room);
    const b = await body<{ kind?: string; mime?: string }>(req);
    const t = await startTrack(room, me, id, { kind: b.kind, mime: b.mime });
    return json({ track: { id: t.id, kind: t.kind, mime: t.mime, offsetMs: t.offset_ms, parts: t.parts } }, 201);
  } catch (e) {
    return errorResponse(e);
  }
}
