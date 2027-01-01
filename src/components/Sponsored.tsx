import type { Podcast } from "@/lib/db";
import Card from "@/components/Card";
import { sponsoredToday } from "@/lib/conversions/placements";

/** A paid listing, as readers see it. The same card the owner is shown before buying. */
export function SponsoredCard({ p }: { p: Podcast }) {
  return (
    <div className="sponsored">
      <span className="sponsored-label">Sponsored</span>
      <Card p={p} />
    </div>
  );
}

/** Today's paid listings, apart from every ranked list. Nothing at all when there are none. */
export default async function SponsoredRow() {
  const shows = await sponsoredToday().catch((e) => {
    console.error("[placements] sponsored row:", e instanceof Error ? e.message : e);
    return [];
  });
  if (!shows.length) return null;
  return (
    <section aria-label="Sponsored podcasts">
      <div className="grid">
        {shows.map((p) => (
          <SponsoredCard key={p.slug} p={p} />
        ))}
      </div>
    </section>
  );
}
