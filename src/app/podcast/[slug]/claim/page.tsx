import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { count } from "@/lib/db";
import { currentUser } from "@/lib/auth/session";
import { now } from "@/lib/auth/crypto";
import { showBySlug } from "@/lib/queries";
import { dnsNames, latestClaim, ownership, siteProofBlocked } from "@/lib/conversions/claims";
import { listingEdits } from "@/lib/conversions/listing";
import { dayStart, OFFER, ordersFor, salesOn, type PlacementOrder } from "@/lib/conversions/placements";
import { siteUrl, WELL_KNOWN } from "@/lib/conversions/proof";
import { BuyFeatured, ClaimSteps, ListingForm } from "@/components/ClaimPanels";
import { SponsoredCard } from "@/components/Sponsored";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const p = await showBySlug((await params).slug);
  return { title: p ? `Claim ${p.title}` : "Not found", robots: { index: false, follow: false } };
}

const date = (s: number) => new Date(s * 1000).toLocaleDateString("en-US", { dateStyle: "medium", timeZone: "UTC" });

function orderLine(o: PlacementOrder): string {
  const from = o.start_day === null ? "" : date(dayStart(o.start_day));
  switch (o.status) {
    case "held":
      return `Waiting for payment. The week from ${from} is held for you until the checkout closes.`;
    case "paid":
      return "Paid. We are finding a free week, and will mark it for a refund if there is none within a day.";
    case "scheduled":
      return `Paid. Starts ${from} (UTC).`;
    case "active":
      return o.started_at ? `Running since ${date(o.started_at)}. Ends ${date(dayStart(o.start_day! + OFFER.days))} (UTC).` : `Starting today.`;
    case "completed":
      return `Ran from ${date(o.started_at!)} to ${date(o.ended_at!)} (UTC).`;
    case "refund_due":
      return `Could not be delivered (${o.reason}). Your refund is with our staff.`;
    case "refunded":
      return "Refunded.";
    default:
      return o.status;
  }
}

/** Claim a show, then look after it: one page for the person whose show it is. */
export default async function ClaimPage({ params, searchParams }: { params: Promise<{ slug: string }>; searchParams: Promise<{ paid?: string }> }) {
  const { slug } = await params;
  const p = await showBySlug(slug);
  if (!p) notFound();
  const [user, own, { paid }] = await Promise.all([currentUser(), ownership(p), searchParams]);
  const here = `/podcast/${encodeURIComponent(p.slug)}/claim`;
  const mine = user !== null && (own.state === "verified" || own.state === "lapsed") && own.userId === user.id;
  const verified = mine && own.state === "verified";

  const top = (
    <>
      <p className="muted" style={{ margin: "26px 0 6px", fontSize: 13.5 }}>
        <Link href={`/podcast/${encodeURIComponent(p.slug)}`}>{p.title}</Link> · {verified ? "your show" : "claim"}
      </p>
      <h1 style={{ fontSize: 31, margin: "0 0 6px", letterSpacing: "-0.02em" }}>{verified ? p.title : `Is ${p.title} your podcast?`}</h1>
    </>
  );

  if (!user) {
    return (
      <div className="wrap">
        {top}
        <section className="panel">
          <h2>Claim it free</h2>
          <p>Sign in, publish a code only the show&apos;s owner could, and you can correct this listing and see its numbers here.</p>
          <a className="btn primary" href={`/login?next=${encodeURIComponent(here)}`}>Sign in to claim</a>
        </section>
      </div>
    );
  }

  if (!verified) {
    const [blocked, last] = await Promise.all([siteProofBlocked(p), latestClaim(p.slug, user.id)]);
    const site = siteUrl(p);
    return (
      <div className="wrap">
        {top}
        {mine && <p>This show&apos;s feed or site changed since you claimed it, so it needs proving once more.</p>}
        {own.state !== "none" && own.userId !== user.id && <p className="muted">Someone already holds this show. If it is yours, prove it here and our staff will look at both claims.</p>}
        <ClaimSteps
          slug={p.slug}
          blocked={blocked}
          dnsName={dnsNames(p)[0]}
          fileUrl={site ? new URL(WELL_KNOWN, site).toString() : ""}
          feedUrl={p.feed_url}
          pending={Boolean(last && !last.used_at && Number(last.expires_at) > now())}
        />
      </div>
    );
  }

  const [edits, orders, followers] = await Promise.all([listingEdits(p.slug), ordersFor(p.slug, user.id), count("SELECT COUNT(*) AS n FROM follows WHERE slug = ?", [p.slug])]);
  const live = orders.some((o) => ["paid", "scheduled", "active"].includes(o.status));
  return (
    <div className="wrap">
      {top}
      <p className="muted">Claimed and verified {date(own.state === "verified" ? own.at : now())}.</p>
      {paid && !live && <p role="status">Thank you. The placement is booked as soon as CoinPay confirms the payment, which can take a few minutes.</p>}

      <section className="panel">
        <h2>Numbers</h2>
        <dl className="profile-identity">
          <div><dt>Followers on p0dcasters</dt><dd>{followers.toLocaleString()}</dd></div>
          <div><dt>Page views</dt><dd>Not available</dd></div>
          <div><dt>Plays</dt><dd>Not available</dd></div>
        </dl>
        <p className="muted small">Only what we count ourselves. We do not record views or plays for each show.</p>
      </section>

      <ListingForm
        slug={p.slug}
        fields={[
          { name: "description", label: "Description", value: p.description ?? "", edited: "description" in edits },
          { name: "author", label: "Author", value: p.author ?? "", edited: "author" in edits },
          { name: "category", label: "Subject", value: p.category ?? "", edited: "category" in edits },
          { name: "language", label: "Language", value: p.language ?? "", edited: "language" in edits },
        ]}
      />

      <section className="panel">
        <h2>{OFFER.name}</h2>
        <p>
          Your show in the sponsored row on the <Link href="/podcasts">Podcasts</Link> page for {OFFER.days} days, at most {OFFER.slotsPerDay} shows a day, always
          marked Sponsored. It does not change where the show ranks anywhere else, and we do not promise any number of visitors.
        </p>
        <p className="muted small">This is how it looks:</p>
        <div style={{ maxWidth: 360, margin: "0 0 16px" }}>
          <SponsoredCard p={p} />
        </div>
        {orders.length > 0 && (
          <ul>
            {orders.map((o) => (
              <li key={o.id}>{orderLine(o)}</li>
            ))}
          </ul>
        )}
        {live ? null : salesOn() ? (
          <>
            <p>Starts on the first free day after you pay. If we cannot run it, you get your money back.</p>
            <BuyFeatured slug={p.slug} label={`Buy for $${OFFER.priceCents / 100}`} />
          </>
        ) : (
          <p className="muted">Not on sale yet.</p>
        )}
      </section>

      <p>
        <Link href={`/podcast/${encodeURIComponent(p.slug)}/profile`}>Edit your podcaster profile</Link>
      </p>
    </div>
  );
}
