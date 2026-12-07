import { StudioError, errorResponse, roomById, sessionById } from "@/lib/studio/core";
import { publishToNixamp } from "@/lib/studio/outlets";
import { body, json, requireUser, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/**
 * Owner: send a finished session somewhere.
 *   { to: "nixamp", server?: <nixamp server id>, tracks?: [<track id>...] }
 * Without tracks, every ready audio track goes. nixamp fetches our signed
 * track URL (valid 30 days) and plays it on that server.
 */
export async function POST(req: Request, { params }: Params<{ id: string }>) {
  try {
    const { id } = await params;
    const user = await requireUser(req);
    const s = await sessionById(id);
    const room = s ? await roomById(s.room_id) : null;
    if (!s || !room || s.owner_id !== user.id) throw new StudioError(404, "not_found", "No such session.");
    const b = await body<{ to?: string; server?: string; tracks?: unknown }>(req);
    if (b.to !== "nixamp") return json({ error: "bad_target", message: 'to is "nixamp" (PairUX takes the room live instead)' }, 400);
    const tracks = Array.isArray(b.tracks) ? b.tracks.map(String).slice(0, 20) : undefined;
    return json({ ok: true, ...(await publishToNixamp(user.id, s, room, { server: b.server ? String(b.server) : undefined, tracks })) });
  } catch (e) {
    return errorResponse(e);
  }
}
