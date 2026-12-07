import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { currentUser } from "@/lib/auth/session";
import { effectivePlan } from "@/lib/studio/auth";
import { isPaidPlan } from "@/lib/studio/plans";
import { showBySlug } from "@/lib/queries";
import { STICKER_SIZES, qrSvg, sharePageUrl, stickerSize } from "@/lib/share-kit";
import PrintButton from "@/components/share/PrintButton";
import "../../../../share-kit.css";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const p = await showBySlug(slug);
  return {
    title: p ? `QR sticker sheet: ${p.title}` : "Not found",
    robots: { index: false },
  };
}

/**
 * A printable sheet of QR stickers for one show, every code pointing at the
 * show's share page. Part of the paid Studio plans (Solo and Studio), checked
 * with the same effectivePlan() the recorder uses; the share page itself and
 * its single QR code stay free.
 */
export default async function Stickers({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ size?: string }>;
}) {
  const { slug } = await params;
  const { size: rawSize } = await searchParams;
  const p = await showBySlug(slug);
  if (!p) notFound();
  const enc = encodeURIComponent(p.slug);
  const here = `/podcast/${enc}/share/stickers`;

  const user = await currentUser();
  const eff = user ? await effectivePlan(user) : null;
  const allowed = !!eff && isPaidPlan(eff.plan.id);

  if (!allowed) {
    return (
      <div className="wrap narrow share-kit">
        <h1>QR sticker sheet</h1>
        <p>
          A print-ready sheet of QR stickers for <b>{p.title}</b>, each one pointing at the show&apos;s{" "}
          <Link href={`/podcast/${enc}/share`}>share page</Link>. Print on sticker paper at home or send it to a print
          shop.
        </p>
        <p>
          The sticker sheet comes with the paid Studio plans (Solo and Studio), next to the browser recorder.
          {user ? ` You are on ${eff?.plan.name ?? "Free"}.` : ""}
        </p>
        <div className="actions">
          {user ? (
            <Link className="btn primary" href="/studio#plans">
              See the Studio plans
            </Link>
          ) : (
            <>
              <Link className="btn primary" href={`/login?next=${encodeURIComponent(here)}`}>
                Sign in
              </Link>
              <Link className="btn" href="/studio#plans">
                See the Studio plans
              </Link>
            </>
          )}
          <Link className="btn" href={`/podcast/${enc}/share`}>
            Back to the free share page
          </Link>
        </div>
      </div>
    );
  }

  const size = stickerSize(rawSize);
  const spec = STICKER_SIZES[size];
  const url = sharePageUrl(p.slug);
  const qr = await qrSvg(url);

  return (
    <div className="wrap share-kit">
      <div className="sticker-controls">
        <h1>QR sticker sheet</h1>
        <p className="muted">
          {spec.count} stickers for <b>{p.title}</b>, each pointing at {url}. Print at 100% scale (turn off &quot;fit to
          page&quot;) on Letter or A4 sticker paper.
        </p>
        <div className="actions">
          {(Object.keys(STICKER_SIZES) as (keyof typeof STICKER_SIZES)[]).map((k) => (
            <Link key={k} className={`btn${k === size ? " is-current" : ""}`} href={`${here}?size=${k}`} aria-current={k === size ? "true" : undefined}>
              {STICKER_SIZES[k].label}
            </Link>
          ))}
          <PrintButton label="Print the sheet" />
        </div>
      </div>
      <div className={`sticker-sheet sticker-${size}`} style={{ "--cols": spec.cols } as React.CSSProperties}>
        {Array.from({ length: spec.count }, (_, i) => (
          <div className="sticker" key={i}>
            <div className="sticker-qr" dangerouslySetInnerHTML={{ __html: qr }} />
            <div className="sticker-title">{p.title}</div>
            <div className="sticker-cta">Scan to listen</div>
          </div>
        ))}
      </div>
    </div>
  );
}
