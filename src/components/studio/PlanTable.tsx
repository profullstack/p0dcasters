import Link from "next/link";
import { PLANS, featureRows, yearlySaving, type Plan } from "@/lib/studio/plans";

/**
 * The Studio plans, as cards and as a comparison table. One rendering for
 * /studio and /pricing, so the two cannot disagree: every name, price, limit
 * and row comes from lib/studio/plans.ts and nothing is typed here.
 *
 * A paid plan's button goes to its checkout page (/studio/checkout/<plan>),
 * which shows the terms and asks a signed-out buyer to sign in and come back.
 * The styles are app/studio/studio.css.
 */
export function PlanTable({ current }: { current?: Plan["id"] }) {
  const plans = [PLANS.free, PLANS.solo, PLANS.studio];
  const rows = featureRows();
  return (
    <section id="plans" className="studio-plans">
      <h2>Plans</h2>
      <p className="muted">
        Paid once per term in crypto or PayPal through CoinPay. Nothing renews by itself: when a term ends you are back on
        Free and your existing tracks keep their expiry dates.
      </p>
      <ul className="subgrid-cards studio-plan-cards" style={{ "--card-rows": 5 } as React.CSSProperties}>
        {plans.map((p) => (
          <li key={p.id} className={`subgrid-card squircle studio-plan${p.id === "solo" ? " is-popular" : ""}`}>
            <h3>{p.name}</h3>
            <p className="studio-price">
              {p.price ? (
                <>
                  <b>${p.price.month}</b>/month <span className="muted">or ${p.price.year}/year (save {yearlySaving(p)}%)</span>
                </>
              ) : (
                <b>$0</b>
              )}
            </p>
            <p className="muted">{p.tagline}</p>
            <ul className="studio-plan-facts">
              {rows.slice(0, 5).map((r) => (
                <li key={r.label}>
                  {r.label}: <b>{r.value(p)}</b>
                </li>
              ))}
            </ul>
            <div>
              {current === p.id ? (
                <span className="studio-badge">Your plan</span>
              ) : p.price ? (
                <Link className="btn primary" href={`/studio/checkout/${p.id}`}>
                  Get {p.name}
                </Link>
              ) : (
                <Link className="btn" href="/login?next=/studio">
                  Start free
                </Link>
              )}
            </div>
          </li>
        ))}
      </ul>
      <div className="studio-table-wrap">
        <table className="studio-compare">
          <thead>
            <tr>
              <th scope="col">Everything</th>
              {plans.map((p) => (
                <th scope="col" key={p.id}>
                  {p.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.label}>
                <th scope="row">{r.label}</th>
                {plans.map((p) => (
                  <td key={p.id}>{r.value(p)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
