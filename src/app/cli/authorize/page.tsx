import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { currentUser } from "@/lib/auth/session";
import { OOB, cleanLabel, validChallenge, validRedirect } from "@/lib/studio/cli-login";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Sign in the p0d CLI", robots: { index: false } };

type SP = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/** The consent page `p0d login` opens. See lib/studio/cli-login.ts. */
export default async function CliAuthorize({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const code = one(sp.code);
  if (code && one(sp.done) === "1") {
    return (
      <div className="wrap">
        <section className="prose">
          <h1>Paste this into your terminal</h1>
          <pre>
            <code>{code}</code>
          </pre>
          <p>It works once, for two minutes, and only with the terminal that asked for it.</p>
        </section>
      </div>
    );
  }

  const redirectUri = validRedirect(one(sp.redirect_uri));
  const challenge = one(sp.code_challenge);
  const method = one(sp.code_challenge_method) || "S256";
  const state = one(sp.state).slice(0, 200);
  if (!redirectUri || !validChallenge(challenge) || method !== "S256") {
    return (
      <div className="wrap">
        <section className="prose">
          <h1>That sign-in link is broken</h1>
          <p>
            Run <code>p0d login</code> again. It needs a loopback <code>redirect_uri</code> (or <code>oob</code>) and an S256{" "}
            <code>code_challenge</code>.
          </p>
        </section>
      </div>
    );
  }

  const user = await currentUser();
  if (!user) {
    const here = `/cli/authorize?${new URLSearchParams({
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      client_name: one(sp.client_name),
    })}`;
    redirect(`/login?next=${encodeURIComponent(here)}`);
  }

  const label = cleanLabel(one(sp.client_name));
  return (
    <div className="wrap">
      <section className="prose">
        <h1>Sign in the p0d CLI?</h1>
        <p>
          <strong>{label}</strong> wants a personal Studio key for <strong>{user.email}</strong>. It can list your rooms and
          recordings, connect nixamp and PairUX, publish and go live, as you. Revoke it any time under Studio keys on{" "}
          <a href="/studio">/studio</a>.
        </p>
        <p>
          {redirectUri === OOB
            ? "You will get a one-time code to paste back into the terminal."
            : `Your browser will hand the answer to the terminal on ${new URL(redirectUri).host}.`}
        </p>
        <form method="post" action="/api/v1/cli/authorize" style={{ display: "flex", gap: 12 }}>
          <input type="hidden" name="redirect_uri" value={redirectUri} />
          <input type="hidden" name="code_challenge" value={challenge} />
          <input type="hidden" name="state" value={state} />
          <input type="hidden" name="client_name" value={one(sp.client_name)} />
          <button type="submit" name="decision" value="allow" className="btn">
            Allow
          </button>
          <button type="submit" name="decision" value="deny" className="btn ghost">
            Deny
          </button>
        </form>
      </section>
    </div>
  );
}
