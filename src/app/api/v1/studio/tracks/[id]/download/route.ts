import { StudioError, errorResponse, roomById, sessionById, trackById, trackFilename, verifyTrackSignature } from "@/lib/studio/core";
import { studioUser } from "@/lib/studio/auth";
import { download } from "@/lib/studio/storage";
import { type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/**
 * A finished track. Private: the room owner signed in (or with a p0ds_ key),
 * or a signed link (?exp=&sig=) from the ready email, webhook, MCP or CLI.
 */
export async function GET(req: Request, { params }: Params<{ id: string }>) {
  try {
    const { id } = await params;
    const url = new URL(req.url);
    const t = await trackById(id);
    const s = t ? await sessionById(t.session_id) : null;
    const room = s ? await roomById(s.room_id) : null;
    if (!t || !s || !room) throw new StudioError(404, "not_found", "No such track.");
    const signed = verifyTrackSignature(id, url.searchParams.get("exp"), url.searchParams.get("sig"));
    if (!signed) {
      const user = await studioUser(req);
      if (!user || user.id !== s.owner_id) throw new StudioError(404, "not_found", "No such track.");
    }
    if (t.status !== "ready" || !t.storage_key) throw new StudioError(409, "not_ready", "This track is still being assembled.");
    return download(t.storage_key, { filename: trackFilename(t, room.name, s.started_at), type: t.mime.split(";")[0], range: req.headers.get("range") });
  } catch (e) {
    return errorResponse(e);
  }
}
