import { studioUser } from "@/lib/studio/auth";
import { errorResponse, join, ownerPlan, publicRoom } from "@/lib/studio/core";
import { iceServers } from "@/lib/studio/ice";
import { body, json, participantToken, roomOr404, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** Join with { name }; the owner signed in joins as host. Returns the participant token. */
export async function POST(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const room = await roomOr404(slug);
    const user = await studioUser(req);
    const b = await body<{ name?: string }>(req);
    const r = await join(room, { name: b.name, token: participantToken(req), userId: user?.id ?? null });
    const plan = await ownerPlan(room);
    return json({ ...r, room: publicRoom(room, plan), iceServers: iceServers() });
  } catch (e) {
    return errorResponse(e);
  }
}
