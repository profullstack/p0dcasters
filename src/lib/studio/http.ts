import type { User } from "@/lib/auth/session";
import { studioUser } from "./auth";
import { StudioError, participantByToken, roomBySlug, roomById, sessionById, trackById, type Participant, type Room } from "./core";

/** Route handler plumbing shared by every /api/v1/studio route. */

export const NO_STORE = { "cache-control": "private, no-store" };

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

export async function requireUser(req: Request): Promise<User> {
  const u = await studioUser(req);
  if (!u) throw new StudioError(401, "sign_in_required", "Sign in at https://p0dcasters.com/login, or send Authorization: Bearer <p0ds_ key>.");
  return u;
}

export async function body<T = Record<string, unknown>>(req: Request): Promise<T> {
  try {
    const v = await req.json();
    return (v && typeof v === "object" ? v : {}) as T;
  } catch {
    return {} as T;
  }
}

export async function roomOr404(slug: string): Promise<Room> {
  const room = await roomBySlug(slug);
  if (!room) throw new StudioError(404, "not_found", "No such room.");
  return room;
}

export async function ownedRoom(req: Request, slug: string): Promise<{ user: User; room: Room }> {
  const user = await requireUser(req);
  const room = await roomBySlug(slug);
  if (!room || room.owner_id !== user.id) throw new StudioError(404, "not_found", "No such room.");
  return { user, room };
}

export function participantToken(req: Request): string | null {
  return req.headers.get("x-studio-token")?.trim() || null;
}

export async function participantIn(req: Request, room: Room): Promise<Participant> {
  const p = await participantByToken(room, participantToken(req));
  if (!p) throw new StudioError(401, "not_joined", "Join the room first.");
  return p;
}

/** The room and participant behind a track (uploads come from guests, so no account). */
export async function trackContext(req: Request, tid: string) {
  const track = await trackById(tid);
  if (!track) throw new StudioError(404, "not_found", "No such track.");
  const session = await sessionById(track.session_id);
  const room = session ? await roomById(session.room_id) : null;
  if (!session || !room) throw new StudioError(404, "not_found", "No such track.");
  const participant = await participantIn(req, room);
  return { track, session, room, participant };
}

export type Params<T> = { params: Promise<T> };
