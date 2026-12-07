import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  STEPS,
  stepStates,
  siteHost,
  shareRow,
  liveLocation,
  wantsLive,
  thenField,
  guidedLanding,
  liveState,
  previewOf,
  makeLimiter,
} from "../src/lib/guided.ts";

test("the steps are Website, Check, Review, Badge, Live, in that order", () => {
  assert.deepEqual(STEPS.map((s) => s.label), ["Website", "Check", "Review", "Badge", "Live"]);
});

test("steps before the current one are done and after it are still ahead", () => {
  assert.deepEqual(stepStates("review").map((s) => s.state), ["done", "done", "current", "todo", "todo"]);
  assert.equal(stepStates("nonsense")[0].state, "current");
});

test("the share text names the site host without www", () => {
  assert.equal(siteHost("https://www.p0dcasters.com"), "p0dcasters.com");
  assert.equal(siteHost("not a url"), "p0dcasters.com");
});

test("the share row carries X, Bluesky and W3BS Social with the found-on line", () => {
  const url = "https://p0dcasters.com/podcast/quiet-hours";
  const links = shareRow({ url, title: "  Quiet\n Hours ", base: "https://p0dcasters.com" });
  const byId = Object.fromEntries(links.map((l) => [l.id, l.href]));
  assert.ok(byId.x.startsWith("https://x.com/intent/post?"));
  assert.ok(byId.bluesky.startsWith("https://bsky.app/intent/compose?"));
  assert.ok(byId.w3bs.startsWith("https://social.w3bs.org/intent/compose?"));
  assert.ok(byId.w3bs.includes(encodeURIComponent("Quiet Hours, found on p0dcasters.com")));
  assert.ok(byId.w3bs.includes(encodeURIComponent(url)));
  assert.ok(byId.mastodon && byId.linkedin && byId.reddit);
});

test("the live landing is built from the batch id alone", () => {
  assert.equal(liveLocation("abc_DEF-123"), "/submit/live?id=abc_DEF-123");
  assert.equal(liveLocation("a&b=c"), "/submit/live?id=a%26b%3Dc");
});

test("only the exact value live asks for the guided landing", () => {
  assert.equal(wantsLive("live"), true);
  assert.equal(wantsLive("Live"), false);
  assert.equal(wantsLive(null), false);
  assert.equal(wantsLive("https://evil.example/"), false);
});

test("thenField reads form and JSON bodies", () => {
  const f = new FormData();
  f.set("then", "live");
  assert.equal(thenField(f), "live");
  assert.equal(thenField({ then: "live" }), "live");
  assert.equal(thenField({}), null);
  assert.equal(thenField(null), null);
});

test("the API redirects to the live step only for a guided browser form with one address", () => {
  const base = { html: true, then: "live", urls: 1 };
  for (const outcome of ["review", "listed", "existing", "slow"]) {
    assert.equal(guidedLanding({ ...base, outcome }), true, outcome);
  }
  // A refusal goes back to /submit with the rule, as always.
  assert.equal(guidedLanding({ ...base, outcome: "rejected" }), false);
  assert.equal(guidedLanding({ ...base, outcome: null }), false);
  // JSON callers, other `then` values and lists are unchanged.
  assert.equal(guidedLanding({ ...base, html: false, outcome: "review" }), false);
  assert.equal(guidedLanding({ ...base, then: null, outcome: "review" }), false);
  assert.equal(guidedLanding({ ...base, then: "https://evil.example/", outcome: "listed" }), false);
  assert.equal(guidedLanding({ ...base, urls: 2, outcome: "review" }), false);
});

test("the live step says queued for review and only shows a page once one exists", () => {
  const row = (o) => ({ status: "review", slug: null, title: "Quiet Hours", message: null, ...o });
  assert.deepEqual(liveState(row({})), { kind: "queued", title: "Quiet Hours" });
  assert.deepEqual(liveState(row({ status: "pending" })), { kind: "reading" });
  assert.deepEqual(liveState(row({ status: "resolving" })), { kind: "reading" });
  assert.deepEqual(liveState(row({ status: "listed", slug: "quiet-hours" })), {
    kind: "live",
    slug: "quiet-hours",
    title: "Quiet Hours",
    existing: false,
  });
  assert.equal(liveState(row({ status: "existing", slug: "quiet-hours" })).existing, true);
  assert.deepEqual(liveState(row({ status: "rejected", message: "Declined." })), { kind: "declined", message: "Declined." });
  // Listed without a slug cannot link anywhere, so it is not shown as live.
  assert.equal(liveState(row({ status: "listed", slug: null })).kind, "declined");
});

test("the check preview counts audio episodes, newest first, with only web links", () => {
  const item = (title, published, kind = "audio", link = `https://quiet.example/${title}`) => ({
    id: title,
    title,
    link,
    published,
    description: "",
    image: null,
    media: kind ? { url: `https://cdn.example/${title}.mp3`, kind, type: "audio/mpeg", bytes: null, seconds: null } : null,
  });
  const feed = {
    format: "rss",
    feedUrl: "https://quiet.example/feed.xml",
    title: "Quiet Hours",
    description: "Talk after dark.",
    link: "https://quiet.example/",
    language: "en-us",
    author: "Sam",
    owner: null,
    ownerEmail: null,
    image: null,
    explicit: false,
    categories: ["Arts"],
    generator: null,
    podcastGuid: null,
    kind: "podcast",
    episodeCount: 3,
    itemCount: 4,
    newestPublished: null,
    oldestPublished: null,
    items: [
      item("old", "2026-10-01T00:00:00Z"),
      item("new", "2026-12-01T00:00:00Z", "audio", "javascript:alert(1)"),
      item("post", "2026-12-05T00:00:00Z", null),
      item("mid", "2026-11-01T00:00:00Z"),
    ],
  };
  const p = previewOf(feed, feed.feedUrl, 2);
  assert.equal(p.episodes, 3);
  assert.equal(p.newest, "2026-12-01T00:00:00Z");
  assert.deepEqual(p.latest.map((e) => e.title), ["new", "mid"]);
  assert.equal(p.latest[0].link, null);
  assert.equal(p.latest[1].link, "https://quiet.example/mid");
});

test("the check limiter allows the hourly budget, then refuses until the window rolls", () => {
  let t = 0;
  const allow = makeLimiter(2, 1000, () => t);
  assert.equal(allow("a").ok, true);
  assert.equal(allow("a").ok, true);
  const third = allow("a");
  assert.equal(third.ok, false);
  assert.equal(third.retryAfterSeconds, 1);
  assert.equal(allow("b").ok, true);
  t = 1000;
  assert.equal(allow("a").ok, true);
});
