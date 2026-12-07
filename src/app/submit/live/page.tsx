import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { after } from "next/server";
import { batchRows, drainBatch, recoverBatch } from "@/lib/submit";
import { liveState } from "@/lib/guided";
import ShareButton from "@/components/ShareButton";
import ShareRow from "@/components/ShareRow";
import Steps from "../Steps";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Your show",
  robots: { index: false, follow: false },
};

/**
 * The last steps of the guided add, for a one-show submission.
 *
 * Honest about review: a show waiting for a person is "Queued for review" and
 * gets no share row, because its page does not exist yet. Once a reviewer
 * lists it, this same address shows the live page, the copy/share button and
 * one plain share link per network. The batch id is the same token the
 * /submissions/<id> status page already uses, and this page shows no more than
 * that one does.
 */
export default async function LivePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const p = await searchParams;
  const id = typeof p.id === "string" ? p.id : "";
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) notFound();
  const rows = await batchRows(id);
  if (rows.length === 0) notFound();
  // A list belongs on the status page, which shows every row.
  if (rows.length !== 1) redirect(`/submissions/${encodeURIComponent(id)}`);

  const row = rows[0];
  const state = liveState(row);

  if (state.kind === "reading") {
    if (await recoverBatch(id)) after(async () => { await drainBatch(id); });
    return (
      <Frame current="check" heading="Reading the feed">
        <meta httpEquiv="refresh" content="4" />
        <p className="muted">
          Still reading <code>{row.input}</code>. This page refreshes on its own.
        </p>
      </Frame>
    );
  }

  if (state.kind === "declined") {
    return (
      <Frame current="review" heading="Not listed">
        <p>
          <code>{row.input}</code> was not listed{state.message ? `: ${state.message}` : "."}
        </p>
        <p className="muted small">
          It can be submitted again once the feed is fixed. <Link href="/submit">Back to the submit page</Link>.
        </p>
      </Frame>
    );
  }

  if (state.kind === "queued") {
    return (
      <Frame current="review" heading="Queued for review">
        <section className="guided-panel" aria-labelledby="review-h">
          <h2 id="review-h" className="sec">Review</h2>
          <p>
            <strong>{state.title || row.input}</strong> was read and passed the checks. A person looks at it
            before it goes live, usually the same day, and the address you gave gets an email the moment it
            is listed.
          </p>
          <p className="muted">
            Its page and the share links appear here once it is listed, so this address is worth keeping.
          </p>
        </section>
        <Badge />
        <p className="muted small">
          Got another? <Link href="/submit">Add the next one</Link>.
        </p>
      </Frame>
    );
  }

  const path = `/podcast/${encodeURIComponent(state.slug)}`;
  const page = `https://p0dcasters.com${path}`;
  const title = state.title || state.slug;
  return (
    <Frame current="live" heading={state.existing ? "Already listed" : "Listed on p0dcasters"}>
      <section className="guided-panel" aria-labelledby="live-h">
        <h2 id="live-h" className="sec">Live</h2>
        <p>
          <strong>{title}</strong> is listed at <Link href={path}>{page}</Link>. New episodes show up there as
          the feed is read.
        </p>
        <div className="actions">
          <Link className="btn primary" href={path}>
            Open the page
          </Link>
          <ShareButton url={page} title={title} text={`${title}, found on p0dcasters.com`} />
        </div>
        <ShareRow url={page} title={title} />
      </section>
      <Badge />
      <p className="muted small">
        Got another? <Link href="/submit">Add the next one</Link>.
      </p>
    </Frame>
  );
}

/**
 * The optional badge. p0dcasters has no badge of its own; a listed show is
 * passed along to rssamp.com, whose topic webrings each carry the footer row
 * a member pastes. That existing snippet is the badge, nothing new.
 */
function Badge() {
  return (
    <section className="guided-panel" aria-labelledby="badge-h">
      <h2 id="badge-h" className="sec">Badge (optional)</h2>
      <p className="muted">
        Nothing to paste here. Listed shows are also passed along to{" "}
        <a href="https://rssamp.com/ring">rssamp.com</a>, where each topic&rsquo;s webring has a footer row
        you can put on your site to send listeners round the ring.
      </p>
    </section>
  );
}

function Frame({ current, heading, children }: { current: string; heading: string; children: React.ReactNode }) {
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
