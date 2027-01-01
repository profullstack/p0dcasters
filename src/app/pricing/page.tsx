import type { Metadata } from "next";
import Link from "next/link";
import { PlanTable } from "@/components/studio/PlanTable";
import { OFFER } from "@/lib/conversions/offer";
import { PAID, PLANS } from "@/lib/studio/plans";

/**
 * p0dcasters.com/pricing: what costs money here, for anyone, signed in or not.
 *
 * Two things are sold: Studio (lib/studio/billing.ts) and a featured week for a
 * show its owner has claimed (lib/conversions/offer.ts). This page is the
 * Studio plan table and the path to buy: every plan, price, limit and row comes
 * from lib/studio/plans.ts through <PlanTable>, and each paid plan's button goes
 * to the checkout that already exists, /studio/checkout/<plan>. That page needs
 * an account: signed out, its button reads "Sign in to buy" and comes back to
 * the same checkout after /login.
 *
 * It reads no session and no database, so it renders the same for everybody.
 */
export const metadata: Metadata = {
  title: "Pricing",
  description: `What p0dcasters costs: the podcast directory is free, Studio, the podcast recorder in the browser, has a Free plan and paid plans, and featuring a show you own is $${OFFER.priceCents / 100} for ${OFFER.days} days.`,
  alternates: { canonical: "https://p0dcasters.com/pricing" },
};

export default function PricingPage() {
  const paid = PAID.map((id) => PLANS[id].name);
  const paidNames = new Intl.ListFormat("en", { type: "conjunction" }).format(paid);
  return (
    <div className="wrap studio">
      <section className="studio-hero">
        <p className="studio-kicker">p0dcasters</p>
        <h1>Pricing</h1>
        <p className="studio-lede">
          The directory is free: searching, listening, following shows and adding a show cost nothing. What is sold is{" "}
          <Link href="/studio">Studio</Link>, the podcast recorder that runs in the browser. It has a {PLANS.free.name} plan
          and {paid.length} paid plans, {paidNames}.
        </p>
      </section>
      <PlanTable />
      <p className="muted small">
        Buying a plan needs an account. A plan&apos;s button opens its checkout page, where you pick a month or a year.
        Signed out, that page asks you to sign in and brings you back to it.
      </p>
      <h2>Feature your show</h2>
      <p>
        ${OFFER.priceCents / 100} once for {OFFER.days} days on <Link href="/podcasts">the podcasts page</Link>, marked &quot;Sponsored&quot;. At most{" "}
        {OFFER.slotsPerDay} shows a day. It does not renew, it does not change where your show ranks, and we cannot promise
        listens. Open your show&apos;s page, claim it free, then choose your week.
      </p>
    </div>
  );
}
