import { shareLinks } from "@profullstack/bulk-submit/share";
import type { ParsedFeed } from "@profullstack/submit-feed";

/**
 * The guided add, as steps: paste one address, see what the directory makes
 * of it, review it, optionally take a footer row, and land on the live page.
 *
 * Only the presentation is new. The add itself is the ordinary `/api/submit`
 * form post, so the API, the MCP `submit_feed` tool, the CLI, the share target
 * and the review queue behave exactly as before; `checkSubmission` in
 * src/lib/submit.ts is the read-only half the check step runs.
 *
 * Nothing here touches the database or Node built-ins, so the tests import it
 * as it is.
 */
export const STEPS = [
  { id: "website", label: "Website" },
  { id: "check", label: "Check" },
  { id: "review", label: "Review" },
  { id: "badge", label: "Badge" },
  { id: "live", label: "Live" },
] as const;

export type StepId = (typeof STEPS)[number]["id"];
export type StepState = { id: StepId; label: string; n: number; state: "done" | "current" | "todo" };

/** Each step with whether it is done, current or still ahead. */
export function stepStates(current: string): StepState[] {
  const at = Math.max(0, STEPS.findIndex((s) => s.id === current));
  return STEPS.map((s, i) => ({ ...s, n: i + 1, state: i < at ? "done" : i === at ? "current" : "todo" }));
}

/** The host the share text names: "<title>, found on p0dcasters.com". */
export function siteHost(base: string): string {
  try {
    return new URL(base).host.replace(/^www\./, "");
  } catch {
    return "p0dcasters.com";
  }
}

export type ShareLink = { id: string; label: string; href: string };

/** Share links for a show page, as plain hrefs (X, Bluesky, W3BS Social, Mastodon …). */
export function shareRow({ url, title, base }: { url: string; title: string; base: string }): ShareLink[] {
  const clean = String(title ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
  return shareLinks({ url, title: clean || siteHost(base), site: siteHost(base) });
}

/**
 * Where a guided add lands. Built from the server's own batch id alone, never
 * from anything the client sent, so the redirect can only point at this
 * site's live step.
 */
export function liveLocation(batchId: string): string {
  return `/submit/live?id=${encodeURIComponent(String(batchId))}`;
}

/** Whether a form post asked for the guided landing. Only the exact value counts. */
export function wantsLive(value: unknown): boolean {
  return value === "live";
}

/** The `then` field of a form or JSON body, if there is one. */
export function thenField(body: unknown): unknown {
  if (body instanceof FormData) return body.get("then");
  if (body && typeof body === "object") return (body as Record<string, unknown>).then ?? null;
  return null;
}

/**
 * Whether /api/submit sends a browser to the live step: only a browser form
 * that asked for it, with one address, whose outcome is something the live
 * step can show (read and waiting for review, listed, already listed, or
 * still being read). A refusal goes back to /submit with the rule named, as
 * it always has; every JSON answer is unchanged.
 */
export function guidedLanding(o: {
  html: boolean;
  then: unknown;
  urls: number;
  outcome: "slow" | "review" | "listed" | "existing" | "rejected" | null;
}): boolean {
  if (!o.html || !wantsLive(o.then) || o.urls !== 1) return false;
  return o.outcome === "slow" || o.outcome === "review" || o.outcome === "listed" || o.outcome === "existing";
}

/** One row's state as the live step tells it. */
export type LiveState =
  | { kind: "reading" }
  | { kind: "queued"; title: string | null }
  | { kind: "live"; slug: string; title: string | null; existing: boolean }
  | { kind: "declined"; message: string | null };

/**
 * What the live step says about a one-show batch. Honest about review: a show
 * waiting for a person is "queued", and the share row only appears once the
 * show page exists (listed, or already listed).
 */
export function liveState(row: { status: string; slug: string | null; title: string | null; message: string | null }): LiveState {
  if (row.status === "pending" || row.status === "resolving") return { kind: "reading" };
  if (row.status === "review") return { kind: "queued", title: row.title };
  if ((row.status === "listed" || row.status === "existing") && row.slug) {
    return { kind: "live", slug: row.slug, title: row.title, existing: row.status === "existing" };
  }
  return { kind: "declined", message: row.message };
}

/** The check step's summary of a feed: what it would be listed as, plus its newest episodes. */
export type Preview = {
  feedUrl: string;
  title: string;
  description: string;
  image: string | null;
  link: string | null;
  author: string | null;
  language: string | null;
  categories: string[];
  episodes: number;
  newest: string | null;
  latest: { title: string; published: string | null; link: string | null }[];
};

export function previewOf(feed: ParsedFeed, feedUrl: string, count = 5): Preview {
  const audio = feed.items
    .filter((i) => i.media?.kind === "audio")
    .map((i) => ({ i, at: i.published ? Date.parse(i.published) || 0 : 0 }))
    .sort((a, b) => b.at - a.at);
  return {
    feedUrl,
    title: feed.title,
    description: feed.description,
    image: feed.image,
    link: feed.link,
    author: feed.author,
    language: feed.language,
    categories: feed.categories,
    episodes: audio.length,
    newest: audio.find((e) => e.at > 0)?.i.published ?? null,
    latest: audio.slice(0, count).map(({ i }) => ({
      title: i.title,
      published: i.published,
      link: i.link && /^https?:\/\//i.test(i.link) ? i.link : null,
    })),
  };
}

/** Checks per address per hour on /submit/check. Each one fetches somebody else's site. */
export const CHECK_HOURLY = 60;

/**
 * A fixed-window counter per key, in this process. The check step is a GET
 * that fetches a third party's page, so it is bounded like the submit
 * endpoint; per process is close enough for a guard whose job is to stop a
 * loop, and the site-wide throttle sits in front of it anyway.
 */
export function makeLimiter(limit: number, windowMs = 3_600_000, nowFn: () => number = Date.now) {
  const hits = new Map<string, { start: number; n: number }>();
  return (key: string): { ok: boolean; retryAfterSeconds: number } => {
    const t = nowFn();
    if (hits.size > 10_000) {
      for (const [k, v] of hits) if (t - v.start >= windowMs) hits.delete(k);
    }
    let h = hits.get(key);
    if (!h || t - h.start >= windowMs) {
      h = { start: t, n: 0 };
      hits.set(key, h);
    }
    h.n += 1;
    const ok = h.n <= limit;
    return { ok, retryAfterSeconds: ok ? 0 : Math.ceil((h.start + windowMs - t) / 1000) };
  };
}
