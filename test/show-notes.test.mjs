import { test } from "bun:test";
import assert from "node:assert/strict";
import { analyze, sanitizeApple, spotifyText, safeHref, decodeEntities } from "../src/lib/show-notes.ts";
import { parseRawNotes } from "../src/lib/show-notes-feed.ts";

const NASTY = [
  `<script>alert(1)</script>`,
  `<img src=x onerror=alert(1)>`,
  `<a href="javascript:alert(1)">x</a>`,
  `<a href="java&#x09;script:alert(1)">x</a>`,
  `<a href=" JaVaScRiPt:alert(1)">x</a>`,
  `<a href="data:text/html,<script>alert(1)</script>">x</a>`,
  `<p onclick="alert(1)" style="x">y</p>`,
  `<scr<script>ipt>alert(1)</script>`,
  `<svg><script>alert(1)</script></svg>`,
  `<iframe src="https://evil"></iframe>`,
  `"><img src=x onerror=alert(1)>`,
  `<a href="https://ok.com" onmouseover="alert(1)">ok</a>`,
  `<b <img src=x onerror=alert(1)>>bold</b>`,
  `<!--<img src=x onerror=alert(1)>-->`,
  `<![CDATA[<img src=x onerror=alert(1)>]]>`,
  `<style>body{display:none}</style>`,
  `<a href="https://x.com/&quot;onmouseover=&quot;alert(1)">q</a>`,
];

test("the Apple preview never carries a script, an event handler or a non-http link", () => {
  for (const input of NASTY) {
    const { html } = sanitizeApple(input);
    assert.doesNotMatch(html, /<(script|img|iframe|svg|style)/i, input);
    // Every tag left is from the allowlist, and only <a> has attributes.
    for (const m of html.matchAll(/<\/?([a-z0-9]+)([^>]*)>/gi)) {
      assert.ok(["p", "br", "a", "ul", "ol", "li", "b", "strong", "i", "em"].includes(m[1]), `${m[1]} in ${input}`);
      if (m[1] !== "a") assert.equal(m[2].trim(), "", input);
      else if (m[2]) assert.match(m[2], /^ href="https?:\/\/[^"<>]*" rel="nofollow noopener noreferrer" target="_blank"$/, input);
    }
  }
});

test("allowed tags survive and the rest are stripped with their text kept", () => {
  const r = analyze(`<p>Hi <b>there</b> <em>you</em></p><h2>Links</h2><ul><li><a href="https://a.com">A</a></li></ul>`);
  assert.match(r.appleHtml, /^<p>Hi <b>there<\/b> <em>you<\/em><\/p>/);
  assert.match(r.appleHtml, /Links/);
  assert.match(r.appleHtml, /<ul><li><a href="https:\/\/a.com"/);
  assert.ok(r.warnings.some((w) => w.code === "unsupported-tags" && w.message.includes("<h2>")));
});

test("unclosed tags are closed and a new <p> ends the open one", () => {
  const { html } = sanitizeApple(`<p>one<p>two<b>bold`);
  assert.equal(html, `<p>one</p><p>two<b>bold</b></p>`);
});

test("Spotify text strips tags, keeps link text and collapses whitespace", () => {
  assert.equal(spotifyText(`<p>Hello   <a href="https://x.com">my   site</a></p>\n\n\n<p>Bye</p>`), "Hello my site\nBye");
});

test("plain text turns blank lines into paragraphs for Apple", () => {
  const r = analyze("One.\nTwo.\n\nThree.");
  assert.equal(r.appleHtml, "<p>One.<br>Two.</p><p>Three.</p>");
  assert.equal(r.isHtml, false);
});

test("warnings: bare URLs, long text, no paragraphs, hidden link URLs, bad links", () => {
  const codes = (s) => analyze(s).warnings.map((w) => w.code);
  assert.ok(codes("Visit https://example.com/x today").includes("bare-urls"));
  assert.ok(!codes(`<a href="https://example.com/x">https://example.com/x</a>`).includes("bare-urls"));
  assert.ok(codes("word ".repeat(1000)).includes("too-long"));
  assert.ok(codes("word ".repeat(100)).includes("no-paragraphs"));
  assert.ok(codes(`<a href="https://example.com/x">click here</a>`).includes("hidden-link-urls"));
  assert.ok(codes(`<a href="javascript:x">click</a>`).includes("bad-links"));
  assert.deepEqual(analyze("").warnings, []);
});

test("list views are cut short on a word boundary", () => {
  const r = analyze("alpha ".repeat(100));
  assert.ok(r.appleList.length <= 151 && r.appleList.endsWith("…"));
  assert.ok(r.spotifyList.length <= 121 && r.spotifyList.endsWith("…"));
});

test("safeHref and decodeEntities", () => {
  assert.equal(safeHref(`href="https://a.com/?a=1&amp;b=2"`), "https://a.com/?a=1&b=2");
  assert.equal(safeHref(`href='mailto:hi@a.com'`), "mailto:hi@a.com");
  assert.equal(safeHref(`href="/relative"`), null);
  assert.equal(decodeEntities("&lt;b&gt; &#65;&#x42; &bogus;"), "<b> AB &bogus;");
});

test("raw notes keep the publisher's HTML and prefer content:encoded", () => {
  const xml = `<?xml version="1.0"?><rss xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel><title>S</title>
    <description>&lt;p&gt;Show&lt;/p&gt;</description>
    <item><title>E1</title><description>short</description><content:encoded><![CDATA[<p>Long <b>notes</b></p>]]></content:encoded></item>
    <item><title>E2</title><description><![CDATA[<p>Only desc</p>]]></description></item>
  </channel></rss>`;
  const r = parseRawNotes(xml);
  assert.equal(r.channel.html, "<p>Show</p>");
  assert.equal(r.episodes[0].html, "<p>Long <b>notes</b></p>");
  assert.equal(r.episodes[0].field, "content:encoded");
  assert.equal(r.episodes[1].html, "<p>Only desc</p>");
});
