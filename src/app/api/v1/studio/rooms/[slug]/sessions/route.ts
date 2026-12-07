import { errorResponse, sessionView, sessionsOfRoom } from "@/lib/studio/core";
import { json, ownedRoom, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** Owner: the room's sessions, newest first, each with its tracks and signed download links. */
export async function GET(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const { room } = await ownedRoom(req, slug);
    const sessions = await sessionsOfRoom(room);
    return json({ room: room.slug, sessions: await Promise.all(sessions.map((s) => sessionView(s, room, { links: true }))) });
  } catch (e) {
    return errorResponse(e);
  }
}
