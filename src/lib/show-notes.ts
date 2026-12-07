/**
 * "Preview your show notes": how a description is likely to look in Apple
 * Podcasts and Spotify, and what to fix before it ships.
 *
 * Pure, no dependencies, safe in the browser and on the server: the
 * /tools/show-notes-preview page runs it live as you type and
 * /api/v1/tools/show-notes-preview runs the same code.
 *
 * It is an approximation. Neither app publishes its renderer; what is modelled
 * here is the documented and widely observed behaviour:
 *   - Apple renders a small HTML subset (p, br, a, ul, ol, li, b, strong, i, em)
 *     and drops every other tag. Apple's RSS guide caps <description> at 4,000
 *     characters.
 *   - Spotify shows plain text: tags are stripped, whitespace collapses, and a
 *     link keeps its visible text only.
 *   - Both cut descriptions short in list views (a few lines).
 *
 * The sanitizer never filters the input string: it tokenizes it and builds new
 * markup from an allowlist, escaping every piece of text. No attribute survives
 * except an http(s)/mailto href on <a>, which is rebuilt and escaped. So the
 * output is safe to put in the page with innerHTML whatever was pasted.
 */

export const APPLE_TAGS = ["p", "br", "a", "ul", "ol", "li", "b", "strong", "i", "em"] as const;
const APPLE_SET = new Set<string>(APPLE_TAGS);

/** Tags whose content is dropped with them, never shown as text. */
const DROP_WITH_CONTENT = new Set([
  "script", "style", "iframe", "object", "embed", "template", "noscript", "svg", "math",
  "head", "title", "textarea", "select", "canvas", "video", "audio", "picture",
]);

/** Unsupported tags that still end a line of text when stripped. */
const BLOCK = new Set([
  "div", "section", "article", "header", "footer", "aside", "nav", "main", "blockquote",
  "h1", "h2", "h3", "h4", "h5", "h6", "pre", "hr", "table", "tr", "dl", "dt", "dd",
  "figure", "figcaption", "address", "p", "li", "ul", "ol", "br",
]);

const VOID = new Set(["br", "hr", "img", "wbr", "input", "meta", "link", "source", "track", "col", "area", "base", "param"]);

/** Approximate list-view cut-offs, in characters. Both apps cut by lines, not characters. */
export const APPLE_LIST_CHARS = 150;
export const SPOTIFY_LIST_CHARS = 120;
/** Apple's documented maximum for <description>. */
export const MAX_DESCRIPTION_CHARS = 4000;
/** The most input the tool will read. */
export const MAX_INPUT_CHARS = 100_000;

type Token =
  | { kind: "text"; text: string }
  | { kind: "open"; name: string; attrs: string; selfClosing: boolean }
  | { kind: "close"; name: string };

const TOKEN_RE =
  /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|<![^>]*>|<\?[^>]*>|<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>|<([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>|[^<]+|</g;

export function tokenize(input: string): Token[] {
  const out: Token[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(input))) {
    const raw = m[0];
    if (m[1] !== undefined) out.push({ kind: "text", text: m[1] });
    else if (m[2]) out.push({ kind: "close", name: m[2].toLowerCase() });
    else if (m[3]) {
      const attrs = m[4] ?? "";
      out.push({ kind: "open", name: m[3].toLowerCase(), attrs, selfClosing: /\/\s*$/.test(attrs) });
    } else if (raw.startsWith("<!") || raw.startsWith("<?")) continue;
    else out.push({ kind: "text", text: decodeEntities(raw) });
  }
  return out;
}

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…",
  mdash: "\u2014", ndash: "–", rsquo: "’", lsquo: "‘", rdquo: "”",
  ldquo: "“", copy: "©", reg: "®", trade: "™", bull: "•", middot: "·",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});?/gi, (whole, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "�";
      return String.fromCodePoint(code);
    }
    const v = NAMED[body.toLowerCase()];
    return v ?? whole;
  });
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** The href of an <a>, only when it is http(s) or mailto. */
export function safeHref(attrs: string): string | null {
  const m = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attrs);
  if (!m) return null;
  // Decode, then drop every control character and space a browser would ignore
  // inside a scheme ("java&#x09;script:"), before deciding what the scheme is.
  const href = decodeEntities(m[1] ?? m[2] ?? m[3] ?? "").replace(/[\u0000- \u007f-\u009f]/g, (c) => (c === " " ? "%20" : "")).trim();
  if (!/^(https?:\/\/|mailto:)/i.test(href)) return null;
  return href;
}

const URL_RE = /\bhttps?:\/\/[^\s<>"')\]]+/gi;

export type Warning = { level: "warn" | "info"; code: string; message: string };

export type Analysis = {
  /** Sanitized HTML for the Apple Podcasts preview. Safe for innerHTML. */
  appleHtml: string;
  /** Apple list view: the opening text, cut short. */
  appleList: string;
  /** Plain text as Spotify is likely to show it. */
  spotifyText: string;
  spotifyList: string;
  /** Visible characters, after tags are removed. */
  chars: number;
  isHtml: boolean;
  warnings: Warning[];
};

function cut(s: string, n: number): string {
  const flat = s.replace(/\s+/g, " ").trim();
  if (flat.length <= n) return flat;
  return flat.slice(0, n).replace(/\s+\S*$/, "") + "…";
}

/** Plain text with paragraphs made into HTML, for a description with no tags at all. */
function plainToHtml(s: string): string {
  return s
    .trim()
    .split(/\n\s*\n/)
    .map((para) => `<p>${para.trim().split(/\n/).map((l) => escapeHtml(l)).join("<br>")}</p>`)
    .join("");
}

/**
 * The Apple preview, and what stripping it found. Builds new markup from the
 * allowlist only; text is always escaped.
 */
export function sanitizeApple(input: string): { html: string; dropped: Map<string, number>; removed: Set<string>; attrs: boolean; bareUrls: string[]; hiddenLinks: { text: string; href: string }[]; badLinks: number } {
  let badLinks = 0;
  const dropped = new Map<string, number>();
  const removed = new Set<string>();
  let attrs = false;
  const bareUrls: string[] = [];
  const hiddenLinks: { text: string; href: string }[] = [];

  const out: string[] = [];
  // What is open in the output: an allowed tag, or "a-" for an <a> we dropped.
  const stack: string[] = [];
  let skip: string | null = null;
  let skipDepth = 0;
  let linkText: string[] | null = null;
  let linkHref = "";

  const closeTo = (name: string) => {
    const at = stack.lastIndexOf(name);
    if (at < 0) return;
    while (stack.length > at) {
      const t = stack.pop()!;
      if (t === "a") finishLink();
      if (t !== "a-") out.push(`</${t}>`);
    }
  };
  const finishLink = () => {
    if (linkText) {
      const text = linkText.join("").replace(/\s+/g, " ").trim();
      if (text && !/^(https?:\/\/|mailto:)/i.test(text) && !text.includes(linkHref.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, ""))) {
        hiddenLinks.push({ text, href: linkHref });
      }
    }
    linkText = null;
  };

  for (const tok of tokenize(input)) {
    if (skip) {
      if (tok.kind === "open" && tok.name === skip && !tok.selfClosing) skipDepth += 1;
      if (tok.kind === "close" && tok.name === skip && --skipDepth === 0) skip = null;
      continue;
    }
    if (tok.kind === "text") {
      const inLink = stack.includes("a");
      if (!inLink) for (const u of tok.text.match(URL_RE) ?? []) bareUrls.push(u);
      if (linkText) linkText.push(tok.text);
      out.push(escapeHtml(tok.text));
      continue;
    }
    if (tok.kind === "open") {
      if (DROP_WITH_CONTENT.has(tok.name)) {
        removed.add(tok.name);
        if (!tok.selfClosing && !VOID.has(tok.name)) {
          skip = tok.name;
          skipDepth = 1;
        }
        continue;
      }
      const rest = tok.name === "a" ? tok.attrs.replace(/(?:^|\s)href\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/i, "") : tok.attrs;
      if (/[^\s/]/.test(rest)) attrs = true;
      if (!APPLE_SET.has(tok.name)) {
        dropped.set(tok.name, (dropped.get(tok.name) ?? 0) + 1);
        if (BLOCK.has(tok.name)) out.push("<br>");
        continue;
      }
      if (tok.name === "br") {
        out.push("<br>");
        continue;
      }
      if (tok.name === "a") {
        const href = stack.includes("a") ? null : safeHref(tok.attrs);
        if (href) {
          out.push(`<a href="${escapeHtml(href)}" rel="nofollow noopener noreferrer" target="_blank">`);
          stack.push("a");
          linkText = [];
          linkHref = href;
        } else {
          if (!stack.includes("a")) badLinks += 1;
          stack.push("a-");
        }
        continue;
      }
      if (tok.selfClosing) continue;
      // A new paragraph or list item ends the one still open, as a browser would.
      if ((tok.name === "p" || tok.name === "li") && stack.includes(tok.name)) closeTo(tok.name);
      out.push(`<${tok.name}>`);
      stack.push(tok.name);
      continue;
    }
    // close
    if (tok.name === "a") {
      const at = Math.max(stack.lastIndexOf("a"), stack.lastIndexOf("a-"));
      if (at >= 0) closeTo(stack[at]);
      continue;
    }
    if (APPLE_SET.has(tok.name)) closeTo(tok.name);
    else if (BLOCK.has(tok.name) && !DROP_WITH_CONTENT.has(tok.name)) out.push("<br>");
  }
  while (stack.length) {
    const t = stack.pop()!;
    if (t === "a") finishLink();
    if (t !== "a-") out.push(`</${t}>`);
  }
  const html = out
    .join("")
    // Runs of line breaks from stripped blocks collapse to one blank line.
    .replace(/(?:\s*<br>\s*){3,}/g, "<br><br>")
    .replace(/^(?:\s*<br>)+|(?:<br>\s*)+$/g, "");
  return { html, dropped, removed, attrs, bareUrls, hiddenLinks, badLinks };
}

/** Plain text as Spotify is likely to show it. */
export function spotifyText(input: string): string {
  const parts: string[] = [];
  let skip: string | null = null;
  let skipDepth = 0;
  for (const tok of tokenize(input)) {
    if (skip) {
      if (tok.kind === "open" && tok.name === skip && !tok.selfClosing) skipDepth += 1;
      if (tok.kind === "close" && tok.name === skip && --skipDepth === 0) skip = null;
      continue;
    }
    if (tok.kind === "text") parts.push(tok.text);
    else if (tok.kind === "open" && DROP_WITH_CONTENT.has(tok.name)) {
      if (!tok.selfClosing && !VOID.has(tok.name)) {
        skip = tok.name;
        skipDepth = 1;
      }
    } else if (BLOCK.has(tok.name)) parts.push("\n");
    else parts.push("");
  }
  return parts
    .join("")
    .replace(/[ \t\f\r ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

export function analyze(raw: string): Analysis {
  const input = (raw ?? "").slice(0, MAX_INPUT_CHARS);
  const isHtml = /<\/?[a-zA-Z][a-zA-Z0-9-]*(\s[^>]*)?\/?>/.test(input);
  const source = isHtml ? input : plainToHtml(input);
  const s = sanitizeApple(source);
  const spotify = spotifyText(source);
  const chars = spotify.length;
  const warnings: Warning[] = [];

  if (!input.trim()) {
    return { appleHtml: "", appleList: "", spotifyText: "", spotifyList: "", chars: 0, isHtml: false, warnings };
  }

  if (s.removed.size) {
    warnings.push({
      level: "warn",
      code: "removed",
      message: `Removed with their content: ${[...s.removed].map((t) => `<${t}>`).join(", ")}. Neither app runs scripts or embeds media from show notes.`,
    });
  }
  if (s.dropped.size) {
    const list = [...s.dropped.keys()].map((t) => `<${t}>`).join(", ");
    warnings.push({
      level: "warn",
      code: "unsupported-tags",
      message: `Apple does not render ${list}; the text stays but the formatting is lost. Supported: ${APPLE_TAGS.map((t) => `<${t}>`).join(" ")}.`,
    });
  }
  if (s.badLinks) {
    warnings.push({ level: "warn", code: "bad-links", message: `${s.badLinks} link${s.badLinks > 1 ? "s" : ""} without an http(s) or mailto address ${s.badLinks > 1 ? "were" : "was"} shown as plain text.` });
  }
  if (s.attrs) {
    warnings.push({ level: "info", code: "attributes", message: "Inline styles, classes and other attributes are ignored. Only a link's href is kept." });
  }
  // One paragraph (or none) holding more than a few lines of text.
  const breaks = (source.match(/<(p|br|li)\b/gi) ?? []).length;
  if (chars > 400 && breaks <= 1) {
    warnings.push({ level: "warn", code: "no-paragraphs", message: "No paragraph breaks: over 400 characters in one block is hard to read. Use <p> or blank lines." });
  }
  if (isHtml && /\n\s*\n/.test(input) && !/<(p|br)\b/i.test(input)) {
    warnings.push({ level: "warn", code: "newlines-in-html", message: "Blank lines inside HTML do not make paragraphs; Apple joins them. Use <p> or <br>." });
  }
  if (chars > MAX_DESCRIPTION_CHARS) {
    warnings.push({ level: "warn", code: "too-long", message: `${chars.toLocaleString("en-US")} characters. Apple documents a ${MAX_DESCRIPTION_CHARS.toLocaleString("en-US")} character limit for descriptions; the rest may be cut.` });
  } else if (chars > 2000) {
    warnings.push({ level: "info", code: "long", message: `${chars.toLocaleString("en-US")} characters. Long notes are fine, but only the first line or two show in list views.` });
  }
  const bare = [...new Set(s.bareUrls)];
  if (bare.length) {
    warnings.push({
      level: "warn",
      code: "bare-urls",
      message: `${bare.length} bare URL${bare.length > 1 ? "s" : ""} (${bare.slice(0, 3).join(", ")}${bare.length > 3 ? ", ..." : ""}). Wrap ${bare.length > 1 ? "them" : "it"} in <a href> so Apple shows a link; Spotify shows the address as text either way.`,
    });
  }
  if (s.hiddenLinks.length) {
    const first = s.hiddenLinks[0];
    warnings.push({
      level: "info",
      code: "hidden-link-urls",
      message: `Spotify keeps only a link's text: "${cut(first.text, 40)}" loses ${cut(first.href, 60)}${s.hiddenLinks.length > 1 ? ` (and ${s.hiddenLinks.length - 1} more)` : ""}. Put important addresses in the text itself.`,
    });
  }
  const opening = cut(spotify, APPLE_LIST_CHARS);
  if (chars > APPLE_LIST_CHARS && /^(https?:\/\/|in this episode|welcome to|this episode is sponsored|sponsored by)/i.test(spotify)) {
    warnings.push({ level: "info", code: "weak-opening", message: `List views show only the opening: "${opening}". Lead with what the episode is about.` });
  }

  return {
    appleHtml: s.html,
    appleList: opening,
    spotifyText: spotify,
    spotifyList: cut(spotify, SPOTIFY_LIST_CHARS),
    chars,
    isHtml,
    warnings,
  };
}
