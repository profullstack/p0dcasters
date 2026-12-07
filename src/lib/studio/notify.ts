import { promoBlock } from "@profullstack/cross-promo";
import { checkUrl, createEvent, sendWebhook } from "@profullstack/webhooks";
import { sendMail } from "@/lib/auth/mail";
import { now } from "@/lib/auth/crypto";
import { exec, n, q1 } from "./db";
import { PLANS, isPlanId } from "./plans";
import { roomById, sessionById, sessionView, siteBase } from "./core";

/**
 * "Your tracks are ready": once per session, claimed by notified_at.
 *
 * Email (Solo and Studio): the room owner plus the room's extra editor
 * addresses, with a link per track (signed, 7 days) and the house
 * cross-promo block. Webhook (Studio): a Standard Webhooks signed POST of a
 * CloudEvent `studio.session.ready` to the room's URL, retried by
 * @profullstack/webhooks, refused for private addresses.
 */

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function size(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function clock(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

export type ReadyMail = { subject: string; text: string; html: string };

export function readyMail(
  roomName: string,
  view: Awaited<ReturnType<typeof sessionView>>,
  promo: { text: string; html: string },
  dashboard: string,
): ReadyMail {
  const ready = view.tracks.filter((t) => t.status === "ready");
  const missing = view.tracks.length - ready.length;
  const subject = `Tracks ready: ${roomName} (${clock(view.durationSeconds)})`;
  const lines = ready.map((t) => `- ${t.participant}, ${t.kind} (${size(t.bytes)}): ${t.url ?? dashboard}`);
  const text = [
    `Your recording in "${roomName}" is ready: ${ready.length} track${ready.length === 1 ? "" : "s"}, ${clock(view.durationSeconds)} long.`,
    "",
    ...lines,
    "",
    missing ? `${missing} track${missing === 1 ? "" : "s"} did not upload (a browser closed before it finished).` : "",
    `Download links work for 7 days. Everything is also on your dashboard: ${dashboard}`,
    "",
    promo.text,
  ]
    .filter((l, i, a) => l !== "" || a[i - 1] !== "")
    .join("\n")
    .trim() + "\n";
  const rows = ready
    .map(
      (t) =>
        `<tr><td style="padding:6px 0">${esc(t.participant)} <span style="color:#6b675e">${t.kind}, ${size(t.bytes)}</span></td><td style="padding:6px 0;text-align:right"><a href="${esc(t.url ?? dashboard)}" style="color:#a8442a;font-weight:700">Download</a></td></tr>`,
    )
    .join("");
  const html = `<!doctype html><html><body style="margin:0;background:#fbfaf7;padding:32px 16px;font:16px/1.6 Georgia,'Iowan Old Style','Times New Roman',serif;color:#1b1a17">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2ded4;border-radius:14px;padding:28px">
<p style="margin:0 0 20px;font-size:20px;font-weight:700;letter-spacing:-.02em;font-family:Menlo,Consolas,monospace">p<span style="color:#a8442a">0</span>dcasters <span style="color:#6b675e;font-weight:400">studio</span></p>
<p style="margin:0 0 18px">Your recording in <b>${esc(roomName)}</b> is ready: ${ready.length} track${ready.length === 1 ? "" : "s"}, ${clock(view.durationSeconds)} long.</p>
<table style="width:100%;border-collapse:collapse;font-size:15px">${rows}</table>
${missing ? `<p style="margin:14px 0 0;color:#6b675e;font-size:14px">${missing} track${missing === 1 ? "" : "s"} did not upload (a browser closed before it finished).</p>` : ""}
<p style="margin:18px 0 0;color:#6b675e;font-size:14px">Download links work for 7 days. Everything is also on <a href="${esc(dashboard)}" style="color:#a8442a">your dashboard</a>.</p>
${promo.html ? `<div style="margin-top:24px;border-top:1px solid #e2ded4;padding-top:18px">${promo.html}</div>` : ""}
</div></body></html>`;
  return { subject, text, html };
}

export async function notifySessionReady(sid: string): Promise<{ mailed: number; webhook: string | null }> {
  const s = await sessionById(sid);
  if (!s || s.status !== "ready") return { mailed: 0, webhook: null };
  const claimed = await exec("UPDATE studio_sessions SET notified_at = ? WHERE id = ? AND notified_at IS NULL", [now(), sid]);
  if (!claimed) return { mailed: 0, webhook: null };
  const room = await roomById(s.room_id);
  if (!room) return { mailed: 0, webhook: null };
  const view = await sessionView(s, room, { links: true });
  if (!view.tracks.some((t) => t.status === "ready")) return { mailed: 0, webhook: null };
  const plan = PLANS[isPlanId(s.plan) ? s.plan : "free"];
  const dashboard = `${siteBase()}/studio#${s.id}`;
  let mailed = 0;
  let webhook: string | null = null;

  if (plan.notifications) {
    const owner = await q1<{ email: string }>("SELECT email FROM users WHERE id = ?", [room.owner_id]);
    const to = [...new Set([owner?.email, ...room.editor_emails.split(",")].map((e) => (e ?? "").trim().toLowerCase()).filter((e) => e.includes("@")))];
    for (const addr of to) {
      try {
        const promo = await promoBlock({ site: "p0dcasters.com", audience: "podcasters", seed: addr }).catch(() => ({ text: "", html: "" }));
        const mail = readyMail(room.name, view, promo, dashboard);
        await sendMail(addr, mail.subject, mail.html, mail.text);
        mailed++;
      } catch (e) {
        console.error("studio ready mail:", e);
      }
    }
  }

  if (plan.webhooks && room.webhook_url && room.webhook_secret) {
    const ok = await checkUrl(room.webhook_url).catch(() => ({ ok: false as const, reason: "lookup failed" }));
    if (!ok.ok) {
      webhook = `refused: ${ok.reason}`;
    } else {
      const event = createEvent("studio.session.ready", { ...view, roomName: room.name, ownerId: n(room.owner_id) }, {
        source: "https://p0dcasters.com/studio",
        subject: s.id,
        id: `evt_${s.id}`,
      });
      const r = await sendWebhook(room.webhook_url, event, { secret: room.webhook_secret });
      webhook = r.ok ? `delivered ${r.status}` : `failed ${r.status ?? r.error}`;
    }
  }
  return { mailed, webhook };
}
