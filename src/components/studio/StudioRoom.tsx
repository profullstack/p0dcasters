"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { LivePanel } from "./Outlets";

/**
 * The room page: lobby, call, and the local recorder.
 *
 * The call is a WebRTC mesh. Signals go through /api/v1/studio/rooms/<slug>/signal
 * and come back on the 1-second poll; for every pair the participant with the
 * larger id makes the offer, so two browsers never offer to each other at once.
 *
 * The recording is not the call. When the host presses Record, every browser
 * starts a MediaRecorder on its OWN microphone (and camera, for video
 * sessions) at full quality, cuts it into 5-second parts and uploads each one
 * as it is made, retrying until it lands. Stop flushes the last part and tells
 * the server the track is complete; the server stitches the parts together.
 */

type Peer = { id: string; name: string; isHost: boolean };
type SessionTrack = { id: string; participantId: string; participant: string; kind: string; status: string; parts: number; bytes: number };
type LiveSession = {
  id: string;
  status: "recording" | "finishing" | "ready";
  video: boolean;
  startedAt: number;
  stoppedAt: number | null;
  allowedUntil: number;
  tracks: SessionTrack[];
};
type RoomInfo = { slug: string; name: string; brand: { name: string | null; color: string | null } | null; guests: number; video: boolean };
type Signal = { id: number; from: string; kind: string; data: unknown };

type LocalTrack = {
  kind: "audio" | "video";
  sessionId: string;
  trackId: string | null;
  recorder: MediaRecorder;
  mime: string;
  nextSeq: number;
  queue: { seq: number; blob: Blob }[];
  uploaded: number;
  uploadedBytes: number;
  failed: string | null;
  stopped: boolean;
  completed: boolean;
  startedAt: number;
  uploading: boolean;
};

const API = "/api/v1/studio";
const PART_MS = 5000;

function pickMime(kind: "audio" | "video"): string {
  const prefs =
    kind === "audio"
      ? ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]
      : ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm", "video/mp4"];
  for (const m of prefs) if (typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(m)) return m;
  return "";
}

function fmtBytes(b: number): string {
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(2)} GB`;
  if (b >= 1024 ** 2) return `${(b / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(b / 1024)} KB`;
}

function fmtClock(s: number): string {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h ? `${h}:` : ""}${String(m).padStart(h ? 2 : 1, "0")}:${String(sec).padStart(2, "0")}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default function StudioRoom({ slug }: { slug: string }) {
  const [room, setRoom] = useState<RoomInfo | null>(null);
  const [isOwner, setIsOwner] = useState(false);
  const [missing, setMissing] = useState(false);
  const [phase, setPhase] = useState<"lobby" | "joining" | "in" | "left">("lobby");
  const [name, setName] = useState("");
  const [camera, setCamera] = useState(false);
  const [micOn, setMicOn] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [me, setMe] = useState<Peer | null>(null);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [session, setSession] = useState<LiveSession | null>(null);
  const [videoTracks, setVideoTracks] = useState(false);
  const [busy, setBusy] = useState(false);
  const [, setTick] = useState(0);
  const [remote, setRemote] = useState<Record<string, MediaStream>>({});
  const [serverNow, setServerNow] = useState(0);

  const tokenRef = useRef<string | null>(null);
  const meRef = useRef<Peer | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  const previewRef = useRef<HTMLVideoElement>(null);
  const pcs = useRef(new Map<string, { pc: RTCPeerConnection; pending: RTCIceCandidateInit[] }>());
  const iceRef = useRef<RTCIceServer[]>([]);
  const sinceRef = useRef(0);
  const recRef = useRef<LocalTrack[]>([]);
  const aliveRef = useRef(true);
  const clockSkew = useRef(0);

  const storageKey = `p0d-studio:${slug}`;
  const bump = useCallback(() => setTick((t) => t + 1), []);

  const call = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (tokenRef.current) headers.set("x-studio-token", tokenRef.current);
      if (init.body && !(init.body instanceof Blob) && !headers.has("content-type")) headers.set("content-type", "application/json");
      return fetch(`${API}${path}`, { ...init, headers, credentials: "same-origin" });
    },
    [],
  );

  // ---- the room's details --------------------------------------------------
  useEffect(() => {
    let off = false;
    fetch(`${API}/rooms/${slug}`, { credentials: "same-origin" })
      .then(async (r) => {
        if (off) return;
        if (r.status === 404) return setMissing(true);
        const j = await r.json();
        setRoom(j.room);
        setIsOwner(Boolean(j.isOwner));
      })
      .catch(() => !off && setError("Could not reach the room. Check your connection and reload."));
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "null");
      if (saved?.name) setName(saved.name);
    } catch {
      /* nothing saved */
    }
    return () => {
      off = true;
    };
  }, [slug, storageKey]);

  // ---- local media -----------------------------------------------------------
  const openMedia = useCallback(async (withCamera: boolean) => {
    localRef.current?.getTracks().forEach((t) => t.stop());
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false, channelCount: 1, sampleRate: 48000 },
      video: withCamera ? { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } : false,
    });
    localRef.current = stream;
    if (previewRef.current) previewRef.current.srcObject = stream;
    return stream;
  }, []);

  useEffect(() => {
    if (previewRef.current && localRef.current) previewRef.current.srcObject = localRef.current;
  });

  // ---- WebRTC mesh -------------------------------------------------------------
  const signal = useCallback(
    (to: string, kind: string, data: unknown) =>
      call(`/rooms/${slug}/signal`, { method: "POST", body: JSON.stringify({ to, kind, data }) }).catch(() => undefined),
    [call, slug],
  );

  const closePeer = useCallback((id: string) => {
    const entry = pcs.current.get(id);
    if (entry) {
      entry.pc.close();
      pcs.current.delete(id);
    }
    setRemote((r) => {
      if (!r[id]) return r;
      const next = { ...r };
      delete next[id];
      return next;
    });
  }, []);

  const makePeer = useCallback(
    (id: string) => {
      closePeer(id);
      const pc = new RTCPeerConnection({ iceServers: iceRef.current });
      const entry = { pc, pending: [] as RTCIceCandidateInit[] };
      pcs.current.set(id, entry);
      localRef.current?.getTracks().forEach((t) => pc.addTrack(t, localRef.current!));
      pc.onicecandidate = (e) => {
        if (e.candidate) void signal(id, "ice", e.candidate.toJSON());
      };
      pc.ontrack = (e) => {
        const stream = e.streams[0] ?? new MediaStream([e.track]);
        setRemote((r) => ({ ...r, [id]: stream }));
      };
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") closePeer(id);
      };
      return entry;
    },
    [closePeer, signal],
  );

  const offerTo = useCallback(
    async (id: string) => {
      const { pc } = makePeer(id);
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await signal(id, "offer", pc.localDescription?.toJSON());
    },
    [makePeer, signal],
  );

  const onSignal = useCallback(
    async (s: Signal) => {
      try {
        if (s.kind === "offer") {
          const entry = makePeer(s.from);
          await entry.pc.setRemoteDescription(s.data as RTCSessionDescriptionInit);
          for (const c of entry.pending.splice(0)) await entry.pc.addIceCandidate(c).catch(() => {});
          const answer = await entry.pc.createAnswer();
          await entry.pc.setLocalDescription(answer);
          await signal(s.from, "answer", entry.pc.localDescription?.toJSON());
        } else if (s.kind === "answer") {
          const entry = pcs.current.get(s.from);
          if (entry && entry.pc.signalingState === "have-local-offer") {
            await entry.pc.setRemoteDescription(s.data as RTCSessionDescriptionInit);
            for (const c of entry.pending.splice(0)) await entry.pc.addIceCandidate(c).catch(() => {});
          }
        } else if (s.kind === "ice") {
          const entry = pcs.current.get(s.from);
          if (!entry) return;
          if (entry.pc.remoteDescription) await entry.pc.addIceCandidate(s.data as RTCIceCandidateInit).catch(() => {});
          else entry.pending.push(s.data as RTCIceCandidateInit);
        } else if (s.kind === "bye") {
          closePeer(s.from);
        }
      } catch {
        /* one bad signal never stops the room */
      }
    },
    [closePeer, makePeer, signal],
  );

  // ---- the recorder ----------------------------------------------------------
  const pump = useCallback(
    async (lt: LocalTrack) => {
      if (lt.uploading) return;
      lt.uploading = true;
      try {
        let wait = 1000;
        while (aliveRef.current && lt.trackId && lt.queue.length) {
          const part = lt.queue[0];
          let res: Response | null = null;
          try {
            res = await call(`/tracks/${lt.trackId}/parts/${part.seq}`, {
              method: "PUT",
              body: part.blob,
              headers: { "content-type": "application/octet-stream" },
            });
          } catch {
            res = null;
          }
          if (res?.ok) {
            lt.queue.shift();
            lt.uploaded++;
            lt.uploadedBytes += part.blob.size;
            wait = 1000;
            bump();
            continue;
          }
          if (res && [400, 401, 402, 404, 409, 413].includes(res.status)) {
            const j = await res.json().catch(() => ({}));
            lt.failed = j.message || `Upload refused (${res.status}).`;
            if (res.status === 402) setError(j.message || "The recording reached the plan's limit.");
            lt.queue.length = 0;
            bump();
            break;
          }
          // Network down, server restarting, storage briefly full: keep the part, try again.
          await sleep(wait);
          wait = Math.min(wait * 2, 30_000);
        }
        if (lt.stopped && !lt.queue.length && !lt.completed && lt.trackId) {
          const r = await call(`/tracks/${lt.trackId}/complete`, {
            method: "POST",
            body: JSON.stringify({ parts: lt.nextSeq, durationMs: Date.now() - lt.startedAt }),
          }).catch(() => null);
          if (r?.ok) lt.completed = true;
          bump();
        }
      } finally {
        lt.uploading = false;
      }
      if (aliveRef.current && ((lt.queue.length && lt.trackId) || (lt.stopped && !lt.completed && !lt.failed))) {
        setTimeout(() => void pump(lt), 2000);
      }
    },
    [bump, call],
  );

  const startLocal = useCallback(
    async (s: LiveSession) => {
      if (recRef.current.some((r) => r.sessionId === s.id)) return;
      const stream = localRef.current;
      if (!stream) return;
      const kinds: ("audio" | "video")[] = ["audio"];
      if (s.video && stream.getVideoTracks().length) kinds.push("video");
      for (const kind of kinds) {
        const mime = pickMime(kind);
        const tracks = kind === "audio" ? stream.getAudioTracks() : stream.getVideoTracks();
        if (!tracks.length) continue;
        const recorder = new MediaRecorder(
          new MediaStream(tracks),
          mime
            ? { mimeType: mime, ...(kind === "audio" ? { audioBitsPerSecond: 256_000 } : { videoBitsPerSecond: 8_000_000 }) }
            : undefined,
        );
        const lt: LocalTrack = {
          kind,
          sessionId: s.id,
          trackId: null,
          recorder,
          mime: recorder.mimeType || mime || (kind === "audio" ? "audio/webm" : "video/webm"),
          nextSeq: 0,
          queue: [],
          uploaded: 0,
          uploadedBytes: 0,
          failed: null,
          stopped: false,
          completed: false,
          startedAt: Date.now(),
          uploading: false,
        };
        recRef.current.push(lt);
        recorder.ondataavailable = (e) => {
          if (!e.data || !e.data.size) return;
          lt.queue.push({ seq: lt.nextSeq++, blob: e.data });
          bump();
          void pump(lt);
        };
        recorder.onstop = () => {
          lt.stopped = true;
          bump();
          void pump(lt);
        };
        recorder.start(PART_MS);
        // Open the track on the server; parts made meanwhile wait in the queue.
        for (let attempt = 0; attempt < 20 && !lt.trackId && aliveRef.current; attempt++) {
          const r = await call(`/sessions/${s.id}/tracks`, { method: "POST", body: JSON.stringify({ kind, mime: lt.mime }) }).catch(() => null);
          if (r?.ok) {
            lt.trackId = (await r.json()).track.id;
            void pump(lt);
            break;
          }
          if (r && r.status >= 400 && r.status < 500) {
            lt.failed = (await r.json().catch(() => ({}))).message || "Could not start this track.";
            if (recorder.state !== "inactive") recorder.stop();
            break;
          }
          await sleep(1500);
        }
        bump();
      }
    },
    [bump, call, pump],
  );

  const stopLocal = useCallback((sessionId: string) => {
    for (const lt of recRef.current) {
      if (lt.sessionId === sessionId && lt.recorder.state !== "inactive") {
        try {
          lt.recorder.requestData();
        } catch {
          /* not recording */
        }
        lt.recorder.stop();
      }
    }
  }, []);

  // ---- the poll ------------------------------------------------------------
  const tickPoll = useCallback(async () => {
    const r = await call(`/rooms/${slug}/poll?since=${sinceRef.current}`);
    if (r.status === 401) throw new Error("left");
    if (!r.ok) throw new Error(`poll ${r.status}`);
    const j = await r.json();
    clockSkew.current = j.now * 1000 - Date.now();
    setServerNow(j.now);
    const mine: Peer = j.me;
    const others: Peer[] = (j.participants as Peer[]).filter((p) => p.id !== mine.id);
    setPeers(others);
    for (const s of j.signals as Signal[]) {
      sinceRef.current = Math.max(sinceRef.current, s.id);
      await onSignal(s);
    }
    const present = new Set(others.map((p) => p.id));
    for (const id of [...pcs.current.keys()]) if (!present.has(id)) closePeer(id);
    for (const p of others) if (!pcs.current.has(p.id) && mine.id > p.id) await offerTo(p.id);
    const s: LiveSession | null = j.session;
    setSession(s);
    if (s?.status === "recording") void startLocal(s);
    for (const lt of recRef.current) if (lt.recorder.state !== "inactive" && (!s || s.id !== lt.sessionId || s.status !== "recording")) stopLocal(lt.sessionId);
  }, [call, closePeer, offerTo, onSignal, slug, startLocal, stopLocal]);

  useEffect(() => {
    if (phase !== "in") return;
    aliveRef.current = true;
    let stop = false;
    (async () => {
      while (!stop) {
        try {
          await tickPoll();
          await sleep(1000);
        } catch (e) {
          if ((e as Error).message === "left") {
            setPhase("left");
            return;
          }
          await sleep(3000);
        }
      }
    })();
    return () => {
      stop = true;
    };
  }, [phase, tickPoll]);

  useEffect(() => {
    const t = setInterval(bump, 1000);
    const warn = (e: BeforeUnloadEvent) => {
      if (recRef.current.some((r) => r.queue.length || (r.stopped && !r.completed && !r.failed) || r.recorder.state === "recording")) {
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      clearInterval(t);
      window.removeEventListener("beforeunload", warn);
      aliveRef.current = false;
    };
  }, [bump]);

  // ---- actions ---------------------------------------------------------------
  async function joinRoom(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setPhase("joining");
    try {
      await openMedia(camera);
    } catch {
      setPhase("lobby");
      setError("The browser would not give us your microphone. Allow it in the address bar and try again.");
      return;
    }
    let saved: { token?: string } = {};
    try {
      saved = JSON.parse(localStorage.getItem(storageKey) || "{}");
    } catch {
      /* none */
    }
    tokenRef.current = saved.token || null;
    const r = await call(`/rooms/${slug}/join`, { method: "POST", body: JSON.stringify({ name }) }).catch(() => null);
    if (!r?.ok) {
      const j = await r?.json().catch(() => ({}));
      setError(j?.message || "Could not join the room.");
      setPhase("lobby");
      localRef.current?.getTracks().forEach((t) => t.stop());
      return;
    }
    const j = await r.json();
    tokenRef.current = j.token;
    iceRef.current = j.iceServers;
    meRef.current = j.participant;
    setMe(j.participant);
    setRoom(j.room);
    localStorage.setItem(storageKey, JSON.stringify({ token: j.token, name }));
    setPhase("in");
  }

  async function leaveRoom() {
    for (const id of [...pcs.current.keys()]) {
      void signal(id, "bye", null);
      closePeer(id);
    }
    await call(`/rooms/${slug}/leave`, { method: "POST" }).catch(() => null);
    localRef.current?.getTracks().forEach((t) => t.stop());
    setPhase("left");
  }

  async function record(action: "start" | "stop") {
    setBusy(true);
    setError(null);
    const r = await call(`/rooms/${slug}/record`, { method: "POST", body: JSON.stringify({ action, video: videoTracks }) }).catch(() => null);
    if (!r?.ok) {
      const j = await r?.json().catch(() => ({}));
      setError(j?.message || "Could not change the recording.");
    } else {
      await tickPoll().catch(() => {});
    }
    setBusy(false);
  }

  function toggleMic() {
    const on = !micOn;
    localRef.current?.getAudioTracks().forEach((t) => (t.enabled = on));
    setMicOn(on);
  }

  // ---- render -----------------------------------------------------------------
  if (missing) {
    return (
      <div className="wrap narrow studio-room">
        <h1>No such room</h1>
        <p className="muted">The link may have been mistyped, or the room was deleted.</p>
      </div>
    );
  }

  const accent = room?.brand?.color || undefined;
  const title = room?.brand?.name || room?.name || "Studio room";
  const nowSec = serverNow ? Date.now() / 1000 + clockSkew.current / 1000 : Date.now() / 1000;
  const mine = recRef.current.filter((r) => session && r.sessionId === session.id);
  const waiting = mine.reduce((a, r) => a + r.queue.length, 0);
  const allMineDone = mine.length > 0 && mine.every((r) => r.completed || r.failed);

  return (
    <div className="wrap studio-room" style={accent ? ({ "--studio-accent": accent } as React.CSSProperties) : undefined}>
      <header className="studio-room-head">
        <div>
          <p className="studio-kicker">{room?.brand?.name ? "Recording studio" : "p0dcasters studio"}</p>
          <h1>{title}</h1>
        </div>
        {isOwner && <Link href="/studio" className="btn">Dashboard</Link>}
      </header>

      {error && <p className="studio-error" role="alert">{error}</p>}

      {phase === "lobby" || phase === "joining" ? (
        <form className="panel studio-lobby" onSubmit={joinRoom}>
          <p className="muted">
            Your voice is recorded on this device at full quality and uploaded every few seconds while you talk, so the
            recording never depends on the call&apos;s connection. Use headphones if you can.
          </p>
          <label className="studio-field">
            <span>Your name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} required autoComplete="name" placeholder="How the others see you" />
          </label>
          {room?.video && (
            <label className="studio-check">
              <input type="checkbox" checked={camera} onChange={(e) => setCamera(e.target.checked)} /> Turn my camera on
            </label>
          )}
          <button className="btn primary" type="submit" disabled={phase === "joining" || !name.trim()}>
            {phase === "joining" ? "Joining…" : isOwner ? "Join as host" : "Join the room"}
          </button>
        </form>
      ) : phase === "left" ? (
        <section className="panel">
          <h2>You left the room</h2>
          {mine.some((r) => !r.completed && !r.failed) ? (
            <p>Your last parts are still uploading. Keep this tab open until they finish.</p>
          ) : (
            <p className="muted">Your tracks are with the host. You can close this tab.</p>
          )}
          <button className="btn" onClick={() => location.reload()}>Rejoin</button>
        </section>
      ) : (
        <>
          <section className="studio-stage" aria-label="Participants">
            <figure className="studio-tile is-me">
              <video ref={previewRef} autoPlay playsInline muted />
              <figcaption>
                {me?.name} (you){me?.isHost ? " · host" : ""} {micOn ? "" : "· muted"}
              </figcaption>
            </figure>
            {peers.map((p) => (
              <figure className="studio-tile" key={p.id}>
                <video
                  autoPlay
                  playsInline
                  ref={(el) => {
                    if (el && remote[p.id] && el.srcObject !== remote[p.id]) el.srcObject = remote[p.id];
                  }}
                />
                <figcaption>
                  {p.name}
                  {p.isHost ? " · host" : ""} {remote[p.id] ? "" : "· connecting"}
                </figcaption>
              </figure>
            ))}
          </section>

          {isOwner && me?.isHost ? <LivePanel slug={slug} local={localRef.current} remote={remote} /> : null}

          <section className="panel studio-controls">
            <div className="studio-buttons">
              <button className="btn" onClick={toggleMic} aria-pressed={!micOn}>{micOn ? "Mute" : "Unmute"}</button>
              {me?.isHost &&
                (session?.status === "recording" ? (
                  <button className="btn studio-stop" onClick={() => record("stop")} disabled={busy}>Stop recording</button>
                ) : (
                  <>
                    {room?.video && localRef.current?.getVideoTracks().length ? (
                      <label className="studio-check">
                        <input type="checkbox" checked={videoTracks} onChange={(e) => setVideoTracks(e.target.checked)} /> Video tracks too
                      </label>
                    ) : null}
                    <button className="btn primary studio-record" onClick={() => record("start")} disabled={busy || session?.status === "finishing"}>
                      ● Record
                    </button>
                  </>
                ))}
              <button className="btn" onClick={leaveRoom}>Leave</button>
            </div>
            <p className="studio-state" aria-live="polite">
              {session?.status === "recording" ? (
                <>
                  <span className="studio-dot" /> Recording {fmtClock(nowSec - session.startedAt)}
                  {session.allowedUntil - nowSec < 300 ? ` · stops in ${fmtClock(session.allowedUntil - nowSec)} (plan limit)` : ""}
                </>
              ) : session?.status === "finishing" ? (
                "Stopped. Finishing uploads…"
              ) : session?.status === "ready" ? (
                "All tracks uploaded."
              ) : me?.isHost ? (
                "Press Record when everyone is ready. Everyone's browser records itself."
              ) : (
                "Waiting for the host to start recording."
              )}
            </p>
            {mine.length > 0 && (
              <ul className="studio-uploads">
                {mine.map((r) => (
                  <li key={r.kind}>
                    Your {r.kind}: {r.uploaded} part{r.uploaded === 1 ? "" : "s"} uploaded ({fmtBytes(r.uploadedBytes)})
                    {r.queue.length ? `, ${r.queue.length} waiting` : ""}
                    {r.failed ? ` · ${r.failed}` : r.completed ? " · complete ✓" : r.stopped ? " · finishing" : ""}
                  </li>
                ))}
                {waiting > 0 && <li className="muted">Keep this tab open until the waiting parts are sent.</li>}
                {allMineDone && session?.status !== "recording" && <li>Your tracks are uploaded ✓</li>}
              </ul>
            )}
            {session && session.tracks.length > 0 && (
              <table className="studio-tracks">
                <thead>
                  <tr>
                    <th>Track</th>
                    <th>Uploaded</th>
                    <th>State</th>
                  </tr>
                </thead>
                <tbody>
                  {session.tracks.map((t) => (
                    <tr key={t.id}>
                      <td>
                        {t.participant} <span className="muted">{t.kind}</span>
                      </td>
                      <td>
                        {t.parts} part{t.parts === 1 ? "" : "s"}, {fmtBytes(t.bytes)}
                      </td>
                      <td>{t.status === "ready" ? "ready ✓" : t.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {session?.status === "ready" && isOwner && (
              <p>
                <Link href={`/studio#${session.id}`}>Download the tracks from your dashboard →</Link>
              </p>
            )}
          </section>
        </>
      )}
    </div>
  );
}
