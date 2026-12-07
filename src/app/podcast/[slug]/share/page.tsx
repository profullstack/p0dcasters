import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import Art from "@/components/Art";
import ShareButton from "@/components/ShareButton";
import { showBySlug } from "@/lib/queries";
import { clamp, safeImage } from "@/lib/format";
import { appLinks, findAppleId, qrSvg, sharePageUrl } from "@/lib/share-kit";
import "../../../share-kit.css";

export const revalidate = 3600;

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const p = await showBySlug(slug);
  if (!p) return { title: "Not found" };
  const art = safeImage(p.image_url);
  return {
    title: `Listen to ${p.title}`,
    description: clamp(`Open ${p.title} in Apple Podcasts, Spotify, YouTube, Overcast, Pocket Casts or any app with RSS.`, 160),
    alternates: { canonical: `/podcast/${p.slug}/share` },
    openGraph: { type: "website", title: `Listen to ${p.title}`, images: art ? [{ url: art }] : undefined },
    twitter: { card: "summary" },
  };
}

/**
 * The share-to-listen page: the one link (and QR code) a show hands out. It
 * opens the show in whichever app the listener already uses. Free for every
 * show; the printable sticker sheet is on the paid Studio plans.
 */
export default async function SharePage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const p = await showBySlug(slug);
  if (!p) notFound();
  const url = sharePageUrl(p.slug);
  const appleId = await findAppleId(p.title, p.feed_url);
  const links = appLinks({ title: p.title, feedUrl: p.feed_url, appleId });
  const qr = await qrSvg(url);
  const enc = encodeURIComponent(p.slug);

  return (
    <div className="wrap share-kit">
      <section className="share-card squircle">
        <Art className="share-art" src={safeImage(p.image_url)} title={p.title} size={240} />
        <h1>{p.title}</h1>
        {p.author ? <p className="muted share-by">{p.author}</p> : null}
        <p className="share-lede">Pick your app:</p>
        <ul className="share-apps">
          {links.map((l) => (
            <li key={l.id}>
              <a className={`btn share-app share-${l.id}`} href={l.href} rel="noopener nofollow">
                <span>{l.label}</span>
                {l.kind === "search" ? <small className="muted"> search</small> : null}
              </a>
            </li>
          ))}
          <li>
            <Link className="btn primary share-app" href={`/podcast/${enc}`}>
              Listen here on p0dcasters
            </Link>
          </li>
        </ul>
        <p className="muted share-note">
          Apple, Overcast and Pocket Casts open the show directly when Apple lists it. Spotify and YouTube open a search
          for the title. The RSS link works in every other podcast app.
        </p>
      </section>

      <section className="share-qr-block">
        <h2 className="sec">Scan to listen</h2>
        {/* The SVG is generated here from this page's own URL, never from input. */}
        <div className="share-qr" role="img" aria-label={`QR code for ${url}`} dangerouslySetInnerHTML={{ __html: qr }} />
        <p className="feedurl">{url}</p>
        <div className="actions">
          <ShareButton url={url} title={`Listen to ${p.title}`} text={clamp(p.description, 140)} />
          <a className="btn" href={`/podcast/${enc}/share/qr.svg`} download={`${p.slug}-qr.svg`}>
            Download QR (SVG)
          </a>
          <Link className="btn" href={`/podcast/${enc}/share/stickers`}>
            Print a sticker sheet
          </Link>
          <Link className="btn" href={`/tools/show-notes-preview?show=${enc}`}>
            Preview show notes
          </Link>
        </div>
        <p className="muted">
          Put the code on a sticker, a slide, a mug or a flyer. It always points here, so the code keeps working when you
          change hosts.
        </p>
      </section>
    </div>
  );
}
