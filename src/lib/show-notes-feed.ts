import { XMLParser } from "fast-xml-parser";
import { MAX_FEED_BYTES, closeTruncatedFeed, readCappedText } from "./feed-body";
import { TtlLru } from "./lru";
import { decodeEntities } from "./show-notes";

/**
 * A show's notes as the publisher wrote them, HTML and all, for the show notes
 * preview. The episode cache in feed.ts strips tags and trims to 600
 * characters, which is exactly what this tool needs to see, so it reads the
 * feed itself (capped like every other feed read) and keeps the newest items.
 */

export type RawNotes = {
  channel: { title: string; html: string };
  episodes: { title: string; html: string; field: string }[];
};

const MAX_EPISODES = 20;
const MAX_NOTES_CHARS = 100_000;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  trimValues: true,
  isArray: (name) => name === "item" || name === "entry",
});

/** A title as text: tags dropped, entities decoded (feeds double-escape them often). */
function title(node: unknown): string {
  return decodeEntities(text(node).replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

function text(node: unknown): string {
  if (node == null) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return text(node[0]);
  if (typeof node === "object" && "#text" in (node as Record<string, unknown>)) return text((node as Record<string, unknown>)["#text"]);
  return "";
}

/** Apple reads content:encoded first, then description; that order is kept here. */
function notesOf(o: Record<string, unknown>): { html: string; field: string } {
  for (const field of ["content:encoded", "description", "itunes:summary", "summary", "content"]) {
    const v = text(o[field]);
    if (v.trim()) return { html: v.slice(0, MAX_NOTES_CHARS), field };
  }
  return { html: "", field: "" };
}

export function parseRawNotes(xml: string): RawNotes | null {
  let doc: Record<string, unknown>;
  try {
    doc = parser.parse(xml) as Record<string, unknown>;
  } catch {
    return null;
  }
  const rss = doc.rss as Record<string, unknown> | undefined;
  const channel = (rss?.channel ?? doc.channel ?? doc.feed) as Record<string, unknown> | undefined;
  if (!channel) return null;
  const items = ((channel.item ?? channel.entry ?? []) as Record<string, unknown>[]).slice(0, MAX_EPISODES);
  const ch = notesOf(channel);
  return {
    channel: { title: title(channel.title), html: ch.html },
    episodes: items.map((it) => ({ title: title(it.title) || "Untitled episode", ...notesOf(it) })),
  };
}

const cache = new TtlLru<string, RawNotes | null>({
  maxEntries: 200,
  ttlMs: 15 * 60 * 1000,
  maxWeight: 32 * 1024 * 1024,
  weigh: (v) => (v ? 2 * (v.channel.html.length + v.episodes.reduce((n, e) => n + e.html.length + e.title.length, 0)) : 64),
});

export async function fetchRawNotes(feedUrl: string): Promise<RawNotes | null> {
  const hit = cache.get(feedUrl);
  if (hit !== undefined) return hit;
  let out: RawNotes | null = null;
  try {
    const res = await fetch(feedUrl, {
      headers: { "user-agent": "p0dcasters/1.0 (+https://p0dcasters.com)", accept: "application/rss+xml, application/xml, */*" },
      signal: AbortSignal.timeout(9000),
      cache: "no-store",
    });
    if (res.ok) {
      const body = await readCappedText(res, MAX_FEED_BYTES);
      const xml = body.truncated ? closeTruncatedFeed(body.text) : body.text;
      if (xml) out = parseRawNotes(xml);
    } else {
      res.body?.cancel().catch(() => {});
    }
  } catch {
    out = null;
  }
  cache.set(feedUrl, out, out ? undefined : 2 * 60 * 1000);
  return out;
}
