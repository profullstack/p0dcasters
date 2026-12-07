import type { Metadata } from "next";
import Link from "next/link";
import SubmitForm from "@/components/SubmitForm";
import Steps from "./Steps";

export const revalidate = 86400;

export const metadata: Metadata = {
  title: "Add a show",
  description:
    "Add a podcast to p0dcasters, on any host: paste the site or feed URL, it is read and checked at once, and a person lists it after a look.",
  alternates: { canonical: "/submit" },
};

/**
 * The share target too: the manifest sends a shared link here as ?url=, so
 * "share to p0dcasters" from a podcast's site on a phone lands with the box
 * filled in.
 *
 * One address goes to the guided add (Website, Check, Review, Badge, Live): a
 * GET form to /submit/check, which reads the feed and stores nothing, so it
 * works with JavaScript off and the check is a URL somebody can reload. A
 * list, an OPML file, or anything sent back with an error stays in the paste
 * box below, which posts to /api/submit exactly as before.
 */
export default async function Submit({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const p = await searchParams;
  const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");
  // A shared page arrives as url= or, from apps that only fill text=, inside
  // the text; take whichever carries a link.
  const shared = str(p.url) || (str(p.text).match(/https?:\/\/\S+/)?.[0] ?? "");
  const error = str(p.error);
  const many = /[\s,]/.test(shared.trim());
  const guided = many || error ? "" : shared.trim();
  return (
    <div className="wrap narrow">
      <div className="auth guided-top">
        <h1>Add a show</h1>
        <p className="muted">
          Paste the podcast&rsquo;s site or its feed. The feed is found from the page and checked
          against the <Link href="/about">rules</Link> right now, so you see at once whether it can
          be listed; a person then looks at it before it goes live, usually the same day, and
          we email you the moment it is. No account needed.
        </p>
        <Steps current="website" />
        <form className="guided-form" action="/submit/check" method="get">
          <label htmlFor="guided-url">Step 1: the show&rsquo;s website or its feed</label>
          <input
            id="guided-url"
            type="text"
            name="url"
            inputMode="url"
            autoComplete="url"
            defaultValue={guided}
            placeholder="https://example.com or https://example.com/feed.xml"
            required
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
          />
          <button className="btn primary wide" type="submit">
            Check it
          </button>
        </form>
      </div>

      <h2 className="sec guided-more">Several at once, or an OPML file</h2>
      <SubmitForm initial={guided ? "" : shared} error={error} errorUrl={str(p.url) && error ? str(p.url) : ""} />
    </div>
  );
}
