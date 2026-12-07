import { analyze, MAX_INPUT_CHARS } from "@/lib/show-notes";
import { fetchRawNotes } from "@/lib/show-notes-feed";
import { showBySlug } from "@/lib/queries";

export const dynamic = "force-dynamic";

const CORS = { "access-control-allow-origin": "*" };
const NOTE = "An approximation of how Apple Podcasts and Spotify render show notes; neither publishes its renderer.";

/**
 * Show notes preview, as an API. POST {"html": "..."} with any description, or
 * GET ?show=<slug>[&episode=<n>] to preview a listed show's own notes read
 * live from its feed (episode 0 is the newest; no episode = the show's
 * description). Public, no key, nothing stored. appleHtml is sanitized
 * through an allowlist and safe to render.
 */
export async function POST(req: Request) {
  let body: unknown;
  try {
    const raw = await req.text();
    if (raw.length > MAX_INPUT_CHARS * 2) return Response.json({ error: `body over ${MAX_INPUT_CHARS} characters` }, { status: 413, headers: CORS });
    const type = req.headers.get("content-type") ?? "";
    body = type.includes("application/json") || raw.trim().startsWith("{") ? JSON.parse(raw) : { html: raw };
  } catch {
    return Response.json({ error: 'send JSON {"html": "..."} or the notes as the plain body' }, { status: 400, headers: CORS });
  }
  const html = (body as { html?: unknown; text?: unknown })?.html ?? (body as { text?: unknown })?.text;
  if (typeof html !== "string") return Response.json({ error: 'missing "html"' }, { status: 400, headers: CORS });
  if (html.length > MAX_INPUT_CHARS) return Response.json({ error: `notes over ${MAX_INPUT_CHARS} characters` }, { status: 413, headers: CORS });
  return Response.json({ ...analyze(html), note: NOTE }, { headers: CORS });
}

export async function GET(req: Request) {
  const u = new URL(req.url);
  const slug = (u.searchParams.get("show") ?? u.searchParams.get("slug") ?? "").trim().replace(/^https?:\/\/[^/]+\/podcast\//, "").replace(/[/?#].*$/, "");
  if (!slug) {
    return Response.json(
      {
        usage: 'POST {"html": "<p>notes</p>"} or GET ?show=<slug>[&episode=<n>]',
        page: "https://p0dcasters.com/tools/show-notes-preview",
        note: NOTE,
      },
      { headers: CORS },
    );
  }
  const p = await showBySlug(slug);
  if (!p) return Response.json({ error: "no such show" }, { status: 404, headers: CORS });
  const notes = await fetchRawNotes(p.feed_url);
  const epRaw = u.searchParams.get("episode");
  const ep = epRaw === null || epRaw === "" ? null : Math.max(0, Math.trunc(Number(epRaw)) || 0);
  const episodes = (notes?.episodes ?? []).map((e, index) => ({ index, title: e.title }));

  let source: { kind: "show" | "episode"; title: string; field: string; html: string };
  if (ep !== null && notes?.episodes[ep]) {
    const e = notes.episodes[ep];
    source = { kind: "episode", title: e.title, field: e.field, html: e.html };
  } else {
    source = { kind: "show", title: p.title, field: notes?.channel.html ? "description" : "directory", html: notes?.channel.html || p.description || "" };
  }
  return Response.json(
    {
      show: { slug: p.slug, title: p.title, feedUrl: p.feed_url, page: `https://p0dcasters.com/podcast/${p.slug}` },
      episodes,
      feedRead: !!notes,
      source,
      ...analyze(source.html),
      note: NOTE,
    },
    { headers: { ...CORS, "cache-control": "public, max-age=300" } },
  );
}
