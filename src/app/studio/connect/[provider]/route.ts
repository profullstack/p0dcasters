import { currentUser } from "@/lib/auth/session";
import { safeNext } from "@/lib/auth/next";
import { beginConnect, isProvider } from "@/lib/studio/connect";

export const dynamic = "force-dynamic";

const go = (location: string) => new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });

/**
 * The link the /studio card and `p0d studio connect <provider>` open: sign in
 * first (magic link, passkey or Sign in with CoinPay), then off to the
 * provider's consent screen.
 */
export async function GET(req: Request, ctx: { params: Promise<{ provider: string }> }) {
  const { provider } = await ctx.params;
  if (!isProvider(provider)) return go("/studio?connect=unknown:error");
  const url = new URL(req.url);
  const next = safeNext(url.searchParams.get("next")) || "/studio";
  const user = await currentUser();
  if (!user) {
    const here = `/studio/connect/${provider}${next !== "/studio" ? `?next=${encodeURIComponent(next)}` : ""}`;
    return go(`/login?next=${encodeURIComponent(here)}`);
  }
  try {
    return go(await beginConnect(user, provider, next));
  } catch (e) {
    console.error(`studio connect ${provider}:`, e instanceof Error ? e.message : e);
    return go(`${next}${next.includes("?") ? "&" : "?"}connect=${provider}:unavailable`);
  }
}
