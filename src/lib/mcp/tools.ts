import { submitFeedTool } from "@profullstack/submit-feed";
import { fetchEpisodes } from "@/lib/feed";
import { browseCounts, directoryStats, listShows, searchShows, showBySlug, summary, SITE } from "@/lib/queries";
import { MAX_URLS, RATE_LIMIT, clientIpFromHeader, createBatch, hashIp, requestsThisHour, resolveSubmission, drainBatch } from "@/lib/submit";
import { toolError, rpcError, ERRORS } from "./protocol";
import { bearerPrincipal, EDIT_SCOPE } from "@/lib/openaccess";
import { findOrCreateUser } from "@/lib/auth/session";
import { claimProfile, editorOf, rememberPrincipal, renderShowProfile, saveOverrides } from "@/lib/openprofile/store";
import { profilePage, profileUrl } from "@/lib/openprofile/generate";
import { newsletterInfo, previewIssue } from "@/lib/newsletter-store";
import { reviewerOf } from "@/lib/review";
import { acceptSubmissions } from "@/lib/accept-all";
import { SCOPE_REVIEW } from "@/lib/openaccess";
import { submissionsByStatus } from "@/lib/submit";
import { publicRow } from "@/lib/review-row";
import { cleanEmail } from "@/lib/submitter-mail";
import { userFromBearer, effectivePlan } from "@/lib/studio/auth";
import { roomBySlug, roomsOf, roomById, sessionById, sessionView, sessionsOfRoom, siteBase } from "@/lib/studio/core";
import { connectionsOf } from "@/lib/studio/connect";
import { liveOf, liveView, pairuxRecordings, publishToNixamp } from "@/lib/studio/outlets";

/**
 * What an agent can do with the directory.
 *
 * The descriptions are the interface: a model picks a tool by reading them and
 * nothing else, so they say what the tool answers and what it costs. Every
 * read is one the site serves publicly and anonymously; the one write,
 * `submit_feed`, carries the same per-address budget as the form.
 */

export type ToolContext = {
  header: (name: string) => string | null;
  /** Runs work after the response, when the host offers it. */
  after?: (fn: () => Promise<void>) => void;
};

export type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: object;
  annotations: object;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run(args: any, ctx: ToolContext): Promise<unknown>;
};

function invalid(message: string) {
  return rpcError(ERRORS.INVALID_PARAMS, message);
}

function bounded(v: unknown, fallback: number, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** submit_feed as the package defines it, plus the contact address this site requires. */
function withEmail<T extends { inputSchema: object; description: string }>(tool: T): T {
  const schema = tool.inputSchema as { properties?: Record<string, object>; required?: string[] };
  return {
    ...tool,
    description: `${tool.description} Requires email: where the reviewer's decision is sent, once per submission.`,
    inputSchema: {
      ...schema,
      properties: {
        ...schema.properties,
        email: { type: "string", format: "email", description: "Contact address; we email it when a person lists (or declines) the show." },
      },
      required: [...(schema.required ?? []), "email"],
    },
  };
}

export const TOOLS: Tool[] = [
  {
    name: "search",
    title: "Search the directory",
    description:
      "Full-text search over the titles, descriptions, authors and domains of every podcast listed, on any host (own domain, hosting platform or network library). Returns shows, each with its slug, feed URL, page and playlist. Only shows with an episode inside the last 90 days are listed.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to search for." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Shows to return. Default 30." },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const query = String(args?.query ?? "").trim();
      if (!query) throw invalid("query is required");
      const rows = await searchShows(query, bounded(args?.limit, 30, 1, 100));
      return { query, shows: rows.map((p) => summary(p)) };
    },
  },
  {
    name: "get_podcast",
    title: "Read one show",
    description:
      "One show by slug: title, publisher, full description, episode count, cadence, language, categories, feed URL, site and page. Slugs come from search, list_shows and the page URL /podcast/<slug>. Episodes are a separate call, list_episodes, because they are read live from the publisher's feed.",
    inputSchema: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const slug = String(args?.slug ?? "").trim();
      if (!slug) throw invalid("slug is required");
      const p = await showBySlug(slug);
      if (!p) throw toolError(`No show with slug '${slug}'. Try search.`);
      return summary(p, true);
    },
  },
  {
    name: "list_episodes",
    title: "Episodes of a show",
    description:
      "The episodes of one show, newest first, read live from the publisher's feed (cached half an hour): title, date, duration, description, audio URL. Feeds are slow, so this is the one call here that can take seconds. Also returns an M3U playlist URL for a player that takes one.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 300, description: "Episodes to return. Default 20." },
      },
      required: ["slug"],
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const slug = String(args?.slug ?? "").trim();
      if (!slug) throw invalid("slug is required");
      const p = await showBySlug(slug);
      if (!p) throw toolError(`No show with slug '${slug}'. Try search.`);
      const episodes = await fetchEpisodes(p.feed_url);
      const limit = bounded(args?.limit, 20, 1, 300);
      return {
        slug: p.slug,
        title: p.title,
        feedUrl: p.feed_url,
        playlist: summary(p).playlist,
        total: episodes.length,
        episodes: episodes.slice(0, limit).map((e) => ({
          title: e.title,
          publishedAt: e.pubdate ? new Date(e.pubdate * 1000).toISOString() : null,
          seconds: e.duration,
          description: e.description,
          audio: e.source,
          link: e.link,
        })),
      };
    },
  },
  {
    name: "list_shows",
    title: "List shows by subject, language or domain",
    description:
      "Shows in one category (a single lowercase word such as history or comedy), one language (ISO 639-1 code) or on one domain, ranked by catalogue depth and longevity weighted by recency, the same order as the site's pages. Call browse first for the categories and languages that exist and how many shows each holds.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string" },
        language: { type: "string", description: "ISO 639-1, e.g. en, de, pt." },
        host: { type: "string", description: "A domain, e.g. example.org." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 30." },
        offset: { type: "integer", minimum: 0 },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const { rows, total } = await listShows({
        category: args?.category ? String(args.category) : undefined,
        language: args?.language ? String(args.language) : undefined,
        host: args?.host ? String(args.host) : undefined,
        limit: bounded(args?.limit, 30, 1, 100),
        offset: bounded(args?.offset, 0, 0, 1_000_000),
      });
      return { total, shows: rows.map((p) => summary(p)) };
    },
  },
  {
    name: "browse",
    title: "Subjects and languages",
    description: "Every category and every language in the directory with its show count and page URL. The cheap first call before list_shows.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run() {
      return browseCounts();
    },
  },
  {
    name: "directory_stats",
    title: "The directory in numbers",
    description: "Shows, domains, episodes, how many published this week, how many were added by their publishers, and the OPML export URL for taking the whole thing in one request.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run() {
      return directoryStats();
    },
  },
  withEmail(submitFeedTool({
    directory: "p0dcasters",
    kind: "podcast",
    maxUrls: MAX_URLS,
    async run(args, ctx) {
      const c = ctx as ToolContext;
      const urls = (Array.isArray(args?.urls) ? args.urls : [args?.urls]).map((u: unknown) => String(u ?? "").trim()).filter(Boolean);
      if (urls.length === 0) throw invalid("urls is required");
      if (urls.length > MAX_URLS) throw invalid(`at most ${MAX_URLS} urls per call`);

      // The same per-address ledger the form writes to, so an agent and a
      // browser share one budget rather than the agent having a private one.
      const contactEmail = cleanEmail((args as { email?: unknown })?.email);
      if (!contactEmail) throw invalid("email is required: the address the reviewer's decision is sent to (the podcaster's, or yours)");
      const ipHash = hashIp(clientIpFromHeader(c.header));
      if ((await requestsThisHour(ipHash)) >= RATE_LIMIT) throw toolError("rate limited: twenty submissions an hour per address. Try again later.");

      const { batchId, ids } = await createBatch(urls, { userId: null, ipHash, contactEmail });
      const statusUrl = `${SITE}/submissions/${batchId}`;
      if (urls.length === 1) {
        const outcome = await resolveSubmission(ids[0]);
        if (!outcome) throw toolError("the submission could not be claimed; try again");
        if (outcome.status === "rejected") {
          return { ok: false, accepted: [], rejected: [{ url: urls[0], error: outcome.error, message: outcome.message }], queued: 0, total: 1, statusUrl };
        }
        if (outcome.status === "review") {
          return {
            ok: true,
            accepted: [],
            rejected: [],
            queued: 1,
            total: 1,
            submissionId: batchId,
            statusUrl,
            review: [{ url: urls[0], feedUrl: outcome.feedUrl, title: outcome.title }],
            note: "The feed was read and passes the rules; a person lists it after a look, usually the same day. Watch statusUrl.",
          };
        }
        return {
          ok: true,
          accepted: [{ url: urls[0], slug: outcome.slug, page: `${SITE}/podcast/${outcome.slug}`, existing: outcome.status === "existing", title: outcome.title, feedUrl: outcome.feedUrl }],
          rejected: [],
          queued: 0,
          total: 1,
          statusUrl,
        };
      }
      const work = () => drainBatch(batchId);
      if (c.after) c.after(work);
      else void work();
      return { ok: true, accepted: [], rejected: [], queued: urls.length, total: urls.length, submissionId: batchId, statusUrl };
    },
  })) as Tool,
];

/** The OpenAccess principal behind an MCP call, from its Authorization header. */
async function principalOf(ctx: ToolContext) {
  const auth = ctx.header("authorization");
  if (!auth) return null;
  return bearerPrincipal(new Request("https://p0dcasters.com/api/mcp", { headers: { authorization: auth } }));
}

function profileResult(slug: string, r: Awaited<ReturnType<typeof renderShowProfile>>, editable: boolean) {
  return {
    slug,
    name: r.doc.name,
    url: profileUrl(slug),
    page: profilePage(slug),
    public: r.public,
    claimed: r.claimed,
    editable,
    updatedAt: new Date(r.updatedAt * 1000).toISOString(),
    markdown: r.markdown,
  };
}

TOOLS.push(
  {
    name: "get_openprofile",
    title: "The podcaster's profile",
    description:
      "The person or organisation behind a show as an OpenProfile.md (logicsrc.com/openprofile) with the Broadcast section (logicsrc.com/openbroadcast): name, kind, site, avatar, accounts, topics, and the show's feed, cadence, language and since when. Generated from the feed the publisher serves, enriched from rssamplifier.com, corrected by the person once they have claimed it. Returns the Markdown and the URL the file is served at. A booking platform matches a Broadcast section against a guest's Guest section.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(args) {
      const slug = String(args?.slug ?? "").trim();
      if (!slug) throw invalid("slug is required");
      const p = await showBySlug(slug);
      if (!p) throw toolError(`No show with slug '${slug}'. Try search.`);
      const r = await renderShowProfile(p);
      if (!r.public) throw toolError("This profile is private.");
      return profileResult(slug, r, false);
    },
  },
  {
    name: "update_openprofile",
    title: "Correct a podcaster's profile",
    description:
      "Edit the profile on its owner's behalf. Takes either the whole OpenProfile.md as `markdown`, or a partial overlay: `identity` (keys to set, null removes), `headline`, `sections` (body by section name, `none` removes), `public`. The server keeps the difference from the generated document, so a section left alone keeps following the feed. Needs an OpenAccess bearer (hub https://openaccess.logicsrc.com, scope openprofile:edit) in the request's Authorization header, for a profile the person has claimed; an unclaimed profile is refused with the claim step.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        markdown: { type: "string", description: "The whole file, as text." },
        identity: { type: "object", description: "Identity keys to set; a null value removes the key." },
        headline: { type: "string" },
        sections: { type: "object", description: "Section bodies by name (accounts, topics, broadcast, guest, ...); `none` removes." },
        public: { type: "boolean" },
      },
      required: ["slug"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args, ctx) {
      const slug = String(args?.slug ?? "").trim();
      if (!slug) throw invalid("slug is required");
      const p = await showBySlug(slug);
      if (!p) throw toolError(`No show with slug '${slug}'. Try search.`);
      const principal = await principalOf(ctx as ToolContext);
      const r = await renderShowProfile(p, { readFeed: false });
      const editor = editorOf(r.row, null, principal);
      if (!editor) {
        throw toolError(
          r.claimed
            ? `Only the owner may edit this profile: present an OpenAccess token with scope ${EDIT_SCOPE} issued to them.`
            : `This profile is unclaimed. Claim it first with claim_openprofile (the token needs the email scope and the address must be the feed's itunes:owner), or at ${profilePage(slug)}.`,
        );
      }
      const overrides: Record<string, unknown> = {};
      if (typeof args?.headline === "string") overrides.headline = args.headline;
      if (args?.identity && typeof args.identity === "object") overrides.identity = args.identity;
      if (args?.sections && typeof args.sections === "object") overrides.sections = args.sections;
      const saved = await saveOverrides(
        p,
        { markdown: typeof args?.markdown === "string" ? args.markdown : undefined, overrides, public: typeof args?.public === "boolean" ? args.public : undefined },
        editor,
      );
      if (principal) await rememberPrincipal(slug, principal.sub);
      return { ...profileResult(slug, saved, true), by: editor.by };
    },
  },
  {
    name: "claim_openprofile",
    title: "Claim a podcaster's profile",
    description:
      "Claim the profile behind a show as the person it is about. Needs an OpenAccess bearer with scopes openprofile:edit and email in the Authorization header; the claim goes through when the token's address is the feed's itunes:owner address, or when the show's site or feed description links to the profile URL. Nothing else is needed, and nobody reviews it.",
    inputSchema: { type: "object", properties: { slug: { type: "string" } }, required: ["slug"] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(args, ctx) {
      const slug = String(args?.slug ?? "").trim();
      if (!slug) throw invalid("slug is required");
      const p = await showBySlug(slug);
      if (!p) throw toolError(`No show with slug '${slug}'. Try search.`);
      const principal = await principalOf(ctx as ToolContext);
      if (!principal?.scopes.includes(EDIT_SCOPE) || !principal.email) {
        throw toolError(`Present an OpenAccess token with scopes ${EDIT_SCOPE} and email, so the claim can be checked against the feed's owner address.`);
      }
      const user = await findOrCreateUser(principal.email);
      const out = await claimProfile(p, user, { principal });
      if (!out.ok) throw toolError(`${out.error}${out.checked.length ? ` (checked: ${out.checked.join(", ")})` : ""}`);
      const r = await renderShowProfile(p, { readFeed: false });
      return { ...profileResult(slug, r, true), method: out.method, owner: user.email };
    },
  },
);

TOOLS.push(
  {
    name: "get_newsletter",
    title: "The weekly digest",
    description:
      "The p0dcasters weekly email: when it goes out (Fridays 15:00 UTC unless reconfigured), the next send time, and the latest issue sent (week, subject, how many it went to). Read-only; subscribing is a setting on a signed-in account, not something this server does.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run() {
      return newsletterInfo();
    },
  },
  {
    name: "newsletter_preview",
    title: "This week's digest so far",
    description:
      "This week's issue of the weekly digest as it would be built now from the live directory: subject, plain text and, with html: true, the HTML. Ranks up to ten shows from new follows, new listings, and latest episode dates, includes house cross-promotion, and previews the preference and unsubscribe footer. Read-only, no recipients; the per-reader unsubscribe link is a placeholder. Rebuilt at most every 15 minutes.",
    inputSchema: {
      type: "object",
      properties: { html: { type: "boolean", description: "Include the HTML body too. Default false." } },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const issue = await previewIssue();
      return {
        week: issue.week,
        subject: issue.subject,
        sections: issue.sections,
        text: issue.text,
        ...(args?.html === true ? { html: issue.html } : {}),
      };
    },
  },
);

TOOLS.push(
  {
    name: "list_submissions",
    title: "The review queue",
    description: `The submitted feeds waiting for a person to list or reject them. For reviewers: needs an OpenAccess bearer with scope ${SCOPE_REVIEW} in the Authorization header.`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, ctx) {
      const by = reviewerOf(null, await principalOf(ctx as ToolContext));
      if (!by) throw toolError(`Present an OpenAccess token with scope ${SCOPE_REVIEW}.`);
      const rows = await submissionsByStatus("review");
      return { count: rows.length, submissions: rows.map(publicRow) };
    },
  },
  {
    name: "accept_submissions",
    title: "Accept all waiting submissions",
    description: `List every submission waiting for review at once, or only the given ids (from list_submissions). A feed already in the directory comes back as existing; one failure does not stop the rest. Returns counts listed / existing / failed and a result per id. Needs an OpenAccess bearer with scope ${SCOPE_REVIEW}.`,
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "Only these submissions. Omit for all waiting." },
        reason: { type: "string", description: "A note for the review log." },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(args, ctx) {
      const by = reviewerOf(null, await principalOf(ctx as ToolContext));
      if (!by) throw toolError(`Present an OpenAccess token with scope ${SCOPE_REVIEW}.`);
      const ids = Array.isArray(args?.ids) ? args.ids.filter((x: unknown): x is string => typeof x === "string") : undefined;
      const reason = typeof args?.reason === "string" ? args.reason.trim().slice(0, 500) || null : null;
      return acceptSubmissions(by, { ids, reason });
    },
  },
);

/**
 * Studio (the browser recorder): read tools over the caller's own rooms. They
 * need a personal key made on https://p0dcasters.com/studio, sent as
 * `Authorization: Bearer p0ds_...` (or an OpenAccess token with the email
 * scope for an existing account).
 */
async function studioCaller(ctx: ToolContext) {
  const m = /^Bearer\s+(\S+)$/i.exec(ctx.header("authorization")?.trim() ?? "");
  const user = m
    ? await userFromBearer(m[1], new Request("https://p0dcasters.com/api/mcp", { headers: { authorization: `Bearer ${m[1]}` } }))
    : null;
  if (!user) throw toolError("Studio tools need your key: make one at https://p0dcasters.com/studio and send Authorization: Bearer p0ds_...");
  return user;
}

TOOLS.push(
  {
    name: "studio_list_rooms",
    title: "Your Studio rooms",
    description:
      "The caller's p0dcasters Studio recording rooms: name, slug and the permanent guest link, plus the caller's plan (Free, Solo or Studio), this month's recorded minutes and what is left. Needs Authorization: Bearer p0ds_... (a personal key from https://p0dcasters.com/studio).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, ctx) {
      const user = await studioCaller(ctx as ToolContext);
      const [eff, rooms] = await Promise.all([effectivePlan(user), roomsOf(user.id)]);
      return {
        plan: { id: eff.plan.id, name: eff.plan.name, expiresAt: eff.expiresAt, source: eff.source },
        rooms: rooms.map((r) => ({ slug: r.slug, name: r.name, url: `${siteBase()}/studio/r/${r.slug}`, createdAt: r.created_at })),
      };
    },
  },
  {
    name: "studio_list_sessions",
    title: "Recordings in a Studio room",
    description:
      "Recorded sessions in one of the caller's Studio rooms, newest first: when, how long, status (recording, finishing, ready) and when it will be deleted under the plan's retention, with one entry per participant track (audio, and video when recorded). Ready tracks carry a signed download URL valid for 7 days. Needs Authorization: Bearer p0ds_....",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "The room's slug (from studio_list_rooms)." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Sessions to return. Default 10." },
      },
      required: ["room"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const user = await studioCaller(ctx as ToolContext);
      const room = await roomBySlug(String(args?.room ?? "").trim());
      if (!room || room.owner_id !== user.id) throw toolError("No such room among yours. Try studio_list_rooms.");
      const sessions = await sessionsOfRoom(room, bounded(args?.limit, 10, 1, 50));
      return { room: room.slug, sessions: await Promise.all(sessions.map((s) => sessionView(s, room, { links: true }))) };
    },
  },
  {
    name: "studio_get_track_links",
    title: "Download links for a Studio session",
    description:
      "Signed download URLs (valid 7 days) for every ready track of one recorded session, with each file's participant, kind, size, format, suggested filename and start offset in the session. Needs Authorization: Bearer p0ds_....",
    inputSchema: {
      type: "object",
      properties: { session: { type: "string", description: "The session id (s_..., from studio_list_sessions)." } },
      required: ["session"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const user = await studioCaller(ctx as ToolContext);
      const s = await sessionById(String(args?.session ?? "").trim());
      const room = s ? await roomById(s.room_id) : null;
      if (!s || !room || s.owner_id !== user.id) throw toolError("No such session among yours. Try studio_list_sessions.");
      const view = await sessionView(s, room, { links: true });
      return { session: s.id, status: view.status, tracks: view.tracks.filter((t) => t.status === "ready") };
    },
  },
  {
    name: "studio_connections",
    title: "Linked nixamp and PairUX accounts",
    description:
      "Which of nixamp and PairUX this Studio account has linked over OAuth 2.1, as whom, and the link a person opens (signed in to p0dcasters) to connect one. Needs Authorization: Bearer p0ds_....",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(_args, ctx) {
      const user = await studioCaller(ctx as ToolContext);
      return { connections: await connectionsOf(user.id) };
    },
  },
  {
    name: "studio_publish_to_nixamp",
    title: "Publish a Studio session to nixamp",
    description:
      "Plays a finished session's tracks on the owner's nixamp server (every ready audio track unless track ids are given). Needs nixamp linked (studio_connections) and Authorization: Bearer p0ds_....",
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: "The session id (s_..., from studio_list_sessions)." },
        server: { type: "string", description: "A nixamp server id; the first one when omitted." },
        tracks: { type: "array", items: { type: "string" }, description: "Track ids to publish (from studio_get_track_links)." },
      },
      required: ["session"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async run(args, ctx) {
      const user = await studioCaller(ctx as ToolContext);
      const s = await sessionById(String(args?.session ?? "").trim());
      const room = s ? await roomById(s.room_id) : null;
      if (!s || !room || s.owner_id !== user.id) throw toolError("No such session among yours. Try studio_list_sessions.");
      const tracks = Array.isArray(args?.tracks) ? (args.tracks as unknown[]).map(String).slice(0, 20) : undefined;
      try {
        return await publishToNixamp(user.id, s, room, { server: args?.server ? String(args.server) : undefined, tracks });
      } catch (e) {
        throw toolError(e instanceof Error ? e.message : String(e));
      }
    },
  },
  {
    name: "studio_live_status",
    title: "Is a Studio room live",
    description:
      "Whether one of your rooms is streaming live to nixamp or PairUX right now, since when, and the listen link. Going live happens in the room page, which sends the mix of everyone in the call. Needs Authorization: Bearer p0ds_....",
    inputSchema: {
      type: "object",
      properties: { room: { type: "string", description: "The room's slug (from studio_list_rooms)." } },
      required: ["room"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, ctx) {
      const user = await studioCaller(ctx as ToolContext);
      const room = await roomBySlug(String(args?.room ?? "").trim());
      if (!room || room.owner_id !== user.id) throw toolError("No such room among yours. Try studio_list_rooms.");
      return { room: room.slug, live: liveView(await liveOf(room.id)) };
    },
  },
  {
    name: "studio_pairux_recordings",
    title: "Your PairUX recordings",
    description:
      "PairUX's own server-side recordings for the linked PairUX account, newest first, with status, length and playback link. Needs PairUX linked (studio_connections) and Authorization: Bearer p0ds_....",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true },
    async run(_args, ctx) {
      const user = await studioCaller(ctx as ToolContext);
      try {
        return { recordings: await pairuxRecordings(user.id) };
      } catch (e) {
        throw toolError(e instanceof Error ? e.message : String(e));
      }
    },
  },
);

export const TOOLS_BY_NAME = new Map(TOOLS.map((t) => [t.name, t]));

/** A tool as tools/list describes it: everything but run. */
export function describe(tool: Tool) {
  // annotations.title too: the claude.ai directory reads the listing name from
  // the annotations and flags every tool that lacks one (2026-11-11).
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { title: tool.title, ...tool.annotations },
  };
}
