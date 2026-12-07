import { StudioError, errorResponse } from "@/lib/studio/core";
import { liveChunk } from "@/lib/studio/outlets";
import { json, ownedRoom, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** One second or so of opus; a generous cap keeps a runaway client from pushing video through here. */
const MAX_CHUNK = 2 * 1024 * 1024;

/** Owner: the next MediaRecorder chunk of the room mix, relayed to their nixamp server. */
export async function POST(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { user, room } = await ownedRoom(req, (await params).slug);
    const data = new Uint8Array(await req.arrayBuffer());
    if (!data.byteLength) throw new StudioError(400, "empty", "Empty chunk.");
    if (data.byteLength > MAX_CHUNK) throw new StudioError(413, "too_large", "Chunk too large.");
    await liveChunk(user.id, room, data, req.headers.get("content-type") || "audio/webm");
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
