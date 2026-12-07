import { NextResponse } from "next/server";
import { siteBase } from "@/lib/studio/core";
import { REF_COOKIE, REF_COOKIE_DAYS, normCode, referrerByCode } from "@/lib/studio/referrals";

export const dynamic = "force-dynamic";

/**
 * A referral link: /studio/ref/<code>. Remembers who sent the visitor for
 * REF_COOKIE_DAYS and lands them on /studio. An unknown code just lands them
 * there with nothing remembered. The first link a visitor opened wins, so a
 * second link cannot take over a referral someone else made.
 */
export async function GET(req: Request, { params }: { params: Promise<{ code: string }> }) {
  const { code: raw } = await params;
  const code = normCode(raw);
  const base = siteBase();
  const res = NextResponse.redirect(`${base}/studio?referred=1`, 303);
  const existing = req.headers.get("cookie")?.includes(`${REF_COOKIE}=`);
  if (code && !existing && (await referrerByCode(code))) {
    res.cookies.set(REF_COOKIE, code, {
      maxAge: REF_COOKIE_DAYS * 86400,
      path: "/",
      sameSite: "lax",
      secure: base.startsWith("https:"),
      httpOnly: true,
    });
  }
  return res;
}
