import { now, sha256, token, sign, equals } from "@/lib/auth/crypto";
import { generateSecret } from "@profullstack/webhooks";
import { exec, n, nOrNull, q, q1 } from "./db";
import { effectivePlan, secondsThisMonth } from "./auth";
import { GRACE_SECONDS, MAX_SESSION_SECONDS, PLANS, isPlanId, type Plan } from "./plans";
import * as storage from "./storage";

/**
 * Rooms, participants, signalling, sessions, tracks and parts.
 *
 * A room is a permanent link (/studio/r/<slug>) owned by one account. Anyone
 * with the link joins with a display name and gets a participant token; the
 * owner joining while signed in is the host. The call itself is a WebRTC mesh
 * (<= 6 people) whose offers, answers and ICE candidates are relayed through
 * studio_signals by a 1-second poll; recording is separate from the call:
 * every browser records its OWN microphone (and camera) and uploads 5-second
 * parts, so the call's quality never reaches the file and a closed tab loses
 * at most one part.
 */

export class StudioError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function errorResponse(e: unknown): Response {
  if (e instanceof StudioError) {
    return Response.json({ error: e.code, message: e.message, ...e.extra }, { status: e.status });
  }
  console.error("studio:", e);
  return Response.json({ error: "server_error", message: "Something went wrong on our side." }, { status: 500 });
}

const id = (prefix: string) => `${prefix}_${token(12)}`;

/** Present = polled inside this window. */
export const PRESENT_SECONDS = 20;
/** A stopped session waits this long for tracks that never call complete. */
export const FINISH_GRACE_SECONDS = 180;
/** Max size of one uploaded part (a 5 s chunk of 4K video is ~10 MB). */
export const MAX_PART_BYTES = 24 * 1024 * 1024;

// ---- rooms -----------------------------------------------------------------

export type Room = {
  id: string;
  slug: string;
  owner_id: number;
  name: string;
  editor_emails: string;
  webhook_url: string | null;
  webhook_secret: string | null;
  brand_name: string | null;
  brand_color: string | null;
  created_at: number;
};

function roomRow(r: Room | null): Room | null {
  return r ? { ...r, owner_id: n(r.owner_id), created_at: n(r.created_at) } : null;
}

export function slugify(name: string): string {
  const base = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const suffix = token(4).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 4).padEnd(4, "x");
  return `${base || "room"}-${suffix}`;
}

export async function roomBySlug(slug: string): Promise<Room | null> {
  if (!/^[a-z0-9-]{3,64}$/.test(slug)) return null;
  return roomRow(await q1<Room>("SELECT * FROM studio_rooms WHERE slug = ?", [slug]));
}

export async function roomsOf(ownerId: number): Promise<Room[]> {
  return (await q<Room>("SELECT * FROM studio_rooms WHERE owner_id = ? ORDER BY created_at DESC", [ownerId])).map(
    (r) => roomRow(r)!,
  );
}

export function cleanEmails(raw: unknown, max = 10): string[] {
  const list = (Array.isArray(raw) ? raw : String(raw ?? "").split(/[\s,;]+/))
    .map((s) => String(s).trim().toLowerCase())
    .filter((s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 200);
  return [...new Set(list)].slice(0, max);
}

export async function createRoom(user: { id: number; email: string }, name: string): Promise<Room> {
  const title = String(name ?? "").trim().slice(0, 80);
  if (!title) throw new StudioError(400, "name_required", "Give the room a name (your show's name works).");
  const { plan } = await effectivePlan(user);
  const have = Number((await q1<{ c: number }>("SELECT COUNT(*) AS c FROM studio_rooms WHERE owner_id = ?", [user.id]))?.c ?? 0);
  if (have >= plan.rooms) {
    throw new StudioError(403, "plan_limit", `The ${plan.name} plan includes ${plan.rooms} room${plan.rooms === 1 ? "" : "s"}.`, {
      limit: "rooms",
      plan: plan.id,
      upgrade: "/studio#plans",
    });
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const room: Room = {
      id: id("r"),
      slug: slugify(title),
      owner_id: user.id,
      name: title,
      editor_emails: "",
      webhook_url: null,
      webhook_secret: null,
      brand_name: null,
      brand_color: null,
      created_at: now(),
    };
    const ok = await exec(
      `INSERT INTO studio_rooms(id, slug, owner_id, name, editor_emails, created_at) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`,
      [room.id, room.slug, room.owner_id, room.name, "", room.created_at],
    );
    if (ok) return room;
  }
  throw new StudioError(500, "slug_taken", "Could not make a unique link; try again.");
}

export type RoomPatch = {
  name?: string;
  editorEmails?: unknown;
  webhookUrl?: string | null;
  brandName?: string | null;
  brandColor?: string | null;
  rotateWebhookSecret?: boolean;
};

export async function updateRoom(user: { id: number; email: string }, room: Room, patch: RoomPatch): Promise<Room> {
  if (room.owner_id !== user.id) throw new StudioError(404, "not_found", "No such room.");
  const { plan } = await effectivePlan(user);
  const next = { ...room };
  if (typeof patch.name === "string" && patch.name.trim()) next.name = patch.name.trim().slice(0, 80);
  if (patch.editorEmails !== undefined) next.editor_emails = cleanEmails(patch.editorEmails).join(",");
  if (patch.webhookUrl !== undefined) {
    const url = (patch.webhookUrl ?? "").trim();
    if (url) {
      if (!plan.webhooks) {
        throw new StudioError(403, "plan_limit", "Webhooks are part of the Studio plan.", { limit: "webhooks", plan: plan.id, upgrade: "/studio/checkout/studio" });
      }
      if (!/^https:\/\/[^\s]+$/.test(url) || url.length > 500) throw new StudioError(400, "bad_webhook_url", "The webhook URL must be https://.");
      next.webhook_url = url;
      if (!next.webhook_secret) next.webhook_secret = generateSecret();
    } else {
      next.webhook_url = null;
    }
  }
  if (patch.rotateWebhookSecret && next.webhook_url) next.webhook_secret = generateSecret();
  if (patch.brandName !== undefined || patch.brandColor !== undefined) {
    const wantsBrand = Boolean((patch.brandName ?? "").trim() || (patch.brandColor ?? "").trim());
    if (wantsBrand && !plan.branding) {
      throw new StudioError(403, "plan_limit", "Your own brand on the room page is part of the Studio plan.", { limit: "branding", plan: plan.id, upgrade: "/studio/checkout/studio" });
    }
    if (patch.brandName !== undefined) next.brand_name = (patch.brandName ?? "").trim().slice(0, 60) || null;
    if (patch.brandColor !== undefined) {
      const c = (patch.brandColor ?? "").trim();
      if (c && !/^#[0-9a-fA-F]{6}$/.test(c)) throw new StudioError(400, "bad_color", "Brand colour must look like #a8442a.");
      next.brand_color = c || null;
    }
  }
  await exec(
    `UPDATE studio_rooms SET name = ?, editor_emails = ?, webhook_url = ?, webhook_secret = ?, brand_name = ?, brand_color = ? WHERE id = ?`,
    [next.name, next.editor_emails, next.webhook_url, next.webhook_secret, next.brand_name, next.brand_color, room.id],
  );
  return next;
}

export async function deleteRoom(user: { id: number }, room: Room): Promise<void> {
  if (room.owner_id !== user.id) throw new StudioError(404, "not_found", "No such room.");
  const sessions = await q<{ id: string }>("SELECT id FROM studio_sessions WHERE room_id = ?", [room.id]);
  for (const s of sessions) await storage.removePrefix(`${s.id}/`).catch(() => {});
  await exec("DELETE FROM studio_rooms WHERE id = ?", [room.id]);
  await exec("DELETE FROM studio_signals WHERE room_id = ?", [room.id]);
}

/** The room as a guest sees it: no secrets, no owner id. */
export function publicRoom(room: Room, plan: Plan) {
  return {
    slug: room.slug,
    name: room.name,
    brand: plan.branding && (room.brand_name || room.brand_color) ? { name: room.brand_name, color: room.brand_color } : null,
    guests: plan.guests,
    video: plan.video,
  };
}

export async function ownerPlan(room: Room): Promise<Plan> {
  const owner = await q1<{ id: number; email: string }>("SELECT id, email FROM users WHERE id = ?", [room.owner_id]);
  if (!owner) return PLANS.free;
  return (await effectivePlan({ id: n(owner.id), email: owner.email })).plan;
}

// ---- participants + signalling --------------------------------------------

export type Participant = {
  id: string;
  room_id: string;
  name: string;
  is_host: number;
  joined_at: number;
  last_seen: number;
  left_at: number | null;
};

export function cleanName(raw: unknown): string {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f<>]/g, "")
    .trim()
    .slice(0, 40);
}

export async function participantByToken(room: Room, raw: string | null): Promise<Participant | null> {
  if (!raw || raw.length > 200) return null;
  const p = await q1<Participant>("SELECT * FROM studio_participants WHERE token_hash = ? AND room_id = ?", [sha256(raw), room.id]);
  return p ? { ...p, is_host: n(p.is_host), joined_at: n(p.joined_at), last_seen: n(p.last_seen), left_at: nOrNull(p.left_at) } : null;
}

export async function activeParticipants(roomId: string, at = now()) {
  const rows = await q<Participant>(
    "SELECT * FROM studio_participants WHERE room_id = ? AND left_at IS NULL AND last_seen > ? ORDER BY joined_at",
    [roomId, at - PRESENT_SECONDS],
  );
  return rows.map((p) => ({ id: p.id, name: p.name, isHost: n(p.is_host) === 1 }));
}

export async function join(
  room: Room,
  opts: { name: unknown; token?: string | null; userId?: number | null },
): Promise<{ participant: { id: string; name: string; isHost: boolean }; token: string }> {
  const name = cleanName(opts.name);
  const isHost = opts.userId != null && opts.userId === room.owner_id;
  const t = now();
  const existing = await participantByToken(room, opts.token ?? null);
  if (existing) {
    await exec("UPDATE studio_participants SET last_seen = ?, left_at = NULL, name = ? WHERE id = ?", [t, name || existing.name, existing.id]);
    return { participant: { id: existing.id, name: name || existing.name, isHost: existing.is_host === 1 }, token: opts.token! };
  }
  if (!name) throw new StudioError(400, "name_required", "Type the name the others should see.");
  if (!isHost) {
    const plan = await ownerPlan(room);
    const guests = (await activeParticipants(room.id, t)).filter((p) => !p.isHost).length;
    if (guests >= plan.guests) {
      throw new StudioError(403, "room_full", `This room takes ${plan.guests} guest${plan.guests === 1 ? "" : "s"} at a time on the host's plan.`, {
        limit: "guests",
        plan: plan.id,
      });
    }
  }
  const raw = token(24);
  const pid = id("p");
  await exec(
    "INSERT INTO studio_participants(id, room_id, name, token_hash, is_host, joined_at, last_seen) VALUES(?,?,?,?,?,?,?)",
    [pid, room.id, name, sha256(raw), isHost ? 1 : 0, t, t],
  );
  return { participant: { id: pid, name, isHost }, token: raw };
}

export async function leave(p: Participant): Promise<void> {
  await exec("UPDATE studio_participants SET left_at = ? WHERE id = ?", [now(), p.id]);
}

const SIGNAL_KINDS = new Set(["offer", "answer", "ice", "bye"]);

export async function sendSignal(room: Room, from: Participant, to: string, kind: string, data: unknown): Promise<void> {
  if (!SIGNAL_KINDS.has(kind)) throw new StudioError(400, "bad_signal", "Unknown signal kind.");
  const body = JSON.stringify(data ?? null);
  if (body.length > 64 * 1024) throw new StudioError(413, "signal_too_big", "Signal too large.");
  const target = await q1<{ id: string }>("SELECT id FROM studio_participants WHERE id = ? AND room_id = ?", [to, room.id]);
  if (!target) throw new StudioError(404, "no_participant", "That participant left.");
  await exec("INSERT INTO studio_signals(room_id, to_id, from_id, kind, body, created_at) VALUES(?,?,?,?,?,?)", [
    room.id,
    to,
    from.id,
    kind,
    body,
    now(),
  ]);
}

export async function poll(room: Room, me: Participant, since: number) {
  const t = now();
  await exec("UPDATE studio_participants SET last_seen = ?, left_at = NULL WHERE id = ?", [t, me.id]);
  // Delivered signals are acknowledged by the next poll's `since`.
  if (since > 0) await exec("DELETE FROM studio_signals WHERE to_id = ? AND id <= ?", [me.id, since]);
  const signals = (
    await q<{ id: number; from_id: string; kind: string; body: string }>(
      "SELECT id, from_id, kind, body FROM studio_signals WHERE to_id = ? AND id > ? ORDER BY id LIMIT 200",
      [me.id, since],
    )
  ).map((s) => ({ id: n(s.id), from: s.from_id, kind: s.kind, data: JSON.parse(s.body) }));
  const participants = await activeParticipants(room.id, t);
  const session = await liveSession(room.id);
  return { me: { id: me.id, name: me.name, isHost: me.is_host === 1 }, participants, signals, session, now: t };
}

// ---- sessions ----------------------------------------------------------------

export type Session = {
  id: string;
  room_id: string;
  owner_id: number;
  plan: string;
  status: "recording" | "finishing" | "ready";
  video: number;
  started_at: number;
  stopped_at: number | null;
  ready_at: number | null;
  allowed_until: number;
  retention_days: number;
  expires_at: number | null;
  notified_at: number | null;
};

function sessionRow(s: Session | null): Session | null {
  if (!s) return null;
  return {
    ...s,
    owner_id: n(s.owner_id),
    video: n(s.video),
    started_at: n(s.started_at),
    stopped_at: nOrNull(s.stopped_at),
    ready_at: nOrNull(s.ready_at),
    allowed_until: n(s.allowed_until),
    retention_days: n(s.retention_days),
    expires_at: nOrNull(s.expires_at),
    notified_at: nOrNull(s.notified_at),
  };
}

export async function sessionById(sid: string): Promise<Session | null> {
  if (!/^s_[A-Za-z0-9_-]{8,40}$/.test(sid)) return null;
  return sessionRow(await q1<Session>("SELECT * FROM studio_sessions WHERE id = ?", [sid]));
}

export type Track = {
  id: string;
  session_id: string;
  participant_id: string;
  participant_name: string;
  kind: "audio" | "video";
  mime: string;
  status: "recording" | "uploaded" | "assembling" | "ready" | "failed";
  parts: number;
  bytes: number;
  expected_parts: number | null;
  offset_ms: number;
  duration_ms: number | null;
  storage_key: string | null;
  created_at: number;
  completed_at: number | null;
  assembled_at: number | null;
};

function trackRow(t: Track): Track {
  return {
    ...t,
    parts: n(t.parts),
    bytes: n(t.bytes),
    expected_parts: nOrNull(t.expected_parts),
    offset_ms: n(t.offset_ms),
    duration_ms: nOrNull(t.duration_ms),
    created_at: n(t.created_at),
    completed_at: nOrNull(t.completed_at),
    assembled_at: nOrNull(t.assembled_at),
  };
}

export async function tracksOf(sid: string): Promise<Track[]> {
  return (await q<Track>("SELECT * FROM studio_tracks WHERE session_id = ? ORDER BY created_at, participant_name, kind", [sid])).map(trackRow);
}

export async function trackById(tid: string): Promise<Track | null> {
  if (!/^t_[A-Za-z0-9_-]{8,40}$/.test(tid)) return null;
  const t = await q1<Track>("SELECT * FROM studio_tracks WHERE id = ?", [tid]);
  return t ? trackRow(t) : null;
}

/** The session the room page shows: one recording or finishing, else the last one ready in 15 minutes. */
export async function liveSession(roomId: string) {
  const s = sessionRow(
    await q1<Session>(
      `SELECT * FROM studio_sessions WHERE room_id = ? AND (status IN ('recording','finishing') OR ready_at > ?)
        ORDER BY started_at DESC LIMIT 1`,
      [roomId, now() - 900],
    ),
  );
  if (!s) return null;
  const tracks = await tracksOf(s.id);
  return {
    id: s.id,
    status: s.status,
    video: s.video === 1,
    startedAt: s.started_at,
    stoppedAt: s.stopped_at,
    allowedUntil: s.allowed_until,
    tracks: tracks.map((t) => ({
      id: t.id,
      participantId: t.participant_id,
      participant: t.participant_name,
      kind: t.kind,
      status: t.status,
      parts: t.parts,
      bytes: t.bytes,
    })),
  };
}

export async function startRecording(room: Room, host: Participant, opts: { video?: boolean }): Promise<Session> {
  if (host.is_host !== 1) throw new StudioError(403, "host_only", "Only the host starts and stops the recording.");
  const live = await q1<{ id: string }>("SELECT id FROM studio_sessions WHERE room_id = ? AND status = 'recording'", [room.id]);
  if (live) throw new StudioError(409, "already_recording", "Already recording.");
  const owner = await q1<{ id: number; email: string }>("SELECT id, email FROM users WHERE id = ?", [room.owner_id]);
  if (!owner) throw new StudioError(404, "not_found", "No such room.");
  const { plan } = await effectivePlan({ id: n(owner.id), email: owner.email });
  if (opts.video && !plan.video) {
    throw new StudioError(403, "plan_limit", "Separate video tracks are part of the Solo and Studio plans.", {
      limit: "video",
      plan: plan.id,
      upgrade: "/studio/checkout/solo",
    });
  }
  const used = await secondsThisMonth(n(owner.id));
  const left = plan.minutesPerMonth * 60 - used;
  if (left <= 0) {
    throw new StudioError(402, "upgrade_required", `This month's ${plan.minutesPerMonth / 60} hours of recording on the ${plan.name} plan are used up.`, {
      limit: "minutes",
      plan: plan.id,
      usedSeconds: used,
      upgrade: "/studio#plans",
    });
  }
  const t = now();
  const s: Session = {
    id: id("s"),
    room_id: room.id,
    owner_id: n(owner.id),
    plan: plan.id,
    status: "recording",
    video: opts.video ? 1 : 0,
    started_at: t,
    stopped_at: null,
    ready_at: null,
    allowed_until: t + Math.min(left + GRACE_SECONDS, MAX_SESSION_SECONDS),
    retention_days: plan.retentionDays,
    expires_at: null,
    notified_at: null,
  };
  await exec(
    `INSERT INTO studio_sessions(id, room_id, owner_id, plan, status, video, started_at, allowed_until, retention_days)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    [s.id, s.room_id, s.owner_id, s.plan, s.status, s.video, s.started_at, s.allowed_until, s.retention_days],
  );
  return s;
}

export async function stopRecording(room: Room, host: Participant | null, opts: { force?: boolean } = {}): Promise<Session | null> {
  if (!opts.force && host?.is_host !== 1) throw new StudioError(403, "host_only", "Only the host starts and stops the recording.");
  const s = sessionRow(await q1<Session>("SELECT * FROM studio_sessions WHERE room_id = ? AND status = 'recording' ORDER BY started_at DESC LIMIT 1", [room.id]));
  if (!s) return null;
  await stopSession(s.id);
  return { ...s, status: "finishing", stopped_at: now() };
}

async function stopSession(sid: string): Promise<void> {
  await exec("UPDATE studio_sessions SET status = 'finishing', stopped_at = ? WHERE id = ? AND status = 'recording'", [now(), sid]);
}

// ---- tracks + parts ----------------------------------------------------------

const MIME_OK = /^(audio|video)\/(webm|mp4|ogg)(;[\w=.,\s"-]*)?$/i;

export function extFor(mime: string): string {
  const m = /^(?:audio|video)\/(webm|mp4|ogg)/i.exec(mime);
  if (!m) return "bin";
  const sub = m[1].toLowerCase();
  if (sub === "mp4") return mime.toLowerCase().startsWith("audio") ? "m4a" : "mp4";
  return sub;
}

export async function startTrack(
  room: Room,
  p: Participant,
  sid: string,
  opts: { kind: unknown; mime: unknown },
): Promise<Track> {
  const s = await sessionById(sid);
  if (!s || s.room_id !== room.id) throw new StudioError(404, "not_found", "No such session.");
  if (s.status !== "recording") throw new StudioError(409, "not_recording", "That recording has stopped.");
  const kind = opts.kind === "video" ? "video" : opts.kind === "audio" ? "audio" : null;
  if (!kind) throw new StudioError(400, "bad_kind", "kind is audio or video.");
  if (kind === "video" && s.video !== 1) throw new StudioError(403, "plan_limit", "This session records audio only.", { limit: "video" });
  const mime = String(opts.mime ?? "").slice(0, 100);
  if (!MIME_OK.test(mime)) throw new StudioError(400, "bad_mime", "Unsupported recording format.");
  const existing = await q1<Track>("SELECT * FROM studio_tracks WHERE session_id = ? AND participant_id = ? AND kind = ?", [sid, p.id, kind]);
  if (existing) return trackRow(existing);
  const t: Track = {
    id: id("t"),
    session_id: sid,
    participant_id: p.id,
    participant_name: p.name,
    kind,
    mime,
    status: "recording",
    parts: 0,
    bytes: 0,
    expected_parts: null,
    offset_ms: Math.max(0, Date.now() - s.started_at * 1000),
    duration_ms: null,
    storage_key: null,
    created_at: now(),
    completed_at: null,
    assembled_at: null,
  };
  await exec(
    `INSERT INTO studio_tracks(id, session_id, participant_id, participant_name, kind, mime, status, offset_ms, created_at)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    [t.id, t.session_id, t.participant_id, t.participant_name, t.kind, t.mime, t.status, t.offset_ms, t.created_at],
  );
  return t;
}

let usedCache: { at: number; bytes: number } | null = null;
async function studioBytes(): Promise<number> {
  if (usedCache && Date.now() - usedCache.at < 30_000) return usedCache.bytes;
  const row = await q1<{ b: number }>("SELECT COALESCE(SUM(bytes), 0) AS b FROM studio_tracks");
  usedCache = { at: Date.now(), bytes: n(row?.b) };
  return usedCache.bytes;
}

export async function putPart(room: Room, p: Participant, tid: string, seq: number, data: Uint8Array) {
  const t = await trackById(tid);
  if (!t || t.participant_id !== p.id) throw new StudioError(404, "not_found", "No such track.");
  const s = await sessionById(t.session_id);
  if (!s || s.room_id !== room.id) throw new StudioError(404, "not_found", "No such track.");
  if (!Number.isInteger(seq) || seq < 0 || seq > 100_000) throw new StudioError(400, "bad_seq", "Part number out of range.");
  if (!data.byteLength) throw new StudioError(400, "empty_part", "Empty part.");
  if (data.byteLength > MAX_PART_BYTES) throw new StudioError(413, "part_too_big", "Part too large.");
  if (s.status === "ready" || t.status === "ready" || t.status === "assembling") {
    throw new StudioError(409, "track_closed", "This track is already assembled.");
  }
  const at = now();
  if (s.status === "recording" && at > s.allowed_until) {
    // The plan's minutes ran out mid-session: stop it for everyone. This part
    // was recorded inside the allowance's grace, so it is still kept.
    await stopSession(s.id);
  }
  if (at > s.allowed_until + 120) {
    throw new StudioError(402, "upgrade_required", "The recording reached this month's limit on the host's plan.", { limit: "minutes" });
  }
  if (!(await storage.hasRoom(data.byteLength, studioBytes))) {
    throw new StudioError(507, "storage_full", "Recording storage is full right now. Your local copy is safe; try again shortly.");
  }
  await storage.putPart(storage.partKey(s.id, t.id, seq), data);
  await exec(
    `INSERT INTO studio_parts(track_id, seq, bytes, created_at) VALUES(?,?,?,?)
     ON CONFLICT (track_id, seq) DO UPDATE SET bytes = excluded.bytes, created_at = excluded.created_at`,
    [t.id, seq, data.byteLength, at],
  );
  const agg = await q1<{ c: number; b: number }>("SELECT COUNT(*) AS c, COALESCE(SUM(bytes),0) AS b FROM studio_parts WHERE track_id = ?", [t.id]);
  await exec("UPDATE studio_tracks SET parts = ?, bytes = ? WHERE id = ?", [n(agg?.c), n(agg?.b), t.id]);
  if (usedCache) usedCache.bytes += data.byteLength;
  return { parts: n(agg?.c), bytes: n(agg?.b), sessionStatus: at > s.allowed_until ? "finishing" : s.status };
}

export async function completeTrack(room: Room, p: Participant, tid: string, opts: { parts?: unknown; durationMs?: unknown }) {
  const t = await trackById(tid);
  if (!t || t.participant_id !== p.id) throw new StudioError(404, "not_found", "No such track.");
  const s = await sessionById(t.session_id);
  if (!s || s.room_id !== room.id) throw new StudioError(404, "not_found", "No such track.");
  const expected = Number.isInteger(opts.parts) ? Number(opts.parts) : null;
  const duration = Number.isFinite(Number(opts.durationMs)) ? Math.max(0, Math.round(Number(opts.durationMs))) : null;
  await exec(
    "UPDATE studio_tracks SET status = 'uploaded', expected_parts = ?, duration_ms = ?, completed_at = ? WHERE id = ? AND status = 'recording'",
    [expected, duration, now(), t.id],
  );
  // Assembling a long track takes a while; the response does not wait for it.
  void assembleTrack(t.id).catch((e) => console.error("studio assemble:", e));
  return { status: "uploaded", parts: t.parts, expected };
}

/** Concatenate a track's parts into one file. Safe to call twice: it claims the track first. */
export async function assembleTrack(tid: string): Promise<boolean> {
  const claimed = await exec(
    "UPDATE studio_tracks SET status = 'assembling' WHERE id = ? AND status = 'uploaded'",
    [tid],
  );
  if (!claimed) return false;
  const t = (await trackById(tid))!;
  try {
    const seqs = (await q<{ seq: number }>("SELECT seq FROM studio_parts WHERE track_id = ? ORDER BY seq", [tid])).map((r) => n(r.seq));
    if (!seqs.length) {
      await exec("UPDATE studio_tracks SET status = 'failed', assembled_at = ? WHERE id = ?", [now(), tid]);
    } else {
      const key = storage.finalKey(t.session_id, t.id, extFor(t.mime));
      const total = await storage.assemble(
        seqs.map((s) => storage.partKey(t.session_id, t.id, s)),
        key,
        t.mime.split(";")[0],
      );
      await exec("UPDATE studio_tracks SET status = 'ready', storage_key = ?, bytes = ?, assembled_at = ? WHERE id = ?", [key, total, now(), tid]);
      await storage.removePrefix(`${t.session_id}/${t.id}/`).catch(() => {});
      await exec("DELETE FROM studio_parts WHERE track_id = ?", [tid]);
    }
  } catch (e) {
    // Back to uploaded so the sweep retries it.
    await exec("UPDATE studio_tracks SET status = 'uploaded' WHERE id = ?", [tid]);
    throw e;
  }
  await maybeFinishSession(t.session_id);
  return true;
}

/** When every track of a stopped session is assembled (or given up on), the session is ready. */
export async function maybeFinishSession(sid: string, opts: { force?: boolean } = {}): Promise<boolean> {
  const s = await sessionById(sid);
  if (!s || s.status !== "finishing") return false;
  const tracks = await tracksOf(sid);
  const waiting = tracks.filter((t) => t.status !== "ready" && t.status !== "failed");
  if (waiting.length && !opts.force) return false;
  const t = now();
  const claimed = await exec(
    "UPDATE studio_sessions SET status = 'ready', ready_at = ?, expires_at = ? WHERE id = ? AND status = 'finishing'",
    [t, t + s.retention_days * 86400, sid],
  );
  if (!claimed) return false;
  const { notifySessionReady } = await import("./notify");
  void notifySessionReady(sid).catch((e) => console.error("studio notify:", e));
  return true;
}

export async function deleteSession(user: { id: number }, sid: string): Promise<boolean> {
  const s = await sessionById(sid);
  if (!s || s.owner_id !== user.id) return false;
  await storage.removePrefix(`${s.id}/`).catch(() => {});
  await exec("DELETE FROM studio_sessions WHERE id = ?", [s.id]);
  return true;
}

// ---- downloads ---------------------------------------------------------------

/** A download link anyone holding it can use until `exp`: for emails, webhooks, MCP and the CLI. */
export function signedTrackUrl(base: string, tid: string, ttlSeconds = 7 * 86400): string {
  const exp = now() + ttlSeconds;
  const sig = sign(`studio-track:${tid}:${exp}`);
  return `${base}/api/v1/studio/tracks/${tid}/download?exp=${exp}&sig=${sig}`;
}

export function verifyTrackSignature(tid: string, exp: string | null, sig: string | null): boolean {
  if (!exp || !sig || !/^\d+$/.test(exp)) return false;
  if (Number(exp) < now()) return false;
  return equals(sig, sign(`studio-track:${tid}:${exp}`));
}

export function trackFilename(t: Track, roomName: string, startedAt: number): string {
  const day = new Date(startedAt * 1000).toISOString().slice(0, 16).replace("T", "_").replace(":", "");
  const who = t.participant_name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") || "guest";
  const show = roomName.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "session";
  return `${show}_${day}_${who}_${t.kind}.${extFor(t.mime)}`;
}

export function siteBase(): string {
  return (process.env["SITE_URL"] || "https://p0dcasters.com").replace(/\/$/, "");
}

/** A session with its tracks, as the dashboard, API, MCP and CLI return it. */
export async function sessionView(s: Session, room: Room, opts: { links?: boolean } = {}) {
  const tracks = await tracksOf(s.id);
  const base = siteBase();
  return {
    id: s.id,
    room: room.slug,
    status: s.status,
    plan: isPlanId(s.plan) ? s.plan : "free",
    video: s.video === 1,
    startedAt: s.started_at,
    stoppedAt: s.stopped_at,
    readyAt: s.ready_at,
    expiresAt: s.expires_at,
    durationSeconds: s.stopped_at ? s.stopped_at - s.started_at : now() - s.started_at,
    tracks: tracks.map((t) => ({
      id: t.id,
      participant: t.participant_name,
      kind: t.kind,
      mime: t.mime,
      status: t.status,
      bytes: t.bytes,
      parts: t.parts,
      offsetMs: t.offset_ms,
      durationMs: t.duration_ms,
      filename: trackFilename(t, room.name, s.started_at),
      ...(opts.links && t.status === "ready" ? { url: signedTrackUrl(base, t.id) } : {}),
    })),
  };
}

export async function sessionsOfRoom(room: Room, limit = 50): Promise<Session[]> {
  return (await q<Session>("SELECT * FROM studio_sessions WHERE room_id = ? ORDER BY started_at DESC LIMIT ?", [room.id, limit])).map(
    (s) => sessionRow(s)!,
  );
}

export async function roomById(rid: string): Promise<Room | null> {
  return roomRow(await q1<Room>("SELECT * FROM studio_rooms WHERE id = ?", [rid]));
}

// ---- the sweep ---------------------------------------------------------------

/**
 * Housekeeping, every few minutes from instrumentation.ts:
 * - sessions recording past their allowance are stopped;
 * - tracks of stopped sessions that never said "complete" (closed tab, crash)
 *   are assembled from the parts that did arrive, after FINISH_GRACE_SECONDS;
 * - tracks stuck uploaded (a failed assembly) are retried;
 * - sessions past retention are deleted, files first;
 * - old signals and long-gone participants are dropped.
 */
export async function sweep(at = now()): Promise<Record<string, number>> {
  const out = { stopped: 0, assembled: 0, finished: 0, expired: 0 };
  for (const s of await q<{ id: string }>("SELECT id FROM studio_sessions WHERE status = 'recording' AND allowed_until < ?", [at])) {
    await stopSession(s.id);
    out.stopped++;
  }
  const stale = await q<{ id: string }>(
    `SELECT t.id FROM studio_tracks t JOIN studio_sessions s ON s.id = t.session_id
      WHERE s.status = 'finishing' AND s.stopped_at < ? AND t.status = 'recording'`,
    [at - FINISH_GRACE_SECONDS],
  );
  for (const t of stale) {
    await exec("UPDATE studio_tracks SET status = 'uploaded', completed_at = ? WHERE id = ? AND status = 'recording'", [at, t.id]);
    if (await assembleTrack(t.id).catch(() => false)) out.assembled++;
  }
  // Assemblies that failed (back to uploaded) or died with the process (stuck assembling).
  const retry = await q<{ id: string }>(
    "SELECT id FROM studio_tracks WHERE (status = 'uploaded' AND COALESCE(completed_at, created_at) < ?) OR (status = 'assembling' AND COALESCE(completed_at, created_at) < ?)",
    [at - 60, at - 1800],
  );
  for (const t of retry) {
    await exec("UPDATE studio_tracks SET status = 'uploaded' WHERE id = ? AND status = 'assembling'", [t.id]);
    if (await assembleTrack(t.id).catch(() => false)) out.assembled++;
  }
  for (const s of await q<{ id: string }>("SELECT id FROM studio_sessions WHERE status = 'finishing' AND stopped_at < ?", [at - FINISH_GRACE_SECONDS])) {
    if (await maybeFinishSession(s.id, { force: true })) out.finished++;
  }
  for (const s of await q<{ id: string }>("SELECT id FROM studio_sessions WHERE status = 'ready' AND expires_at < ?", [at])) {
    await storage.removePrefix(`${s.id}/`).catch(() => {});
    await exec("DELETE FROM studio_sessions WHERE id = ?", [s.id]);
    out.expired++;
  }
  await exec("DELETE FROM studio_signals WHERE created_at < ?", [at - 600]);
  await exec("DELETE FROM studio_participants WHERE last_seen < ?", [at - 7 * 86400]);
  return out;
}
