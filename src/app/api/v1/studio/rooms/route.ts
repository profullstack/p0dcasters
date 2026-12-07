import { createRoom, errorResponse, roomsOf, siteBase } from "@/lib/studio/core";
import { body, json, requireUser } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

function roomJson(r: Awaited<ReturnType<typeof roomsOf>>[number]) {
  return {
    slug: r.slug,
    name: r.name,
    url: `${siteBase()}/studio/r/${r.slug}`,
    editorEmails: r.editor_emails ? r.editor_emails.split(",") : [],
    webhookUrl: r.webhook_url,
    brand: { name: r.brand_name, color: r.brand_color },
    createdAt: r.created_at,
  };
}

/** The caller's rooms. */
export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    return json({ rooms: (await roomsOf(user.id)).map(roomJson) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Make a room: { name } -> a permanent link. */
export async function POST(req: Request) {
  try {
    const user = await requireUser(req);
    const b = await body<{ name?: string }>(req);
    const room = await createRoom(user, String(b.name ?? ""));
    return json({ room: roomJson(room) }, 201);
  } catch (e) {
    return errorResponse(e);
  }
}
