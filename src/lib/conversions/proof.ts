import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { XMLParser } from "fast-xml-parser";
import { getDomain } from "tldts";
import { registrableDomain } from "@/lib/domain";

/**
 * The pure half of a show claim: the challenge, where it may be published and
 * what counts as finding it. The challenge format is shared with CrawlProof's
 * conversions package (not published, so the few functions are copied here).
 */
export const CLAIM_PREFIX = "profullstack-claim=";
export const CLAIM_TTL_S = 24 * 3600;
export const WELL_KNOWN = "/.well-known/profullstack-claim.txt";
export const TXT_LABEL = "_profullstack-claim";

export const METHODS = ["dns", "site", "feed"] as const;
export type Method = (typeof METHODS)[number];
export const isMethod = (v: unknown): v is Method => METHODS.includes(v as Method);

export const claimHash = (token: string) => createHash("sha256").update(token).digest("hex");

/** The token is shown once and never stored; only its hash is. */
export function newClaimChallenge(nowS: number) {
  const token = randomBytes(24).toString("base64url");
  return { token, hash: claimHash(token), expiresAt: nowS + CLAIM_TTL_S, publish: CLAIM_PREFIX + token };
}

export type ClaimState = { hash: string; expiresAt: number; usedAt: number | null };
/** `found` is the text the proof location returned. `wrong` means a claim code is there, but not this one. */
export function checkClaimProof(found: string[], claim: ClaimState, nowS: number): "ok" | "used" | "expired" | "missing" | "wrong" {
  if (claim.usedAt) return "used";
  if (claim.expiresAt <= nowS) return "expired";
  let any = false;
  for (const t of found)
    for (const m of t.matchAll(/profullstack-claim=([A-Za-z0-9_-]{32})(?![A-Za-z0-9_-])/g)) {
      any = true;
      if (timingSafeEqual(Buffer.from(claimHash(m[1]), "hex"), Buffer.from(claim.hash, "hex"))) return "ok";
    }
  return any ? "wrong" : "missing";
}

// --- what the proof is about ---------------------------------------------------

type Show = { feed_url: string; link: string | null; host: string };

/** The show's own site: its feed's link, else the feed's host. Always https. */
export function siteUrl(p: Show): URL | null {
  for (const raw of [p.link, `https://${p.host}`]) {
    if (!raw) continue;
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      u.protocol = "https:";
      u.username = "";
      u.password = "";
      u.hash = "";
      return u;
    } catch {
      /* not an address; try the next */
    }
  }
  return null;
}

/** Same feed, ignoring what does not change it: scheme, www, case of the host, a trailing slash. */
export function feedKey(feedUrl: string): string {
  try {
    const u = new URL(feedUrl.trim());
    return `${u.host.toLowerCase().replace(/^www\./, "")}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return feedUrl.trim();
  }
}
export const siteKey = (p: Show): string => registrableDomain(siteUrl(p)?.hostname ?? p.host);

/**
 * Places where many people publish under one name. Control of a page there,
 * or of the name, says nothing about one show. The measured hosting platforms
 * (platform_hosts) are added to this by the caller.
 */
const SHARED = new Set([
  "about.me", "amazon.com", "apple.com", "audible.com", "bandcamp.com", "beacons.ai", "behance.net", "bio.link", "bit.ly", "blogger.com",
  "blogspot.com", "buymeacoffee.com", "canva.site", "carrd.co", "castbox.fm", "deezer.com", "discord.com", "discord.gg", "facebook.com",
  "fb.com", "flow.page", "framer.website", "ghost.io", "github.com", "github.io", "gitlab.io", "google.com", "gumroad.com", "hubspot.com",
  "instagram.com", "ko-fi.com", "linkedin.com", "linktr.ee", "listennotes.com", "mailchi.mp", "medium.com", "mixcloud.com", "mystrikingly.com",
  "netlify.app", "notion.site", "notion.so", "overcast.fm", "pages.dev", "patreon.com", "pocketcasts.com", "podchaser.com", "podlink.to",
  "podpage.com", "reddit.com", "skool.com", "soundcloud.com", "spotify.com", "squarespace.com", "substack.com", "t.me", "telegram.me",
  "tiktok.com", "tumblr.com", "twitch.tv", "twitter.com", "vercel.app", "vimeo.com", "web.app", "webflow.io", "weebly.com", "wixsite.com",
  "wix.com", "wordpress.com", "workers.dev", "x.com", "youtu.be", "youtube.com",
]);

/** Shared by its name alone: a listed service, an IP, or a suffix whose customers are strangers (alice.github.io). */
export function isSharedName(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.$/, "");
  const icann = getDomain(h);
  if (!icann) return true;
  return icann !== registrableDomain(h) || SHARED.has(icann);
}

// --- reading the proof out of a document ---------------------------------------

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  trimValues: true,
  isArray: (name) => name === "item" || name === "entry",
});

function strings(node: unknown, out: string[] = []): string[] {
  if (typeof node === "string") out.push(node);
  else if (Array.isArray(node)) for (const n of node) strings(n, out);
  else if (node && typeof node === "object") for (const n of Object.values(node)) strings(n, out);
  return out;
}

/** The channel's own text and the newest item's. Older items do not count. */
export function feedProofText(xml: string): string[] {
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch {
    return [];
  }
  const rss = (doc.rss ?? doc["rdf:RDF"]) as Record<string, unknown> | undefined;
  const channel = (rss?.channel ?? doc.channel ?? doc.feed) as Record<string, unknown> | undefined;
  if (!channel || typeof channel !== "object") return [];
  const { item, entry, ...head } = channel;
  const items = ((item ?? entry ?? rss?.item ?? []) as Record<string, unknown>[]).filter((i) => i && typeof i === "object");
  const when = (i: Record<string, unknown>) => Date.parse(String(i.pubDate ?? i.published ?? i.updated ?? "")) || 0;
  const newest = items.reduce<Record<string, unknown> | null>((a, b) => (!a || when(b) > when(a) ? b : a), null);
  return strings([head, newest]);
}

/** A plain file: the code has to be a line of its own. */
export const fileProofText = (body: string): string[] => body.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith(CLAIM_PREFIX));

/**
 * A page: only `<meta name="profullstack-claim" content="...">` inside the
 * head. The visible page is not read, because a comment on it is not the owner.
 */
export function pageProofText(html: string): string[] {
  const head = html.replace(/<!--[\s\S]*?-->/g, "").split(/<\/head\s*>|<body[\s>]/i)[0];
  return [...head.matchAll(/<meta\b[^>]*>/gi)]
    .map((m) => m[0])
    .filter((t) => /\bname\s*=\s*["']?profullstack-claim["'\s/>]/i.test(t))
    .map((t) => /\bcontent\s*=\s*["']([^"']*)["']/i.exec(t)?.[1] ?? "");
}
