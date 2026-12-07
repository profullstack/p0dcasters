import { currentUser } from "@/lib/auth/session";
import { OOB, cleanLabel, issueCode, validChallenge, validRedirect } from "@/lib/studio/cli-login";
import { siteBase } from "@/lib/studio/core";

export const dynamic = "force-dynamic";

const go = (location: string) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });

/** The Allow / Deny form on /cli/authorize. Same-origin posts only. */
export async function POST(req: Request) {
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(siteBase()).origin && origin !== new URL(req.url).origin) {
    return new Response("Cross-site request refused.", { status: 403 });
  }
  const form = await req.formData();
  const redirectUri = validRedirect(form.get("redirect_uri"));
  const challenge = form.get("code_challenge");
  const state = String(form.get("state") ?? "").slice(0, 200);
  if (!redirectUri || !validChallenge(challenge)) return new Response("Bad request: run p0d login again.", { status: 400 });
  const user = await currentUser();
  if (!user) return go("/login");

  const back = (params: Record<string, string>) => {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (state) u.searchParams.set("state", state);
    return go(u.toString());
  };
  if (form.get("decision") !== "allow") {
    return redirectUri === OOB ? go("/studio") : back({ error: "access_denied" });
  }
  const code = await issueCode(user.id, challenge, redirectUri, cleanLabel(form.get("client_name")));
  if (redirectUri === OOB) return go(`/cli/authorize?done=1&code=${encodeURIComponent(code)}`);
  return back({ code });
}
