import { deleteRoom, errorResponse, ownerPlan, publicRoom, siteBase, updateRoom } from "@/lib/studio/core";
import { studioUser } from "@/lib/studio/auth";
import { body, json, ownedRoom, roomOr404, type Params } from "@/lib/studio/http";

export const dynamic = "force-dynamic";

/** What the room page needs (public), plus the settings for its owner. */
export async function GET(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const room = await roomOr404(slug);
    const plan = await ownerPlan(room);
    const user = await studioUser(req);
    const owner = user?.id === room.owner_id;
    return json({
      room: publicRoom(room, plan),
      isOwner: owner,
      ...(owner
        ? {
            settings: {
              url: `${siteBase()}/studio/r/${room.slug}`,
              editorEmails: room.editor_emails ? room.editor_emails.split(",") : [],
              webhookUrl: room.webhook_url,
              webhookSecret: room.webhook_secret,
              brand: { name: room.brand_name, color: room.brand_color },
            },
          }
        : {}),
    });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Owner: { name?, editorEmails?, webhookUrl?, brandName?, brandColor?, rotateWebhookSecret? }. */
export async function PATCH(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const { user, room } = await ownedRoom(req, slug);
    const b = await body<Record<string, unknown>>(req);
    const next = await updateRoom(user, room, {
      name: typeof b.name === "string" ? b.name : undefined,
      editorEmails: b.editorEmails,
      webhookUrl: b.webhookUrl === undefined ? undefined : (b.webhookUrl as string | null),
      brandName: b.brandName === undefined ? undefined : (b.brandName as string | null),
      brandColor: b.brandColor === undefined ? undefined : (b.brandColor as string | null),
      rotateWebhookSecret: b.rotateWebhookSecret === true,
    });
    return json({
      ok: true,
      room: { slug: next.slug, name: next.name, editorEmails: next.editor_emails ? next.editor_emails.split(",") : [], webhookUrl: next.webhook_url, webhookSecret: next.webhook_secret, brand: { name: next.brand_name, color: next.brand_color } },
    });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Owner: delete the room, every session and every file. */
export async function DELETE(req: Request, { params }: Params<{ slug: string }>) {
  try {
    const { slug } = await params;
    const { user, room } = await ownedRoom(req, slug);
    await deleteRoom(user, room);
    return json({ ok: true });
  } catch (e) {
    return errorResponse(e);
  }
}
