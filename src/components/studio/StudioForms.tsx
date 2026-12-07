"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/** The small interactive pieces of the /studio dashboard. Each calls the API and refreshes the page. */

async function send(path: string, method: string, body?: unknown) {
  const r = await fetch(`/api/v1/studio${path}`, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || `Failed (${r.status})`);
  return j;
}

function useAction() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      router.refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return { busy, error, run };
}

export function CreateRoom() {
  const [name, setName] = useState("");
  const { busy, error, run } = useAction();
  return (
    <form
      className="studio-inline"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          await send("/rooms", "POST", { name });
          setName("");
        });
      }}
    >
      <label className="studio-field grow">
        <span>Show or room name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required placeholder="The Late Shift" />
      </label>
      <button className="btn primary" disabled={busy || !name.trim()}>Create room</button>
      {error && <p className="studio-error">{error}</p>}
    </form>
  );
}

export function CopyLink({ url, label = "Copy guest link" }: { url: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn"
      onClick={() => {
        void navigator.clipboard.writeText(url).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        });
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

export function DeleteSession({ id }: { id: string }) {
  const { busy, error, run } = useAction();
  return (
    <>
      <button
        type="button"
        className="linklike studio-danger"
        disabled={busy}
        onClick={() => {
          if (confirm("Delete this session and its tracks now? This cannot be undone.")) void run(() => send(`/sessions/${id}`, "DELETE"));
        }}
      >
        Delete session
      </button>
      {error && <span className="studio-error"> {error}</span>}
    </>
  );
}

export function RoomSettings(props: {
  slug: string;
  editorEmails: string[];
  webhookUrl: string | null;
  webhookSecret: string | null;
  brandName: string | null;
  brandColor: string | null;
  canWebhook: boolean;
  canBrand: boolean;
}) {
  const [editors, setEditors] = useState(props.editorEmails.join(", "));
  const [hook, setHook] = useState(props.webhookUrl ?? "");
  const [brandName, setBrandName] = useState(props.brandName ?? "");
  const [brandColor, setBrandColor] = useState(props.brandColor ?? "");
  const [saved, setSaved] = useState(false);
  const { busy, error, run } = useAction();
  return (
    <details className="studio-settings">
      <summary>Room settings</summary>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setSaved(false);
          void run(async () => {
            await send(`/rooms/${props.slug}`, "PATCH", {
              editorEmails: editors,
              ...(props.canWebhook ? { webhookUrl: hook || null } : {}),
              ...(props.canBrand ? { brandName: brandName || null, brandColor: brandColor || null } : {}),
            });
            setSaved(true);
          });
        }}
      >
        <label className="studio-field">
          <span>Also email these editors when tracks are ready</span>
          <input value={editors} onChange={(e) => setEditors(e.target.value)} placeholder="editor@example.com, producer@example.com" />
        </label>
        <label className="studio-field">
          <span>Webhook URL {props.canWebhook ? "" : "(Studio plan)"}</span>
          <input value={hook} onChange={(e) => setHook(e.target.value)} disabled={!props.canWebhook} placeholder="https://example.com/hooks/p0dcasters" />
        </label>
        {props.canWebhook && props.webhookSecret && (
          <p className="small muted">
            Signing secret (Standard Webhooks, header <code>webhook-signature</code>): <code className="studio-secret">{props.webhookSecret}</code>
          </p>
        )}
        <div className="studio-inline">
          <label className="studio-field grow">
            <span>Brand name on the room page {props.canBrand ? "" : "(Studio plan)"}</span>
            <input value={brandName} onChange={(e) => setBrandName(e.target.value)} disabled={!props.canBrand} maxLength={60} />
          </label>
          <label className="studio-field">
            <span>Colour</span>
            <input value={brandColor} onChange={(e) => setBrandColor(e.target.value)} disabled={!props.canBrand} placeholder="#a8442a" maxLength={7} />
          </label>
        </div>
        <div className="studio-inline">
          <button className="btn" disabled={busy}>Save</button>
          {saved && <span className="muted">Saved.</span>}
          <button
            type="button"
            className="linklike studio-danger"
            onClick={() => {
              if (confirm("Delete this room, every session in it and every track? This cannot be undone."))
                void run(() => send(`/rooms/${props.slug}`, "DELETE"));
            }}
          >
            Delete room
          </button>
        </div>
        {error && <p className="studio-error">{error}</p>}
      </form>
    </details>
  );
}

export function ApiKeys({ keys }: { keys: { id: string; label: string; created_at: number; last_used_at: number | null }[] }) {
  const [fresh, setFresh] = useState<string | null>(null);
  const { busy, error, run } = useAction();
  return (
    <div>
      {keys.length > 0 && (
        <ul className="studio-keys">
          {keys.map((k) => (
            <li key={k.id}>
              <code>{k.id}…</code> {k.label}{" "}
              <span className="muted small">
                made {new Date(k.created_at * 1000).toLocaleDateString()}
                {k.last_used_at ? `, last used ${new Date(k.last_used_at * 1000).toLocaleDateString()}` : ", never used"}
              </span>{" "}
              <button type="button" className="linklike studio-danger" onClick={() => void run(() => send("/keys", "DELETE", { id: k.id }))}>
                Revoke
              </button>
            </li>
          ))}
        </ul>
      )}
      {fresh && (
        <p className="studio-fresh">
          Your new key (shown once): <code className="studio-secret">{fresh}</code>
        </p>
      )}
      <button
        type="button"
        className="btn"
        disabled={busy}
        onClick={() =>
          void run(async () => {
            const j = await send("/keys", "POST", { label: "p0d CLI / MCP" });
            setFresh(j.key);
          })
        }
      >
        Make a key
      </button>
      {error && <p className="studio-error">{error}</p>}
    </div>
  );
}

export function Seats({ seats, max }: { seats: string[]; max: number }) {
  const [email, setEmail] = useState("");
  const { busy, error, run } = useAction();
  return (
    <div>
      <ul className="studio-keys">
        {seats.map((s) => (
          <li key={s}>
            {s}{" "}
            <button type="button" className="linklike studio-danger" onClick={() => void run(() => send("/seats", "DELETE", { email: s }))}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      {seats.length + 1 < max && (
        <form
          className="studio-inline"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              await send("/seats", "POST", { email });
              setEmail("");
            });
          }}
        >
          <label className="studio-field grow">
            <span>Add a teammate by email ({max - seats.length - 1} seat{max - seats.length - 1 === 1 ? "" : "s"} left)</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
          </label>
          <button className="btn" disabled={busy}>Add seat</button>
        </form>
      )}
      {error && <p className="studio-error">{error}</p>}
    </div>
  );
}
