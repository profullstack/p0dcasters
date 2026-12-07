"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Studio x nixamp / PairUX, in the browser.
 *   Connections       the linked-accounts card on /studio
 *   PublishToNixamp   a finished session -> plays on your nixamp server
 *   PairuxRecordings  PairUX's own recordings, listed on demand
 *   LivePanel         in the room, owner only: the mix of everyone -> nixamp (relayed) or PairUX (LiveKit)
 */

type Conn = { provider: "nixamp" | "pairux"; name: string; blurb: string; connected: boolean; account: string | null; connectUrl: string };

const api = (path: string, init?: RequestInit) =>
  fetch(`/api/v1/studio${path}`, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });

async function errorOf(r: Response): Promise<string> {
  const j = (await r.json().catch(() => null)) as { message?: string; error?: string } | null;
  return j?.message || j?.error || `HTTP ${r.status}`;
}

export function Connections({ initial, flash }: { initial: Conn[]; flash?: string | null }) {
  const [conns, setConns] = useState(initial);
  const [busy, setBusy] = useState<string | null>(null);
  async function unlink(p: string) {
    if (!confirm(`Unlink ${p}? Studio stops publishing and going live there.`)) return;
    setBusy(p);
    await api(`/connections/${p}`, { method: "DELETE" });
    setConns((cs) => cs.map((c) => (c.provider === p ? { ...c, connected: false, account: null } : c)));
    setBusy(null);
  }
  return (
    <>
      {flash ? (
        <p className="studio-note" role="status">
          {flash}
        </p>
      ) : null}
      <ul className="studio-connections">
        {conns.map((c) => (
          <li key={c.provider}>
            <p>
              <b>{c.name}</b>{" "}
              {c.connected ? <span className="muted small">linked{c.account ? ` as ${c.account}` : ""}</span> : <span className="muted small">not linked</span>}
            </p>
            <p className="muted small">{c.blurb}</p>
            {c.connected ? (
              <button className="btn ghost" onClick={() => unlink(c.provider)} disabled={busy === c.provider}>
                Unlink
              </button>
            ) : (
              <a className="btn" href={`/studio/connect/${c.provider}`}>
                Connect {c.name}
              </a>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

export function PublishToNixamp({ id }: { id: string }) {
  const [servers, setServers] = useState<{ id: string; name: string }[] | null>(null);
  const [server, setServer] = useState("");
  const [state, setState] = useState<string | null>(null);
  async function open() {
    setState("Loading your nixamp servers…");
    const r = await api("/connections/nixamp/servers");
    if (!r.ok) return setState(await errorOf(r));
    const j = (await r.json()) as { servers: { id: string; name: string }[] };
    setServers(j.servers);
    setServer(j.servers[0]?.id ?? "");
    setState(j.servers.length ? null : "Your nixamp account has no server yet.");
  }
  async function publish() {
    setState("Publishing…");
    const r = await api(`/sessions/${id}/publish`, { method: "POST", body: JSON.stringify({ to: "nixamp", server }) });
    if (!r.ok) return setState(await errorOf(r));
    const j = (await r.json()) as { server: string; published: unknown[] };
    setState(`Playing ${j.published.length} track${j.published.length === 1 ? "" : "s"} on ${j.server}.`);
  }
  if (!servers) {
    return (
      <span className="studio-inline">
        <button className="btn ghost small" onClick={open}>
          Publish to nixamp
        </button>
        {state ? <span className="muted small">{state}</span> : null}
      </span>
    );
  }
  return (
    <span className="studio-inline">
      {servers.length > 1 ? (
        <select value={server} onChange={(e) => setServer(e.target.value)} aria-label="nixamp server">
          {servers.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      ) : null}
      {servers.length ? (
        <button className="btn small" onClick={publish}>
          Publish{servers.length === 1 ? ` to ${servers[0].name}` : ""}
        </button>
      ) : null}
      {state ? <span className="muted small">{state}</span> : null}
    </span>
  );
}

type Rec = { id: string; subject: string | null; status: string; duration_seconds: number | null; playback_url: string | null };

export function PairuxRecordings() {
  const [recs, setRecs] = useState<Rec[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  async function load() {
    setErr(null);
    const r = await api("/connections/pairux/recordings");
    if (!r.ok) return setErr(await errorOf(r));
    setRecs(((await r.json()) as { recordings: Rec[] }).recordings);
  }
  return (
    <div>
      <button className="btn ghost" onClick={load}>
        {recs ? "Refresh" : "Show my PairUX recordings"}
      </button>
      {err ? <p className="muted small">{err}</p> : null}
      {recs && !recs.length ? <p className="muted small">No PairUX recordings yet.</p> : null}
      {recs?.length ? (
        <ul className="studio-track-list">
          {recs.map((r) => (
            <li key={r.id}>
              {r.playback_url ? (
                <a href={r.playback_url} target="_blank" rel="noopener">
                  {r.subject || "Untitled"}
                </a>
              ) : (
                <span>{r.subject || "Untitled"}</span>
              )}{" "}
              <span className="muted small">
                {r.status}
                {r.duration_seconds ? ` · ${Math.round(r.duration_seconds / 60)} min` : ""}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ---- live ---------------------------------------------------------------------

type Live = { provider: "nixamp" | "pairux"; listenUrl: string; startedAt?: number };

function pickLiveMime(): string {
  for (const m of ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/webm", "audio/mp4"]) {
    if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
  }
  return "";
}

/**
 * Owner only. Mixes the host's mic and every guest's call audio in WebAudio,
 * then sends that one stream out: to nixamp as 1 s MediaRecorder chunks
 * through our relay (the nixamp token never reaches the browser), or to
 * PairUX by publishing it into the LiveKit room `go_live` opened.
 * Independent of Record: you can go live without recording and vice versa.
 */
export function LivePanel({ slug, local, remote }: { slug: string; local: MediaStream | null; remote: Record<string, MediaStream> }) {
  const [conns, setConns] = useState<Conn[]>([]);
  const [live, setLive] = useState<Live | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const destRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const sourcesRef = useRef<Map<string, MediaStreamAudioSourceNode>>(new Map());
  const stopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    void (async () => {
      const [c, l] = await Promise.all([api("/connections"), api(`/rooms/${slug}/live`)]);
      if (c.ok) setConns(((await c.json()) as { connections: Conn[] }).connections);
      if (l.ok) setLive(((await l.json()) as { live: Live | null }).live);
    })();
  }, [slug]);

  // Keep the mix in step with who is in the call.
  const syncMix = useCallback(() => {
    const ctx = ctxRef.current;
    const dest = destRef.current;
    if (!ctx || !dest) return;
    const want = new Map<string, MediaStream>();
    if (local?.getAudioTracks().length) want.set("local", local);
    for (const [id, s] of Object.entries(remote)) if (s.getAudioTracks().length) want.set(id, s);
    for (const [id, node] of sourcesRef.current) {
      if (!want.has(id) || node.mediaStream !== want.get(id)) {
        node.disconnect();
        sourcesRef.current.delete(id);
      }
    }
    for (const [id, s] of want) {
      if (sourcesRef.current.has(id)) continue;
      const node = ctx.createMediaStreamSource(s);
      node.connect(dest);
      sourcesRef.current.set(id, node);
    }
  }, [local, remote]);
  useEffect(syncMix, [syncMix]);

  useEffect(() => () => stopRef.current?.(), []);

  function mix(): MediaStream {
    const ctx = new AudioContext();
    ctxRef.current = ctx;
    destRef.current = ctx.createMediaStreamDestination();
    syncMix();
    return destRef.current.stream;
  }

  function teardown() {
    for (const n of sourcesRef.current.values()) n.disconnect();
    sourcesRef.current.clear();
    void ctxRef.current?.close().catch(() => {});
    ctxRef.current = null;
    destRef.current = null;
  }

  async function goLive(provider: "nixamp" | "pairux") {
    setBusy(true);
    setErr(null);
    try {
      const r = await api(`/rooms/${slug}/live`, { method: "POST", body: JSON.stringify({ action: "start", provider }) });
      if (!r.ok) throw new Error(await errorOf(r));
      const { live: start } = (await r.json()) as {
        live: { provider: "nixamp"; chunkUrl: string; listenUrl: string } | { provider: "pairux"; url: string; token: string; liveUrl: string; sessionId: string };
      };
      const stream = mix();
      if (start.provider === "nixamp") {
        const mime = pickLiveMime();
        const rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 96_000 });
        let chain = Promise.resolve();
        let failed = false;
        rec.ondataavailable = (e) => {
          if (!e.data.size || failed) return;
          chain = chain.then(async () => {
            const res = await fetch(start.chunkUrl, { method: "POST", headers: { "content-type": rec.mimeType || "audio/webm" }, body: e.data });
            if (!res.ok) {
              failed = true;
              setErr(`nixamp stopped taking audio: ${await errorOf(res)}`);
            }
          });
        };
        rec.start(1000);
        stopRef.current = () => {
          if (rec.state !== "inactive") rec.stop();
          teardown();
        };
        setLive({ provider: "nixamp", listenUrl: start.listenUrl });
      } else {
        const { Room, Track } = await import("livekit-client");
        const lk = new Room();
        await lk.connect(start.url, start.token);
        await lk.localParticipant.publishTrack(stream.getAudioTracks()[0], { source: Track.Source.Microphone, name: "p0dcasters-mix" });
        const beat = setInterval(() => void api(`/rooms/${slug}/live`, { method: "POST", body: JSON.stringify({ action: "heartbeat" }) }), 30_000);
        stopRef.current = () => {
          clearInterval(beat);
          void lk.disconnect();
          teardown();
        };
        setLive({ provider: "pairux", listenUrl: start.liveUrl });
      }
    } catch (e) {
      stopRef.current?.();
      stopRef.current = null;
      await api(`/rooms/${slug}/live`, { method: "POST", body: JSON.stringify({ action: "stop" }) }).catch(() => null);
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function endLive() {
    setBusy(true);
    stopRef.current?.();
    stopRef.current = null;
    await api(`/rooms/${slug}/live`, { method: "POST", body: JSON.stringify({ action: "stop" }) }).catch(() => null);
    setLive(null);
    setBusy(false);
  }

  const linked = conns.filter((c) => c.connected);
  return (
    <div className="studio-live panel">
      {live ? (
        <p>
          <b>● Live on {live.provider === "nixamp" ? "nixamp" : "PairUX"}</b>{" "}
          <a href={live.listenUrl} target="_blank" rel="noopener">
            listen link
          </a>{" "}
          <button className="btn studio-stop" onClick={endLive} disabled={busy}>
            End live
          </button>
          {!stopRef.current ? <span className="muted small"> (started in another tab; End live stops it)</span> : null}
        </p>
      ) : linked.length ? (
        <p className="studio-inline">
          {linked.map((c) => (
            <button key={c.provider} className="btn" onClick={() => goLive(c.provider)} disabled={busy}>
              Go live on {c.name}
            </button>
          ))}
          <span className="muted small">Sends everyone&apos;s audio, mixed. Recording is separate.</span>
        </p>
      ) : (
        <p className="muted small">
          Connect <a href={`/studio/connect/nixamp?next=/studio/r/${slug}`}>nixamp</a> or{" "}
          <a href={`/studio/connect/pairux?next=/studio/r/${slug}`}>PairUX</a> to stream this room live.
        </p>
      )}
      {err ? <p className="studio-error small">{err}</p> : null}
    </div>
  );
}
