import type { Metadata } from "next";
import Link from "next/link";
import { currentUser } from "@/lib/auth/session";
import { effectivePlan, listApiKeys, secondsThisMonth } from "@/lib/studio/auth";
import { roomsOf, sessionView, sessionsOfRoom, siteBase } from "@/lib/studio/core";
import { q } from "@/lib/studio/db";
import { PAID, PLANS, featureRows, yearlySaving, type Plan } from "@/lib/studio/plans";
import { REFERRAL_PERCENT, couponsOf, referralCodeFor, referralCount } from "@/lib/studio/referrals";
import { ApiKeys, CopyLink, CreateRoom, DeleteSession, RoomSettings, Seats } from "@/components/studio/StudioForms";
import { Connections, PairuxRecordings, PublishToNixamp } from "@/components/studio/Outlets";
import { connectionsOf } from "@/lib/studio/connect";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Studio: record your podcast in the browser",
  description:
    "A podcast recorder that does one job: one permanent link per show, guests join from the browser, every voice is recorded on its own device and arrives as a separate track. No AI.",
  alternates: { canonical: "https://p0dcasters.com/studio" },
};

function size(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(b / 1024))} KB`;
}

function clock(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}h ${m}m` : `${m}:${String(sec).padStart(2, "0")}`;
}

function when(t: number): string {
  return new Date(t * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }) + " UTC";
}

function PlanTable({ current }: { current?: Plan["id"] }) {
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

function Landing() {
  return (
    <section className="studio-hero">
      <p className="studio-kicker">p0dcasters studio</p>
      <h1>Record the episode. Get every voice back on its own track.</h1>
      <p className="studio-lede">
        Make a room for your show and you get one link that never changes. Guests open it in a browser, type their name
        and talk: no account, no app. Each person&apos;s microphone is recorded on their own device at full quality and sent up
        every five seconds, so a shaky connection makes the call worse, never the recording, and a closed tab costs a few
        seconds at most. When you stop, every participant arrives as a separate file ready for your editor.
      </p>
      <ol className="studio-steps">
        <li>
          <b>Make a room.</b> One permanent link per show.
        </li>
        <li>
          <b>Send the link.</b> Guests join from Chrome, Edge, Firefox or Safari.
        </li>
        <li>
          <b>Press Record.</b> Every browser records itself and uploads as it goes.
        </li>
        <li>
          <b>Download the tracks.</b> One file per voice (and camera), and an email when they are ready.
        </li>
      </ol>
      <p className="muted small">No AI anywhere in the chain. Transcripts are coming to paid plans and will be labelled when they arrive.</p>
      <p className="studio-note">
        <b>Refer a podcaster, get {REFERRAL_PERCENT}% off.</b> Every account gets a referral link. When someone you send buys
        a Solo or Studio plan, you get a code for {REFERRAL_PERCENT}% off your next Studio purchase.
      </p>
    </section>
  );
}

export default async function StudioPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const user = await currentUser().catch(() => null);
  if (!user) {
    return (
      <div className="wrap studio">
        {params.referred ? (
          <p className="studio-note" role="status">
            A friend sent you here. Sign in and record your first episode free; Solo and Studio are there when you need more.
          </p>
        ) : null}
        <Landing />
        <p>
          <Link className="btn primary" href="/login?next=/studio">
            Sign in to make your first room
          </Link>{" "}
          <span className="muted small">Free: 1 hour a month, 1 guest, 30-day storage.</span>
        </p>
        <PlanTable />
      </div>
    );
  }

  const [eff, used, rooms, keys, refCode, coupons, referred, conns] = await Promise.all([
    effectivePlan(user),
    secondsThisMonth(user.id),
    roomsOf(user.id),
    listApiKeys(user.id),
    referralCodeFor(user.id),
    couponsOf(user.id),
    referralCount(user.id),
    connectionsOf(user.id),
  ]);
  const nixampLinked = conns.some((c) => c.provider === "nixamp" && c.connected);
  const pairuxLinked = conns.some((c) => c.provider === "pairux" && c.connected);
  const flash = connectFlash(params.connect);
  const seats = eff.plan.seats > 1 && eff.source === "own" ? (await q<{ email: string }>("SELECT email FROM studio_seats WHERE owner_id = ? ORDER BY created_at", [user.id])).map((r) => r.email) : [];
  const roomData = await Promise.all(
    rooms.map(async (room) => ({ room, sessions: await Promise.all((await sessionsOfRoom(room, 20)).map((s) => sessionView(s, room, { links: false }))) })),
  );
  const left = Math.max(0, eff.plan.minutesPerMonth * 60 - used);
  const base = siteBase();

  return (
    <div className="wrap studio">
      <header className="studio-dash-head">
        <div>
          <p className="studio-kicker">p0dcasters studio</p>
          <h1>Your studio</h1>
        </div>
        <div className="panel studio-plan-box">
          <p>
            <b>{eff.plan.name}</b>
            {eff.source === "seat" ? ` (a seat on ${eff.seatOwner}'s Studio plan)` : ""}
            {eff.expiresAt ? <span className="muted"> · until {new Date(eff.expiresAt * 1000).toLocaleDateString("en-US", { dateStyle: "medium" })}</span> : null}
          </p>
          <p className="muted small">
            {clock(used)} recorded this month · {Math.floor(left / 60)} of {eff.plan.minutesPerMonth} minutes left · tracks kept {eff.plan.retentionDays} days
          </p>
          {eff.plan.id === "free" ? (
            <p>
              <Link href="/studio/checkout/solo">Upgrade to Solo</Link> · <Link href="/studio/checkout/studio">Studio</Link>
            </p>
          ) : eff.source === "own" ? (
            <p className="small">
              <Link href={`/studio/checkout/${eff.plan.id}`}>Extend</Link>
              {eff.plan.id === "solo" ? (
                <>
                  {" "}
                  · <Link href="/studio/checkout/studio">Move to Studio</Link>
                </>
              ) : null}
            </p>
          ) : null}
        </div>
      </header>

      {params.paid ? (
        <p className="studio-note" role="status">
          Thanks. Your plan switches on as soon as CoinPay confirms the payment (usually a minute or two for crypto). Reload
          to see it.
        </p>
      ) : null}

      <section className="panel" id="connections">
        <h2>Publish and go live</h2>
        <p className="muted">
          Link nixamp and PairUX with OAuth (sign in with CoinPay on either side if that is how you use them). Then go live
          from a room while you record, and send finished sessions to your nixamp server. Unlinking revokes our access there.
        </p>
        <Connections initial={conns} flash={flash} />
        {pairuxLinked ? <PairuxRecordings /> : null}
      </section>

      <section className="panel">
        <h2>New room</h2>
        <CreateRoom />
        <p className="muted small">
          {rooms.length} of {eff.plan.rooms} room{eff.plan.rooms === 1 ? "" : "s"} on {eff.plan.name}.
        </p>
      </section>

      {roomData.length === 0 ? (
        <p className="empty">No rooms yet. Make one above and send its link to your guests.</p>
      ) : (
        roomData.map(({ room, sessions }) => (
          <section key={room.id} className="panel studio-room-card">
            <div className="studio-room-top">
              <div>
                <h2>{room.name}</h2>
                <p className="small">
                  <code>{`${base}/studio/r/${room.slug}`}</code>
                </p>
              </div>
              <div className="studio-inline">
                <CopyLink url={`${base}/studio/r/${room.slug}`} />
                <Link className="btn primary" href={`/studio/r/${room.slug}`}>
                  Open room
                </Link>
              </div>
            </div>
            <RoomSettings
              slug={room.slug}
              editorEmails={room.editor_emails ? room.editor_emails.split(",") : []}
              webhookUrl={room.webhook_url}
              webhookSecret={room.webhook_secret}
              brandName={room.brand_name}
              brandColor={room.brand_color}
              canWebhook={eff.plan.webhooks}
              canBrand={eff.plan.branding}
            />
            {sessions.length === 0 ? (
              <p className="muted">No recordings in this room yet.</p>
            ) : (
              <ol className="studio-sessions">
                {sessions.map((s) => (
                  <li key={s.id} id={s.id} className="studio-session">
                    <p>
                      <b>{when(s.startedAt)}</b> · {clock(s.durationSeconds)} ·{" "}
                      {s.status === "ready" ? "ready" : s.status === "recording" ? "recording now" : "finishing uploads"}
                      {s.expiresAt ? <span className="muted small"> · deleted {new Date(s.expiresAt * 1000).toLocaleDateString("en-US", { dateStyle: "medium" })}</span> : null}{" "}
                      <DeleteSession id={s.id} />{" "}
                      {nixampLinked && s.status === "ready" ? <PublishToNixamp id={s.id} /> : null}
                    </p>
                    {s.tracks.length === 0 ? (
                      <p className="muted small">No tracks were uploaded.</p>
                    ) : (
                      <ul className="studio-track-list">
                        {s.tracks.map((t) => (
                          <li key={t.id}>
                            {t.status === "ready" ? (
                              <a href={`/api/v1/studio/tracks/${t.id}/download`} download>
                                {t.participant} · {t.kind}
                              </a>
                            ) : (
                              <span>
                                {t.participant} · {t.kind}
                              </span>
                            )}{" "}
                            <span className="muted small">
                              {size(t.bytes)}
                              {t.offsetMs ? ` · joined at +${Math.round(t.offsetMs / 1000)}s` : ""} · {t.status === "ready" ? t.filename : t.status}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </section>
        ))
      )}

      {eff.plan.seats > 1 && eff.source === "own" && (
        <section className="panel">
          <h2>Seats</h2>
          <p className="muted">Teammates you add record with Solo limits on their own accounts, paid for by this plan.</p>
          <Seats seats={seats} max={eff.plan.seats} />
        </section>
      )}

      <section className="panel" id="referrals">
        <h2>Refer a podcaster, get {REFERRAL_PERCENT}% off</h2>
        <p className="muted">
          Send this link to another podcaster. When they buy a Solo or Studio plan, you get a single-use code for{" "}
          {REFERRAL_PERCENT}% off your next Studio purchase (either plan, monthly or yearly). One code per person who buys.
        </p>
        <div className="studio-inline">
          <code>{`${base}/studio/ref/${refCode}`}</code> <CopyLink url={`${base}/studio/ref/${refCode}`} label="Copy referral link" />
        </div>
        <p className="muted small">
          {referred} referral{referred === 1 ? "" : "s"} so far.
        </p>
        {coupons.length ? (
          <ul className="studio-track-list">
            {coupons.map((c) => (
              <li key={c.code}>
                <code>{c.code}</code> · {c.percent}% off ·{" "}
                {c.redeemed_at ? (
                  <span className="muted">used {new Date(c.redeemed_at * 1000).toLocaleDateString("en-US", { dateStyle: "medium" })}</span>
                ) : (
                  <>
                    <Link href={`/studio/checkout/solo?code=${c.code}`}>use on Solo</Link> ·{" "}
                    <Link href={`/studio/checkout/studio?code=${c.code}`}>use on Studio</Link>
                  </>
                )}
              </li>
            ))}
          </ul>
        ) : null}
      </section>

      <section className="panel">
        <h2>CLI and MCP</h2>
        <p className="muted">
          A personal key lets the <Link href="/cli">p0d CLI</Link> (<code>p0d studio rooms</code>, <code>p0d studio sessions &lt;room&gt;</code>,{" "}
          <code>p0d studio tracks &lt;session&gt;</code>, <code>p0d studio connect nixamp</code>, <code>p0d studio publish &lt;session&gt;</code>) and the <Link href="/mcp">MCP server</Link> list your rooms, sessions and
          track links. <code>p0d login</code> makes one for you through the browser; or make one here and send it as{" "}
          <code>Authorization: Bearer p0ds_…</code>.
        </p>
        <ApiKeys keys={keys} />
      </section>

      <PlanTable current={eff.source === "own" || eff.plan.id === "free" ? eff.plan.id : undefined} />
      <p className="muted small">Prices: {PAID.map((id) => `${PLANS[id].name} $${PLANS[id].price!.month}/mo or $${PLANS[id].price!.year}/yr`).join(", ")}.</p>
    </div>
  );
}

/** The ?connect=<provider>:<status> the OAuth callback lands with, in words. */
function connectFlash(raw: string | string[] | undefined): string | null {
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v) return null;
  const [p, status] = v.split(":");
  const name = p === "pairux" ? "PairUX" : p === "nixamp" ? "nixamp" : "That service";
  switch (status) {
    case "ok":
      return `${name} is linked.`;
    case "denied":
      return `${name} was not linked: you chose not to allow it.`;
    case "expired":
      return `That ${name} link took too long or was already used. Try Connect again.`;
    case "wrong_account":
      return `That ${name} link was started by a different p0dcasters account. Sign in as that account, or start again here.`;
    case "unavailable":
      return `${name} is not answering right now. Try again in a minute.`;
    default:
      return `${name} could not be linked. Try again.`;
  }
}
