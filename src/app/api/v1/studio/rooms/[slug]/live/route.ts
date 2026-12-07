import { errorResponse } from "@/lib/studio/core";
import { isProvider } from "@/lib/studio/connect";
import { liveHeartbeat, liveOf, liveView, startLive, stopLive } from "@/lib/studio/outlets";
import { body, json, ownedRoom, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** Owner: is this room live on nixamp or PairUX right now. */
export async function GET(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { room } = await ownedRoom(req, (await params).slug);
    return json({ live: liveView(await liveOf(room.id)) });
  } catch (e) {
    return errorResponse(e);
  }
}

/**
 * Owner only, with their own linked account:
 *   { action: "start", provider: "nixamp" | "pairux", server?, channel?, title? }
 *   { action: "heartbeat" }   (PairUX drops a host unseen for 90 s; the room page pings every 30 s)
 *   { action: "stop" }
 */
export async function POST(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { user, room } = await ownedRoom(req, (await params).slug);
    const b = await body<{ action?: string; provider?: string; server?: string; channel?: string; title?: string }>(req);
    if (b.action === "start") {
      if (!isProvider(b.provider)) return json({ error: "bad_provider", message: "provider is nixamp or pairux" }, 400);
      const start = await startLive(user.id, room, {
        provider: b.provider,
        server: b.server ? String(b.server) : undefined,
        channel: b.channel ? String(b.channel) : undefined,
        title: b.title ? String(b.title) : undefined,
      });
      return json({ ok: true, live: start }, 201);
    }
    if (b.action === "heartbeat") {
      await liveHeartbeat(user.id, room);
      return json({ ok: true });
    }
    if (b.action === "stop") return json({ ok: await stopLive(user.id, room) });
    return json({ error: "bad_action", message: "action is start, heartbeat or stop" }, 400);
  } catch (e) {
    return errorResponse(e);
  }
}
