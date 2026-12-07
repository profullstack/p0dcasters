import { StudioError } from "@/lib/studio/core";
import { redeemCode } from "@/lib/studio/cli-login";

export const dynamic = "force-dynamic";

const H = { "cache-control": "no-store" };

/**
 * Token endpoint for `p0d login` (OAuth 2.1, PKCE, public client):
 *   grant_type=authorization_code, code, code_verifier, redirect_uri
 * as form or JSON. The answer carries a personal Studio key as access_token (token_type Bearer).
 */
export async function POST(req: Request) {
  let p: Record<string, unknown> = {};
  const type = req.headers.get("content-type") ?? "";
  try {
    p = type.includes("application/json") ? ((await req.json()) as Record<string, unknown>) : Object.fromEntries((await req.formData()).entries());
  } catch {
    return Response.json({ error: "invalid_request" }, { status: 400, headers: H });
  }
  if (p.grant_type !== "authorization_code") return Response.json({ error: "unsupported_grant_type" }, { status: 400, headers: H });
  try {
    const key = await redeemCode(p.code, p.code_verifier, p.redirect_uri);
    return Response.json({ access_token: key, token_type: "Bearer", scope: "studio" }, { headers: H });
  } catch (e) {
    const msg = e instanceof StudioError ? e.message : "Try p0d login again.";
    return Response.json({ error: "invalid_grant", error_description: msg }, { status: 400, headers: H });
  }
}
