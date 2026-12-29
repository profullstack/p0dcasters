import type { Metadata } from "next";
import { notFound } from "next/navigation";
import Link from "next/link";
import "@profullstack/checkout/checkout.css";
import { Checkout } from "@profullstack/checkout/react";
import { currentUser } from "@/lib/auth/session";
import { studioCheckout } from "@/lib/studio/billing";
import { PLANS } from "@/lib/studio/plans";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Buy p0dcasters Studio",
  robots: { index: false },
};

export default async function CheckoutPage({
  params,
  searchParams,
}: {
  params: Promise<{ tier: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { tier } = await params;
  if (tier !== "solo" && tier !== "studio") notFound();
  const query = await searchParams;
  const user = await currentUser().catch(() => null);
  const view = studioCheckout(tier).view({
    query: query as Record<string, string>,
    account: user ? { id: String(user.id), email: user.email } : null,
  });
  const other = tier === "solo" ? PLANS.studio : PLANS.solo;
  return (
    <div className="wrap studio-checkout">
      <Checkout view={view} />
      <p className="muted small studio-checkout-foot">
        Not the plan you wanted? <Link href={`/studio/checkout/${other.id}`}>{other.name} instead</Link> ·{" "}
        <Link href="/studio#plans">Compare plans</Link> · <Link href="/pricing">Pricing</Link>
      </p>
    </div>
  );
}
