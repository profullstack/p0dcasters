import type { Metadata } from "next";
import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { normalizeUrl } from "@profullstack/submit-feed";
import { checkSubmission, clientIpFromHeader } from "@/lib/submit";
import type { Check } from "@/lib/submit";
import { currentUser } from "@/lib/auth/session";
import { CHECK_HOURLY, makeLimiter } from "@/lib/guided";
import { clamp, languageName, normalizeLang, titleCase } from "@/lib/format";
import ShareButton from "@/components/ShareButton";
import ShareRow from "@/components/ShareRow";
import Steps from "../Steps";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export const metadata: Metadata = {
  title: "Check a show before adding it",
  robots: { index: false, follow: false },
};

const allow = makeLimiter(CHECK_HOURLY);

/**
 * Steps two and three of the guided add: what the directory makes of the
 * address, then the show it would list, with the add button under it.
 *
 * Nothing is stored here. The button posts the ordinary /api/submit form (with
 * then=live), so every rule, the email requirement, the hourly budget and the
 * review queue still apply, and the answer lands on the live step.
 */
export default async function CheckPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const p = await searchParams;
  const typed = (typeof p.url === "string" ? p.url : "").trim();
  if (!typed) redirect("/submit");
  const input = normalizeUrl(/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : `https://${typed}`);

  const h = await headers();
  const verdict = allow(clientIpFromHeader((n) => h.get(n)) ?? "unknown");
  if (!verdict.ok) {
    return (
      <Frame current="check">
        <p className="auth-error">
          That is a lot of checks from here in one hour. Try again in {Math.ceil(verdict.retryAfterSeconds / 60)}{" "}
          minutes, or paste the addresses into the list on the <Link href="/submit">submit page</Link>.
        </p>
      </Frame>
    );
  }

  let result: Check;
  if (!input) {
    result = { ok: false, error: "invalid-url", message: "That does not look like a web address." };
  } else {
    result = await checkSubmission(input).catch(
      (): Check => ({ ok: false, error: "fetch-failed", message: "The feed could not be read. Try again in a moment." }),
    );
  }

  if (!result.ok) {
    return (
      <Frame current="check">
        <section className="guided-panel" aria-labelledby="check-h">
          <h2 id="check-h" className="sec">Check</h2>
          <p className="auth-error">
            {result.message} Check the address, or paste the feed URL itself.
          </p>
          <RetryForm value={typed} />
        </section>
      </Frame>
    );
  }

  // Already in the directory: nothing to add, so straight to the live step.
  if (result.existing) {
    const page = `https://p0dcasters.com/podcast/${encodeURIComponent(result.existing.slug)}`;
    return (
      <Frame current="live" heading="Already listed">
        <section className="guided-panel" aria-labelledby="live-h">
          <h2 id="live-h" className="sec">Live</h2>
          <p>
            <strong>{result.existing.title}</strong> is already in the directory at{" "}
            <Link href={`/podcast/${encodeURIComponent(result.existing.slug)}`}>{page}</Link>.
          </p>
          <div className="actions">
            <Link className="btn" href={`/podcast/${encodeURIComponent(result.existing.slug)}`}>
              Open the page
            </Link>
            <ShareButton url={page} title={result.existing.title} text={`${result.existing.title}, found on p0dcasters.com`} />
          </div>
          <ShareRow url={page} title={result.existing.title} />
        </section>
      </Frame>
    );
  }

  const { preview: f, queued } = result;
  const user = await currentUser();
  const lang = normalizeLang(f.language ?? "");

  return (
    <Frame current="review">
      <section className="guided-panel" aria-labelledby="check-h">
        <h2 id="check-h" className="sec">Check</h2>
        <ul className="guided-checks">
          <li>
            Feed found: <code>{f.feedUrl}</code>
          </li>
          <li>Not in the directory yet.</li>
          <li>
            {f.episodes} {f.episodes === 1 ? "episode" : "episodes"} with audio
            {f.newest ? `, newest ${f.newest.slice(0, 10)}` : ""}: inside the 90-day window.
          </li>
        </ul>
        {f.latest.length > 0 && (
          <>
            <p className="muted small">Latest in the feed</p>
            <ul className="guided-preview">
              {f.latest.map((e, i) => (
                <li key={`${e.link ?? e.title}-${i}`}>
                  {e.link ? (
                    <a href={e.link} rel="noopener nofollow ugc" target="_blank">
                      {e.title || "Untitled"}
                    </a>
                  ) : (
                    e.title || "Untitled"
                  )}
                  {e.published ? <span className="muted"> · {e.published.slice(0, 10)}</span> : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </section>

      <section className="guided-panel" aria-labelledby="review-h">
        <h2 id="review-h" className="sec">Review</h2>
        <dl className="guided-review">
          <dt>Title</dt>
          <dd>{f.title}</dd>
          {f.author && (
            <>
              <dt>Host</dt>
              <dd>{f.author}</dd>
            </>
          )}
          {f.description && (
            <>
              <dt>Description</dt>
              <dd>{clamp(f.description, 400)}</dd>
            </>
          )}
          {f.categories.length > 0 && (
            <>
              <dt>Categories</dt>
              <dd>{f.categories.map(titleCase).join(", ")}</dd>
            </>
          )}
          {lang && (
            <>
              <dt>Language</dt>
              <dd>{languageName(lang)}</dd>
            </>
          )}
          {f.link && (
            <>
              <dt>Website</dt>
              <dd>
                <code>{f.link}</code>
              </dd>
            </>
          )}
        </dl>
        <p className="muted small">
          The title, description and episodes are read from the feed itself, so to change them, change the
          feed; the directory picks it up on its next read.
        </p>

        {queued ? (
          <p className="auth-note">
            This show is already waiting for review. It needs nothing more from you: a person lists it after a
            look, usually the same day, and the address given with it gets an email.
          </p>
        ) : (
          <form className="guided-form" action="/api/submit" method="post">
            <input type="hidden" name="input" value={f.feedUrl} />
            <input type="hidden" name="then" value="live" />
            <label htmlFor="guided-email">Your email, so we can tell you when it is listed</label>
            <input
              id="guided-email"
              type="email"
              name="email"
              autoComplete="email"
              required={!user}
              defaultValue={user?.email ?? ""}
              placeholder="you@example.com"
            />
            <button className="btn primary wide" type="submit">
              Add it to the directory
            </button>
            <p className="muted small">
              A person looks at every show before it goes live, usually the same day.{" "}
              <Link href={`/submit?url=${encodeURIComponent(typed)}`}>Use a different address</Link>.
            </p>
          </form>
        )}
      </section>
    </Frame>
  );
}

function Frame({ current, heading = "Add a show", children }: { current: string; heading?: string; children: React.ReactNode }) {
  return (
    <div className="wrap narrow">
      <div className="auth guided-top">
        <h1>{heading}</h1>
        <Steps current={current} />
        {children}
      </div>
    </div>
  );
}

/** Step one again, with what they typed still in it. */
function RetryForm({ value }: { value: string }) {
  return (
    <form className="guided-form" action="/submit/check" method="get">
      <label htmlFor="guided-url">Website or feed address</label>
      <input
        id="guided-url"
        type="text"
        name="url"
        inputMode="url"
        defaultValue={value}
        required
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
      />
      <button className="btn primary wide" type="submit">
        Check again
      </button>
    </form>
  );
}
