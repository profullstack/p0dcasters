import { completeTrack, errorResponse } from "@/lib/studio/core";
import { body, json, trackContext, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** The browser has sent its last part: { parts, durationMs }. The server assembles the file. */
export async function POST(req: Request, { params }: Params<{ id: string }>) {
  try {
    const { id } = await params;
    const { room, participant } = await trackContext(req, id);
    const b = await body<{ parts?: number; durationMs?: number }>(req);
    return json({ ok: true, ...(await completeTrack(room, participant, id, b)) });
  } catch (e) {
    return errorResponse(e);
  }
}
