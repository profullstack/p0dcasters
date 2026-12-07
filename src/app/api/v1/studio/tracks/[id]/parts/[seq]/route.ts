import { MAX_PART_BYTES, StudioError, errorResponse, putPart } from "@/lib/studio/core";
import { json, trackContext, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** One recorded chunk, raw bytes, numbered from 0. Re-sending a number replaces it. */
export async function PUT(req: Request, { params }: Params<{ id: string; seq: string }>) {
  try {
    const { id, seq } = await params;
    const len = Number(req.headers.get("content-length") || 0);
    if (len > MAX_PART_BYTES) throw new StudioError(413, "part_too_big", "Part too large.");
    const { room, participant } = await trackContext(req, id);
    const data = new Uint8Array(await req.arrayBuffer());
    const r = await putPart(room, participant, id, Number(seq), data);
    return json({ ok: true, ...r });
  } catch (e) {
    return errorResponse(e);
  }
}
