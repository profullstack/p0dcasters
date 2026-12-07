import { currentUser } from "@/lib/auth/session";
import { finishConnect, isProvider } from "@/lib/studio/connect";

export const dynamic = "force-dynamic";

const go = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });

/** nixamp / PairUX redirect here with ?code&state (or ?error). */
export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  if (!isProvider(provider)) return go("/studio?connect=unknown:error");
  const p = new URL(req.url).searchParams;
  try {
    const user = await currentUser();
    return go(await finishConnect(user, provider, { state: p.get("state"), code: p.get("code"), error: p.get("error") }));
  } catch (e) {
    console.error(`studio connect ${provider} callback:`, e instanceof Error ? e.message : e);
    return go(`/studio?connect=${provider}:error`);
  }
}
