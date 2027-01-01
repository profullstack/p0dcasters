import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { currentUser } from "@/lib/auth/session";
import { isAdmin } from "@/lib/review";
import { openDisputes } from "@/lib/conversions/claims";
import { ordersForStaff } from "@/lib/conversions/placements";
import { StaffAction } from "@/components/ClaimPanels";
import TimeAgo from "@/components/TimeAgo";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Claims", robots: { index: false, follow: false } };

/** What needs a person: two people with proof for one show, and money to send back. Like /admin/submissions, a 404 for anyone else. */
export default async function Claims() {
  if (!isAdmin(await currentUser())) notFound();
  const [disputes, orders] = await Promise.all([openDisputes(), ordersForStaff()]);
  return (
    <div className="wrap">
      <section className="prose review">
        <h1 style={{ fontSize: 31, margin: "0 0 6px", letterSpacing: "-0.02em" }}>Claims</h1>
        <h2>Disputes</h2>
        {disputes.length === 0 && <p className="muted">None open.</p>}
        {disputes.map((d) => (
          <article className="review-item" key={d.id}>
            <p>
              <Link href={`/podcast/${d.slug}`}>{d.slug}</Link>: <b>{d.claimant_email}</b> proved it by {d.method} <TimeAgo unix={d.created_at} />. Held by{" "}
              <b>{d.owner_email}</b> ({d.owner_method}).
            </p>
            <StaffAction body={{ dispute: d.id }} field="note" placeholder="Note (optional)" actions={[{ label: "Give it to the claimant", with: { decision: "grant" } }, { label: "Keep the holder", with: { decision: "decline" } }]} />
          </article>
        ))}
        <h2>Placements</h2>
        {orders.length === 0 && <p className="muted">No refunds due.</p>}
        {orders.map((o) => (
          <article className="review-item" key={o.id}>
            <p>
              <Link href={`/podcast/${o.slug}`}>{o.slug}</Link>: <b>{o.status}</b>, ${(Number(o.paid_cents ?? 0) / 100).toFixed(2)} from {o.email}. {o.reason}
              {o.staff_note ? ` Note: ${o.staff_note}.` : ""}
            </p>
            <p className="small muted">Order {o.id} · payment {o.payment_ref}</p>
            {o.status === "refund_due" && (
              <StaffAction body={{ refund: o.id }} field="reference" placeholder="CoinPay refund reference" actions={[{ label: "Record the refund" }]} />
            )}
          </article>
        ))}
      </section>
    </div>
  );
}
