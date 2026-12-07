import QRCode from "qrcode";
import { TtlLru } from "./lru";

/**
 * Share-to-listen kit: one public page per show with a button for each app a
 * listener might use, and a QR code that points back at that page, so a
 * sticker or a slide only ever needs one code.
 *
 * What we know about a show is its feed. Apple is the one directory with a free
 * public lookup (the iTunes Search API), and a result is only trusted when its
 * feedUrl is this show's feed: a title match alone would send people to a
 * different show with the same name. Overcast and Pocket Casts both open an
 * Apple id directly, and subscribe to a raw feed when there is none. Spotify
 * and YouTube have no keyless lookup, so those buttons are honest searches.
 */

export const SITE = "https://p0dcasters.com";

export function sharePageUrl(slug: string): string {
  return `${SITE}/podcast/${encodeURIComponent(slug)}/share`;
}

/** A feed URL reduced to what identifies it: no scheme, no www, no trailing slash, lower-case host. */
export function normFeed(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const u = new URL(url.trim());
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    return `${host}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return url.trim().toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/\/+$/, "");
  }
}

export type AppLink = {
  id: "apple" | "spotify" | "youtube" | "overcast" | "pocketcasts" | "rss";
  label: string;
  href: string;
  /** "direct" opens this show; "search" opens the app's search for its title. */
  kind: "direct" | "search";
};

export function appLinks(show: { title: string; feedUrl: string; appleId?: number | null }): AppLink[] {
  const q = encodeURIComponent(show.title);
  const id = show.appleId && Number.isFinite(show.appleId) ? Math.trunc(show.appleId) : null;
  const bare = show.feedUrl.replace(/^https?:\/\//i, "");
  return [
    id
      ? { id: "apple", label: "Apple Podcasts", href: `https://podcasts.apple.com/podcast/id${id}`, kind: "direct" }
      : { id: "apple", label: "Apple Podcasts", href: `https://podcasts.apple.com/us/search?term=${q}`, kind: "search" },
    { id: "spotify", label: "Spotify", href: `https://open.spotify.com/search/${q}/podcastAndEpisodes`, kind: "search" },
    { id: "youtube", label: "YouTube", href: `https://www.youtube.com/results?search_query=${encodeURIComponent(`${show.title} podcast`)}`, kind: "search" },
    id
      ? { id: "overcast", label: "Overcast", href: `https://overcast.fm/itunes${id}`, kind: "direct" }
      : { id: "overcast", label: "Overcast", href: `overcast://x-callback-url/add?url=${encodeURIComponent(show.feedUrl)}`, kind: "direct" },
    id
      ? { id: "pocketcasts", label: "Pocket Casts", href: `https://pca.st/itunes/${id}`, kind: "direct" }
      : { id: "pocketcasts", label: "Pocket Casts", href: `pktc://subscribe/${bare}`, kind: "direct" },
    { id: "rss", label: "RSS (any app)", href: show.feedUrl, kind: "direct" },
  ];
}

type ItunesResult = { collectionId?: number; trackId?: number; feedUrl?: string; collectionName?: string };

/** Pick the result whose feed is this show's feed. Exported for the tests. */
export function matchApple(results: ItunesResult[], feedUrl: string): number | null {
  const want = normFeed(feedUrl);
  if (!want) return null;
  for (const r of results) {
    if (r.feedUrl && normFeed(r.feedUrl) === want) return Number(r.collectionId ?? r.trackId) || null;
  }
  return null;
}

const appleCache = new TtlLru<string, number | null>({ maxEntries: 5000, ttlMs: 24 * 3600 * 1000 });

/** The show's Apple Podcasts id, or null. Never throws; a slow or failed lookup is null. */
export async function findAppleId(title: string, feedUrl: string): Promise<number | null> {
  const key = normFeed(feedUrl);
  if (!key || !title.trim()) return null;
  const hit = appleCache.get(key);
  if (hit !== undefined) return hit;
  let id: number | null = null;
  let ok = false;
  try {
    const url = `https://itunes.apple.com/search?media=podcast&entity=podcast&limit=25&term=${encodeURIComponent(title.slice(0, 120))}`;
    const res = await fetch(url, {
      headers: { "user-agent": "p0dcasters/1.0 (+https://p0dcasters.com)" },
      signal: AbortSignal.timeout(3500),
      next: { revalidate: 86400 },
    });
    if (res.ok) {
      const body = (await res.json()) as { results?: ItunesResult[] };
      id = matchApple(body.results ?? [], feedUrl);
      ok = true;
    }
  } catch {
    /* null below */
  }
  // A miss is remembered for a day; a failed request only for ten minutes.
  appleCache.set(key, id, ok ? undefined : 10 * 60 * 1000);
  return id;
}

/** The QR code for a URL, as an SVG string. Dark modules on white, with a quiet zone. */
export async function qrSvg(url: string): Promise<string> {
  return QRCode.toString(url, { type: "svg", margin: 2, errorCorrectionLevel: "M", color: { dark: "#000000", light: "#ffffff" } });
}

/** Sticker sizes for the printable sheet: columns per row and stickers per page. */
export const STICKER_SIZES = {
  small: { label: "Small (about 1.5 in)", cols: 4, count: 20 },
  medium: { label: "Medium (about 2 in)", cols: 3, count: 12 },
  large: { label: "Large (about 3 in)", cols: 2, count: 6 },
} as const;
export type StickerSize = keyof typeof STICKER_SIZES;

export function stickerSize(v: unknown): StickerSize {
  return v === "small" || v === "large" ? v : "medium";
}
