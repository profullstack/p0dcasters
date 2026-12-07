import { createApiKey, deleteApiKey, listApiKeys } from "@/lib/studio/auth";
import { StudioError, errorResponse } from "@/lib/studio/core";
import { body, json, requireUser } from "@/lib/studio/http";
import { currentUser } from "@/lib/auth/session";

export const dynamic = "force-dynamic";

/** Personal keys for the p0d CLI and the MCP server (Authorization: Bearer p0ds_...). */
export async function GET(req: Request) {
  try {
    const user = await requireUser(req);
    return json({ keys: await listApiKeys(user.id) });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Browser session only: a key cannot mint more keys. */
export async function POST(req: Request) {
  try {
    const user = await currentUser();
    if (!user) throw new StudioError(401, "sign_in_required", "Sign in to make a key.");
    const b = await body<{ label?: string }>(req);
    return json({ key: await createApiKey(user.id, String(b.label ?? "p0d CLI")), note: "Shown once. Keep it like a password." }, 201);
  } catch (e) {
    return errorResponse(e);
  }
}

export async function DELETE(req: Request) {
  try {
    const user = await requireUser(req);
    const b = await body<{ id?: string }>(req);
    return json({ ok: await deleteApiKey(user.id, String(b.id ?? "")) });
  } catch (e) {
    return errorResponse(e);
  }
}
