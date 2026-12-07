import { StudioError, deleteSession, errorResponse, roomById, sessionById, sessionView } from "@/lib/studio/core";
import { json, requireUser, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** Owner: one session with its tracks and signed download links. */
export async function GET(req: Request, { params }: Params<{ id: string }>) {
  try {
    const { id } = await params;
    const user = await requireUser(req);
    const s = await sessionById(id);
    const room = s ? await roomById(s.room_id) : null;
    if (!s || !room || s.owner_id !== user.id) throw new StudioError(404, "not_found", "No such session.");
    return json({ session: await sessionView(s, room, { links: true }) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Owner: delete a session and its files now, before retention would. */
export async function DELETE(req: Request, { params }: Params<{ id: string }>) {
  try {
    const { id } = await params;
    const user = await requireUser(req);
    if (!(await deleteSession(user, id))) throw new StudioError(404, "not_found", "No such session.");
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
