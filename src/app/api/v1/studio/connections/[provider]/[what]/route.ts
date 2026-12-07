import { StudioError, errorResponse } from "@/lib/studio/core";
import { providerOr404 } from "@/lib/studio/connect";
import { nixampServers, pairuxChannels, pairuxRecordings } from "@/lib/studio/outlets";
import { json, requireUser, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/**
 * Read through a linked account:
 *   /connections/nixamp/servers     where Studio can publish or go live
 *   /connections/pairux/channels    channels you may go live on
 *   /connections/pairux/recordings  PairUX's own recordings, with playback links
 */
export async function GET(req: Request, ctx: Params<{ provider: string; what: string }>) {
  try {
    const user = await requireUser(req);
    const { provider, what } = await ctx.params;
    const p = providerOr404(provider);
    if (p.id === "nixamp" && what === "servers") return json({ servers: (await nixampServers(user.id)).map(({ id, name }) => ({ id, name })) });
    if (p.id === "pairux" && what === "channels") return json({ channels: await pairuxChannels(user.id) });
    if (p.id === "pairux" && what === "recordings") return json({ recordings: await pairuxRecordings(user.id) });
    throw new StudioError(404, "not_found", "Try nixamp/servers, pairux/channels or pairux/recordings.");
  } catch (e) {
    return errorResponse(e);
  }
}
