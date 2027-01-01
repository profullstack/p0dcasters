"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type Reply = { ok?: boolean; error?: string; message?: string; publish?: string; expiresAt?: string; url?: string; result?: string };

async function send(url: string, method: string, body: unknown): Promise<Reply> {
  try {
    const res = await fetch(url, { method, headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(body) });
    return (await res.json()) as Reply;
  } catch {
    return { ok: false, error: "We could not reach the server. Try again." };
  }
}

/** Get a code, publish it in one of three places, have it checked. */
export function ClaimSteps({ slug, blocked, dnsName, fileUrl, feedUrl, pending }: { slug: string; blocked: string | null; dnsName: string; fileUrl: string; feedUrl: string; pending: boolean }) {
  const api = `/api/podcast/${encodeURIComponent(slug)}/claim`;
  const router = useRouter();
  const [code, setCode] = useState<string | null>(null);
  const [started, setStarted] = useState(pending);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ bad: boolean; text: string } | null>(null);

  async function act(body: Record<string, string>) {
    setBusy(true);
    setNote(null);
    const r = await send(api, "POST", body);
    setBusy(false);
    if (!r.ok) return setNote({ bad: true, text: r.error ?? "That did not work." });
    if (r.publish) {
      setCode(r.publish);
      setStarted(true);
    }
    if (r.message) setNote({ bad: false, text: r.message });
    if (r.result) router.refresh();
  }
  const check = (method: string) => (
    <button className="btn small" type="button" disabled={busy} onClick={() => act({ action: "verify", method })}>
      {busy ? "Checking…" : "Check now"}
    </button>
  );

  return (
    <section className="panel">
      <h2>Prove it is yours</h2>
      <p>Get a code, put it somewhere only the show&apos;s owner can, and have us look. It is free. An email address in the feed is not enough, because anyone can read it.</p>
      <button className="btn primary" type="button" disabled={busy} onClick={() => act({ action: "start" })}>
        {started ? "Get a new code" : "Get my code"}
      </button>
      {code && (
        <div className="claim-code">
          <p>Copy this line now. It is shown once, works once, and lasts 24 hours.</p>
          <pre><code>{code}</code></pre>
        </div>
      )}
      {started && !code && <p className="muted" style={{ marginTop: 12 }}>You already have a code. If you published it, check it below. If you lost it, get a new one.</p>}
      {started && (
        <ul className="claim-ways">
          <li>
            <h3>In the feed</h3>
            <p>Put the line in the show&apos;s description, or in the newest episode&apos;s. You can take it out again once it is verified.</p>
            <p className="muted small">We read {feedUrl}</p>
            {check("feed")}
          </li>
          {blocked ? (
            <li>
              <h3>On the site, or in DNS</h3>
              <p className="muted">{blocked}</p>
            </li>
          ) : (
            <>
              <li>
                <h3>On the show&apos;s site</h3>
                <p>Put the line in a text file at the address below, or in your home page&apos;s head as a meta tag named profullstack-claim.</p>
                <p className="muted small">{fileUrl}</p>
                {check("site")}
              </li>
              <li>
                <h3>In DNS</h3>
                <p>Add the line as a TXT record. New records can take a while to show up.</p>
                <p className="muted small">{dnsName}</p>
                {check("dns")}
              </li>
            </>
          )}
        </ul>
      )}
      {note && <p role="status" className={note.bad ? "auth-error" : "muted"}>{note.text}</p>}
    </section>
  );
}

export type ListingField = { name: "description" | "author" | "category" | "language"; label: string; value: string; edited: boolean };

/** Correct the listing. Only what changed is sent; "Use the feed's" hands a field back. */
export function ListingForm({ slug, fields }: { slug: string; fields: ListingField[] }) {
  const router = useRouter();
  const [values, setValues] = useState<Record<string, string>>(Object.fromEntries(fields.map((f) => [f.name, f.value])));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ bad: boolean; text: string } | null>(null);

  async function put(body: Record<string, string | null>, done: string) {
    setBusy(true);
    const r = await send(`/api/podcast/${encodeURIComponent(slug)}/listing`, "PUT", body);
    setBusy(false);
    setNote(r.ok ? { bad: false, text: done } : { bad: true, text: r.error ?? "Not saved." });
    if (r.ok) router.refresh();
  }
  const changed = Object.fromEntries(fields.filter((f) => values[f.name] !== f.value).map((f) => [f.name, values[f.name]]));

  return (
    <section className="panel auth">
      <h2>Correct the listing</h2>
      <p>These show everywhere the show is listed. The title, artwork and links come from your feed; change them there.</p>
      {fields.map((f) => (
        <div key={f.name}>
          <label htmlFor={`listing-${f.name}`}>{f.label}</label>
          {f.name === "description" ? (
            <textarea id={`listing-${f.name}`} rows={8} maxLength={4000} style={{ minHeight: 160 }} value={values[f.name]} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} />
          ) : (
            <input id={`listing-${f.name}`} type="text" maxLength={200} value={values[f.name]} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} />
          )}
          {f.edited && (
            <button className="btn small" type="button" disabled={busy} onClick={() => put({ [f.name]: null }, `${f.label} follows your feed again.`)}>
              Use the feed&apos;s {f.label.toLowerCase()}
            </button>
          )}
        </div>
      ))}
      <button className="btn primary" type="button" disabled={busy || !Object.keys(changed).length} onClick={() => put(changed, "Saved.")}>
        {busy ? "Saving…" : "Save"}
      </button>
      {note && <p role="status" className={note.bad ? "auth-error" : "muted"}>{note.text}</p>}
    </section>
  );
}

export function BuyFeatured({ slug, label }: { slug: string; label: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function go() {
    setBusy(true);
    const r = await send(`/api/podcast/${encodeURIComponent(slug)}/featured`, "POST", {});
    if (r.ok && r.url) return window.location.assign(r.url);
    setBusy(false);
    setError(r.error ?? "That did not work. Nothing was charged.");
  }
  return (
    <>
      <button className="btn primary" type="button" disabled={busy} onClick={go}>
        {busy ? "Opening the payment page…" : label}
      </button>
      {error && <p role="status" className="auth-error">{error}</p>}
    </>
  );
}

/** Staff: one text box and the buttons that send it. */
export function StaffAction({ body, field, placeholder, actions }: { body: Record<string, string>; field: string; placeholder: string; actions: { label: string; with?: Record<string, string> }[] }) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function act(extra: Record<string, string> = {}) {
    setBusy(true);
    const r = await send("/api/admin/claims", "POST", { ...body, ...extra, [field]: text });
    setBusy(false);
    if (r.ok) router.refresh();
    else setError(r.error ?? "That did not work.");
  }
  return (
    <div className="review-actions">
      <input type="text" aria-label={placeholder} placeholder={placeholder} maxLength={500} value={text} onChange={(e) => setText(e.target.value)} disabled={busy} />
      <div className="actions">
        {actions.map((a) => (
          <button key={a.label} type="button" className="btn small" disabled={busy} onClick={() => act(a.with)}>
            {a.label}
          </button>
        ))}
      </div>
      {error && <p className="auth-error">{error}</p>}
    </div>
  );
}
