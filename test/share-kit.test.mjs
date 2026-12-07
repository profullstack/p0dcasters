import { test } from "bun:test";
import assert from "node:assert/strict";
import { appLinks, matchApple, normFeed, qrSvg, sharePageUrl, stickerSize } from "../src/lib/share-kit.ts";

test("feed URLs compare without scheme, www or trailing slash", () => {
  assert.equal(normFeed("https://www.Feeds.Twit.tv/sn.xml/"), "feeds.twit.tv/sn.xml");
  assert.equal(normFeed("http://feeds.twit.tv/sn.xml"), normFeed("https://feeds.twit.tv/sn.xml"));
  assert.equal(normFeed(""), "");
});

test("an Apple result is trusted only when its feed is this show's feed", () => {
  const results = [
    { collectionId: 1, feedUrl: "https://rss.pdrl.fm/f84ea4/feeds.twit.tv/sn.xml" },
    { collectionId: 2, feedUrl: "https://feeds.twit.tv/sn_video_hd.xml" },
    { collectionId: 3, feedUrl: "http://feeds.twit.tv/sn.xml" },
  ];
  assert.equal(matchApple(results, "https://feeds.twit.tv/sn.xml"), 3);
  assert.equal(matchApple(results, "https://example.com/other.xml"), null);
});

test("app links: direct with an Apple id, honest searches without", () => {
  const withId = appLinks({ title: "Security Now", feedUrl: "https://feeds.twit.tv/sn.xml", appleId: 1493301231 });
  const by = Object.fromEntries(withId.map((l) => [l.id, l]));
  assert.equal(by.apple.href, "https://podcasts.apple.com/podcast/id1493301231");
  assert.equal(by.apple.kind, "direct");
  assert.equal(by.overcast.href, "https://overcast.fm/itunes1493301231");
  assert.equal(by.pocketcasts.href, "https://pca.st/itunes/1493301231");
  assert.equal(by.spotify.kind, "search");
  assert.equal(by.rss.href, "https://feeds.twit.tv/sn.xml");

  const none = Object.fromEntries(appLinks({ title: "A & B", feedUrl: "https://x.com/f.xml", appleId: null }).map((l) => [l.id, l]));
  assert.equal(none.apple.kind, "search");
  assert.match(none.apple.href, /term=A%20%26%20B$/);
  assert.equal(none.pocketcasts.href, "pktc://subscribe/x.com/f.xml");
  assert.match(none.overcast.href, /^overcast:\/\/x-callback-url\/add\?url=https%3A%2F%2Fx.com%2Ff.xml$/);
});

test("the QR code is an SVG and the share URL is escaped", async () => {
  const svg = await qrSvg(sharePageUrl("a b"));
  assert.match(svg, /^<svg[^>]*xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  assert.doesNotMatch(svg, /<script/);
  assert.equal(sharePageUrl("a b"), "https://p0dcasters.com/podcast/a%20b/share");
});

test("sticker size defaults to medium", () => {
  assert.equal(stickerSize("large"), "large");
  assert.equal(stickerSize("bogus"), "medium");
  assert.equal(stickerSize(undefined), "medium");
});
