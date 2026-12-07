/**
 * p0dcasters Studio: the plans, their limits and their prices. ONE file.
 *
 * Every number a buyer sees or a limit the server enforces comes from here:
 * the /studio plan table, the checkout pages, the 402/403 answers from the
 * API and the retention sweep. Change a price or a limit here and nowhere
 * else. Prices are USD, charged once per term through CoinPay (no renewals:
 * crypto has no card on file, so a term simply ends and the plan drops back
 * to Free until it is bought again).
 *
 * The prices below are the proposed launch prices (2026-12-07) and are not
 * confirmed yet: keep them trivially editable.
 */

export type PlanId = "free" | "solo" | "studio";

export type Plan = {
  id: PlanId;
  name: string;
  tagline: string;
  /** USD per term. null = not sold (Free). */
  price: { month: number; year: number } | null;
  /** Recording minutes per calendar month (UTC), counted per session, not per track. */
  minutesPerMonth: number;
  /** Guests who may join a room at once, besides the host. */
  guests: number;
  /** Days a finished session's tracks are kept before the sweep deletes them. */
  retentionDays: number;
  /** A separate camera track per participant. */
  video: boolean;
  /** Email the room owner (and the room's extra editors) when tracks are ready. */
  notifications: boolean;
  /** A signed POST to the room's webhook URL when tracks are ready. */
  webhooks: boolean;
  /** Room page shows the owner's brand name and colour instead of p0dcasters'. */
  branding: boolean;
  /** People sharing the plan, the owner included. Each seat gets Solo limits. */
  seats: number;
  /** Rooms the owner may have. */
  rooms: number;
  /** Transcripts: not built yet; shown as "coming soon" on paid plans. */
  transcripts: "no" | "coming-soon";
};

export const PLANS: Record<PlanId, Plan> = {
  free: {
    id: "free",
    name: "Free",
    tagline: "Try it on a real episode.",
    price: null,
    minutesPerMonth: 60,
    guests: 1,
    retentionDays: 30,
    video: false,
    notifications: false,
    webhooks: false,
    branding: false,
    seats: 1,
    rooms: 1,
    transcripts: "no",
  },
  solo: {
    id: "solo",
    name: "Solo",
    tagline: "For one show that records every week.",
    price: { month: 15, year: 144 },
    minutesPerMonth: 600,
    guests: 5,
    retentionDays: 90,
    video: true,
    notifications: true,
    webhooks: false,
    branding: false,
    seats: 1,
    rooms: 10,
    transcripts: "coming-soon",
  },
  studio: {
    id: "studio",
    name: "Studio",
    tagline: "For a production team recording for clients.",
    price: { month: 79, year: 756 },
    minutesPerMonth: 600,
    guests: 5,
    retentionDays: 90,
    video: true,
    notifications: true,
    webhooks: true,
    branding: true,
    seats: 5,
    rooms: 100,
    transcripts: "coming-soon",
  },
};

export const PAID: PlanId[] = ["solo", "studio"];

export type Term = "month" | "year";
export const TERM_MONTHS: Record<Term, number> = { month: 1, year: 12 };

export function isPlanId(v: unknown): v is PlanId {
  return v === "free" || v === "solo" || v === "studio";
}

export function isPaidPlan(v: unknown): v is "solo" | "studio" {
  return v === "solo" || v === "studio";
}

/** "Save 20%" from the real prices, never typed. */
export function yearlySaving(plan: Plan): number {
  if (!plan.price) return 0;
  const full = plan.price.month * 12;
  return Math.round(((full - plan.price.year) / full) * 100);
}

/** What a Studio seat member records under: Solo's limits, paid for by the owner. */
export const SEAT_PLAN: PlanId = "solo";

/** Hard ceiling on one session, whatever the plan says: a forgotten Record button. */
export const MAX_SESSION_SECONDS = 4 * 3600;

/** A minute of grace past the monthly allowance before uploads are refused. */
export const GRACE_SECONDS = 60;

/** The plan table rows, in order, as the landing page prints them. */
export function featureRows(): { label: string; value: (p: Plan) => string }[] {
  const yes = (b: boolean) => (b ? "Yes" : "No");
  return [
    { label: "Recording time", value: (p) => `${p.minutesPerMonth / 60} hour${p.minutesPerMonth === 60 ? "" : "s"} a month${p.seats > 1 ? " per seat" : ""}` },
    { label: "Guests per session", value: (p) => `${p.guests} + host` },
    { label: "Tracks kept for", value: (p) => `${p.retentionDays} days` },
    { label: "Separate video tracks", value: (p) => yes(p.video) },
    { label: "Email when tracks are ready", value: (p) => yes(p.notifications) },
    { label: "Webhook when tracks are ready", value: (p) => yes(p.webhooks) },
    { label: "Your brand on the room page", value: (p) => yes(p.branding) },
    { label: "Seats", value: (p) => String(p.seats) },
    { label: "Rooms", value: (p) => String(p.rooms) },
    { label: "Transcripts", value: (p) => (p.transcripts === "coming-soon" ? "Coming soon" : "No") },
  ];
}
