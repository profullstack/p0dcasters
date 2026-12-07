import { shareRow } from "@/lib/guided";

const SITE = "https://p0dcasters.com";

/**
 * Share on the networks, one plain link each: X, Bluesky, W3BS Social,
 * Mastodon, LinkedIn, Reddit, Hacker News and the rest of the house list from
 * @profullstack/bulk-submit/share. The text is "<title>, found on p0dcasters.com".
 *
 * A server component on purpose: every link is an ordinary <a href> to the
 * network's own compose page, so the row works with JavaScript off. The Share
 * button beside it keeps the device share sheet and the copied link.
 */
export default function ShareRow({ url, title, label = "Share on" }: { url: string; title: string; label?: string }) {
  const links = shareRow({ url, title, base: SITE });
  return (
    <nav className="share-row" aria-label="Share on social networks">
      <span className="share-row-label">{label}</span>
      {links.map((link) => (
        <a
          key={link.id}
          data-sh={link.id}
          href={link.href}
          target="_blank"
          rel="noopener nofollow"
          title={`Share on ${link.label}`}
        >
          {link.label}
        </a>
      ))}
    </nav>
  );
}
