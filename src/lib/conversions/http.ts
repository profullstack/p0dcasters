import type { Podcast } from "@/lib/db";
import { showBySlug } from "@/lib/queries";
import { ConversionError } from "./db";

const headers = { "cache-control": "private, no-store" };
export const reply = (body: Record<string, unknown>, status = 200) => Response.json({ ok: status < 400, ...body }, { status, headers });

export async function jsonBody(req: Request): Promise<Record<string, unknown>> {
  const v = await req.json().catch(() => null);
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new ConversionError(400, "bad_request", "Send a JSON object.");
  return v as Record<string, unknown>;
}

/** Run a handler; a ConversionError is its answer, anything else is a plain 500 with nothing leaked. */
export async function answer(fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ConversionError) return reply({ code: e.code, error: e.message }, e.status);
    console.error("[conversions]", e);
    return reply({ code: "server_error", error: "Something went wrong here. Try again in a minute." }, 500);
  }
}

export async function showOr404(params: Promise<{ slug: string }>): Promise<Podcast> {
  const p = await showBySlug((await params).slug);
  if (!p) throw new ConversionError(404, "not_found", "No such show.");
  return p;
}
