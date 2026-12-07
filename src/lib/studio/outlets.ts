import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { now } from "@/lib/auth/crypto";
import { exec, n, q1 } from "./db";
import { StudioError, siteBase, signedTrackUrl, tracksOf, trackFilename, type Room, type Session } from "./core";
import { accessToken, pfetch, PROVIDERS, type ProviderId } from "./connect";

/**
 * What Studio does with a linked nixamp or PairUX account.
 *
 *   publish  a finished track -> plays on the host's nixamp server (POST /api/links/play,
 *            nixamp fetches our signed track URL).
 *   live     the room's mix, while recording ->
 *              nixamp: MediaRecorder webm/opus chunks, relayed through us to
 *                      <server>/api/channels/p0d-<room>/chunk (the token stays here);
 *              PairUX: an MCP `go_live` on one of the host's channels hands the
 *                      browser a publish-only LiveKit token; it publishes the mix
 *                      straight to PairUX's SFU and pings `live_heartbeat`.
 *   record   PairUX's own server-side recordings, listed through MCP
 *            `list_recordings`, beside Studio's local tracks.
 *
 * Every call runs as the room's OWNER with the owner's own linked token.
 */

// ---- SSRF guard ---------------------------------------------------------------

function privateV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}
function privateV6(ip: string): boolean {
  const x = ip.toLowerCase();
  if (x === "::1" || x === "::") return true;
  if (x.startsWith("::ffff:")) return privateV4(x.slice(7));
  return /^f[cd]/.test(x) || /^fe[89ab]/.test(x);
}
export function privateIp(ip: string): boolean {
  return isIP(ip) === 4 ? privateV4(ip) : isIP(ip) === 6 ? privateV6(ip) : true;
}

/**
 * A nixamp server address comes from the user's nixamp account, i.e. from the
 * user. Before we POST to it: https only, no credentials, and a hostname that
 * resolves only to public addresses.
 */
export async function publicHttpsBase(raw: string): Promise<string> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new StudioError(400, "bad_server", "That nixamp server has no valid address.");
  }
  if (u.protocol !== "https:" || u.username || u.password) throw new StudioError(400, "bad_server", "Studio only talks to nixamp servers over https.");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map((a) => a.address);
  if (!addrs.length || addrs.some(privateIp)) throw new StudioError(400, "bad_server", "That nixamp server is not on a public address.");
  return u.origin;
}

// ---- nixamp -------------------------------------------------------------------

export type NixampServer = { id: string; name: string; url: string };

export async function nixampServers(userId: number): Promise<NixampServer[]> {
  const tok = await accessToken(userId, "nixamp");
  const res = await pfetch(`${PROVIDERS.nixamp.issuer}/api/v1/servers`, { headers: { authorization: `Bearer ${tok}` } });
  const body = (await res.json().catch(() => ({}))) as { servers?: { id: unknown; name?: unknown; url?: unknown }[]; error?: string };
  if (!res.ok) throw new StudioError(502, "nixamp", `nixamp: ${body.error || res.status}`);
  return (body.servers ?? [])
    .filter((s) => typeof s.url === "string")
    .map((s) => ({ id: String(s.id), name: String(s.name ?? s.url), url: String(s.url) }));
}

async function nixampServer(userId: number, serverId?: string): Promise<NixampServer & { base: string }> {
  const list = await nixampServers(userId);
  if (!list.length) throw new StudioError(409, "no_server", "Your nixamp account has no server yet: add one at https://nixamp.com.");
  const s = serverId ? list.find((x) => x.id === serverId) : list[0];
  if (!s) throw new StudioError(404, "not_found", "No such server on your nixamp account.");
  return { ...s, base: await publicHttpsBase(s.url) };
}

async function nixampCall(base: string, tok: string, path: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${tok}`);
  const res = await pfetch(`${base}${path}`, { ...init, headers, redirect: "error" });
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new StudioError(res.status === 409 ? 409 : 502, "nixamp", `nixamp server: ${body.error || res.status}`);
  return body;
}

/** Play finished tracks on the host's nixamp server, one link per track. */
export async function publishToNixamp(
  userId: number,
  session: Session,
  room: Room,
  opts: { server?: string; tracks?: string[] },
): Promise<{ server: string; published: { track: string; filename: string }[] }> {
  if (session.status !== "ready") throw new StudioError(409, "not_ready", "That session's tracks are not ready yet.");
  const all = (await tracksOf(session.id)).filter((t) => t.status === "ready");
  const pick = opts.tracks?.length ? all.filter((t) => opts.tracks!.includes(t.id)) : all.filter((t) => t.kind === "audio");
  if (!pick.length) throw new StudioError(409, "no_tracks", "No ready tracks to publish.");
  const srv = await nixampServer(userId, opts.server);
  const tok = await accessToken(userId, "nixamp");
  const published: { track: string; filename: string }[] = [];
  for (const t of pick) {
    await nixampCall(srv.base, tok, "/api/links/play", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: signedTrackUrl(siteBase(), t.id, 30 * 86400), live: false }),
    });
    published.push({ track: t.id, filename: trackFilename(t, room.name, session.started_at) });
  }
  return { server: srv.name, published };
}

// ---- PairUX (MCP over Streamable HTTP, JSON responses, stateless) -------------

export async function pairuxTool<T = Record<string, unknown>>(userId: number, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const tok = await accessToken(userId, "pairux");
  const res = await pfetch(`${PROVIDERS.pairux.issuer}/api/v1/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    result?: { structuredContent?: T; isError?: boolean; content?: { text?: string }[] };
    error?: { message?: string };
  };
  if (!res.ok || body.error) throw new StudioError(res.status === 401 ? 409 : 502, "pairux", `PairUX: ${body.error?.message || res.status}`);
  if (body.result?.isError) throw new StudioError(400, "pairux", `PairUX: ${body.result.content?.[0]?.text || "the tool failed"}`);
  if (body.result?.structuredContent !== undefined) return body.result.structuredContent;
  const text = body.result?.content?.[0]?.text ?? "{}";
  try {
    return JSON.parse(text) as T;
  } catch {
    return { text } as T;
  }
}

export type PairuxRecording = { id: string; subject: string | null; status: string; duration_seconds: number | null; playback_url: string | null; created_at: string };

export async function pairuxRecordings(userId: number): Promise<PairuxRecording[]> {
  const r = await pairuxTool<{ recordings?: PairuxRecording[] } | PairuxRecording[]>(userId, "list_recordings");
  return Array.isArray(r) ? r : (r.recordings ?? []);
}

export async function pairuxChannels(userId: number): Promise<{ handle: string; name: string; url?: string }[]> {
  const r = await pairuxTool<{ channels?: { handle: string; name: string; url?: string }[] }>(userId, "list_channels");
  return r.channels ?? [];
}

// ---- live ---------------------------------------------------------------------

export type LiveTarget =
  | { provider: "nixamp"; base: string; server: string; channel: string; listenUrl: string }
  | { provider: "pairux"; sessionId: string; liveUrl: string; channelUrl: string | null };

export async function liveOf(roomId: string): Promise<{ target: LiveTarget; startedAt: number } | null> {
  const row = await q1<{ target: string; started_at: number }>("SELECT target, started_at FROM studio_live WHERE room_id = ?", [roomId]);
  if (!row) return null;
  try {
    return { target: JSON.parse(row.target) as LiveTarget, startedAt: n(row.started_at) };
  } catch {
    return null;
  }
}

/** What the browser needs to start sending: nixamp relays through us, PairUX goes direct. */
export type LiveStart =
  | { provider: "nixamp"; mode: "relay"; chunkUrl: string; listenUrl: string; server: string }
  | { provider: "pairux"; mode: "livekit"; url: string; token: string; liveUrl: string; channelUrl: string | null; sessionId: string };

export async function startLive(
  userId: number,
  room: Room,
  opts: { provider: ProviderId; server?: string; channel?: string; title?: string },
): Promise<LiveStart> {
  if (await liveOf(room.id)) await stopLive(userId, room).catch(() => {});
  const title = (opts.title || room.name).slice(0, 160);
  if (opts.provider === "nixamp") {
    const srv = await nixampServer(userId, opts.server);
    const channel = `p0d-${room.slug}`.slice(0, 60);
    const target: LiveTarget = { provider: "nixamp", base: srv.base, server: srv.name, channel, listenUrl: `${srv.base}/api/channels/${channel}` };
    await saveLive(room, userId, target);
    return { provider: "nixamp", mode: "relay", chunkUrl: `/api/v1/studio/rooms/${room.slug}/live/chunk`, listenUrl: target.listenUrl, server: srv.name };
  }
  let channel = opts.channel?.replace(/^@/, "");
  if (!channel) {
    const chans = await pairuxChannels(userId);
    if (!chans.length) throw new StudioError(409, "no_channel", "Your PairUX account has no channel you can go live on: make one at https://pairux.com.");
    channel = chans[0].handle;
  }
  const b = await pairuxTool<{ sessionId: string; url: string; token: string; liveUrl: string; channelUrl?: string }>(userId, "go_live", {
    channel,
    title,
    description: `Recorded live in p0dcasters Studio: ${siteBase()}/studio`,
  });
  if (!b.url || !b.token || !b.sessionId) throw new StudioError(502, "pairux", "PairUX did not return a live room.");
  const target: LiveTarget = { provider: "pairux", sessionId: b.sessionId, liveUrl: b.liveUrl, channelUrl: b.channelUrl ?? null };
  await saveLive(room, userId, target);
  return { provider: "pairux", mode: "livekit", url: b.url, token: b.token, liveUrl: b.liveUrl, channelUrl: b.channelUrl ?? null, sessionId: b.sessionId };
}

async function saveLive(room: Room, userId: number, target: LiveTarget): Promise<void> {
  await exec("DELETE FROM studio_live WHERE room_id = ?", [room.id]);
  await exec("INSERT INTO studio_live(room_id, owner_id, provider, target, started_at, chunks) VALUES(?,?,?,?,?,0)", [
    room.id,
    userId,
    target.provider,
    JSON.stringify(target),
    now(),
  ]);
}

/** One MediaRecorder chunk for a nixamp live, in order. The first one claims the channel. */
export async function liveChunk(userId: number, room: Room, data: Uint8Array, mime: string): Promise<void> {
  const live = await liveOf(room.id);
  if (!live || live.target.provider !== "nixamp") throw new StudioError(409, "not_live", "This room is not live on nixamp.");
  const t = live.target;
  const tok = await accessToken(userId, "nixamp");
  const format = /ogg/.test(mime) ? "ogg" : /mp4/.test(mime) ? "mp4" : "webm";
  await nixampCall(t.base, tok, `/api/channels/${encodeURIComponent(t.channel)}/chunk?format=${format}&name=${encodeURIComponent(room.name.slice(0, 80))}`, {
    method: "POST",
    headers: { "content-type": mime || "audio/webm" },
    body: data as unknown as BodyInit,
  });
  await exec("UPDATE studio_live SET chunks = chunks + 1 WHERE room_id = ?", [room.id]).catch(() => 0);
}

export async function liveHeartbeat(userId: number, room: Room): Promise<void> {
  const live = await liveOf(room.id);
  if (live?.target.provider === "pairux") await pairuxTool(userId, "live_heartbeat", { sessionId: live.target.sessionId });
}

export async function stopLive(userId: number, room: Room): Promise<boolean> {
  const live = await liveOf(room.id);
  if (!live) return false;
  await exec("DELETE FROM studio_live WHERE room_id = ?", [room.id]);
  const t = live.target;
  if (t.provider === "nixamp") {
    const tok = await accessToken(userId, "nixamp").catch(() => null);
    if (tok) await nixampCall(t.base, tok, `/api/channels/${encodeURIComponent(t.channel)}/stop`, { method: "POST" }).catch(() => null);
  } else {
    await pairuxTool(userId, "end_live", { sessionId: t.sessionId }).catch(() => null);
  }
  return true;
}

export function liveView(live: { target: LiveTarget; startedAt: number } | null) {
  if (!live) return null;
  const t = live.target;
  return t.provider === "nixamp"
    ? { provider: "nixamp" as const, startedAt: live.startedAt, listenUrl: t.listenUrl, server: t.server }
    : { provider: "pairux" as const, startedAt: live.startedAt, listenUrl: t.liveUrl, channelUrl: t.channelUrl };
}
