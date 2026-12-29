import { cachedDb } from "@/lib/cached-db";
import { NETWORKS } from "@/lib/networks";
import { channels } from "@/lib/live/tv";

const { all, languageBuckets } = cachedDb(86400);

// Rendered per request, not at build: the build must not need the database.
// The reads are memoised for 86400 s (the old ISR window) in lib/cached-db.
export const dynamic = "force-dynamic";
const SITE = "https://p0dcasters.com";
const CHUNK = 5000;

function esc(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function wrap(entries: string[]) {
  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join("\n")}\n</urlset>\n`,
    { headers: { "content-type": "application/xml; charset=utf-8" } },
  );
}

export async function GET(
  _req: Request,
  { params }: { params: Promise<{ chunk: string }> },
) {
  const { chunk } = await params;
  const name = chunk.replace(/\.xml$/, "");

  if (name === "pages") {
    const cats = await all<{ category: string }>(
      "SELECT DISTINCT category FROM podcasts WHERE category IS NOT NULL",
    );
    // Normalised codes, not raw lang_base: the directory holds spellings like
    // " en " and "franç", and sitemapping those was submitting URLs that 404.
    const langs = await languageBuckets();
    // /search is deliberately absent — robots.txt disallows it, and a sitemap
    // that submits a disallowed URL is asking for a coverage error.
    const statics = ["", "/podcasts", "/radio", "/tv", "/browse", "/networks", "/self-hosted", "/hosts", "/tools/show-notes-preview", "/pricing", "/about", "/submit", "/mcp", "/cli", "/privacy", "/terms", "/contact"];
    return wrap([
      ...statics.map((p) => `  <url><loc>${SITE}${p}</loc><priority>0.9</priority></url>`),
      // Listed, but low: /crawlstats is a real page and worth being findable,
      // and it is also the one URL here whose content is different on every
      // request. It should never compete with a show page for crawl budget.
      `  <url><loc>${SITE}/crawlstats</loc><priority>0.3</priority></url>`,
      // Percent-encoded, not just XML-escaped: two categories are two words
      // ("self improvement", "true crime") and a raw space in a <loc> is not a
      // URL the sitemap spec accepts.
      ...cats.map((c) => `  <url><loc>${SITE}/category/${esc(encodeURIComponent(c.category))}</loc><priority>0.7</priority></url>`),
      ...langs.map((l) => `  <url><loc>${SITE}/language/${esc(l.code)}</loc><priority>0.6</priority></url>`),
      ...NETWORKS.map((nw) => `  <url><loc>${SITE}/networks/${esc(nw.slug)}</loc><priority>0.7</priority></url>`),
    ]);
  }

  // One URL per TV channel with a stream. Radio stations have no page of their
  // own (they play from the list), so they are not listed.
  if (name === "tv") {
    const list = await channels();
    if (!list.length) return new Response("Not found", { status: 503 });
    return wrap(list.map((c) => `  <url><loc>${SITE}/tv/${esc(encodeURIComponent(c.id))}</loc><priority>0.5</priority></url>`));
  }

  const n = parseInt(name, 10);
  if (!Number.isFinite(n) || n < 0) return new Response("Not found", { status: 404 });

  const rows = await all<{ slug: string; newest_pubdate: number }>(
    "SELECT slug, newest_pubdate FROM podcasts ORDER BY id LIMIT ? OFFSET ?",
    [CHUNK, n * CHUNK],
  );
  if (!rows.length) return new Response("Not found", { status: 404 });

  return wrap(
    rows.map(
      (r) =>
        `  <url><loc>${SITE}/podcast/${esc(r.slug)}</loc><lastmod>${new Date(
          Number(r.newest_pubdate) * 1000,
        ).toISOString()}</lastmod></url>`,
    ),
  );
}
