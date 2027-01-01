import type { Podcast } from "@/lib/db";
import { all, one } from "@/lib/db";
import { now } from "@/lib/auth/crypto";
import type { User } from "@/lib/auth/session";
import { normalizeLang } from "@/lib/format";
import { networkOf } from "@/lib/networks";
import { ownership, requireOwner } from "./claims";
import { ConversionError, ensureConversionTables, withLock } from "./db";
import { writeEdits, type Column, type Values } from "./listing-row";

/**
 * What a verified owner may correct on the listing: description, author,
 * subject and language. Not the title, artwork or links: those identify the
 * show and come from its feed, and the site link is what a claim is proved
 * against. Nothing here touches `score`, so nothing here moves a ranking.
 *
 * The correction is written onto the podcasts row, so every page, search and
 * API answer agrees. The directory reload replaces that row, so the edit and
 * the feed's own value are kept in listing_edits and reapplied by the sweep.
 */
/** One field per thing a person edits. null puts the feed's own value back. */
export type ListingInput = { description?: string | null; author?: string | null; category?: string | null; language?: string | null };
const FIELD_COLUMNS: Record<keyof ListingInput, Column[]> = {
  description: ["description"],
  author: ["author"],
  category: ["category", "categories"],
  language: ["language", "lang_base"],
};

const json = (raw: string | undefined): Values => (raw ? (JSON.parse(raw) as Values) : {});

export async function listingEdits(slug: string): Promise<Values> {
  await ensureConversionTables();
  return json((await one<{ fields: string }>("SELECT fields FROM listing_edits WHERE slug = ?", [slug]))?.fields);
}

function bad(message: string): never {
  throw new ConversionError(400, "bad_field", message);
}
function clean(v: unknown, name: string, max: number): string {
  if (typeof v !== "string") bad(`${name} must be text.`);
  // eslint-disable-next-line no-control-regex
  const s = (v as string).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
  if (!s) bad(`${name} cannot be empty. To put the feed's own value back, clear it.`);
  if (s.length > max) bad(`${name} is over ${max} characters.`);
  return s;
}

async function columnsFor(p: Podcast, input: Record<string, unknown>): Promise<Values> {
  const out: Values = {};
  if (typeof input.description === "string") out.description = clean(input.description, "Description", 4000);
  if (typeof input.author === "string") {
    out.author = clean(input.author, "Author", 200);
    // An author name is how a show is counted as a network's (lib/networks).
    if (networkOf({ ...p, author: out.author })?.slug !== networkOf(p)?.slug) bad("That author is the name of a network this show does not belong to.");
  }
  if (typeof input.category === "string") {
    const c = clean(input.category, "Subject", 60).toLowerCase();
    if (!(await one("SELECT 1 AS x FROM podcasts WHERE category = ? LIMIT 1", [c]))) bad("That subject is not one the directory has. Pick one from the Browse page.");
    out.category = c;
    out.categories = [c, ...(p.categories ?? "").split(",").filter((x) => x && x !== c)].slice(0, 5).join(",");
  }
  if (typeof input.language === "string") {
    const code = normalizeLang(input.language);
    if (!code) bad("Language must be a two-letter code such as en or es.");
    out.language = code;
    out.lang_base = code;
  }
  return out;
}

export async function saveListing(p: Podcast, user: User | null, input: Record<string, unknown>): Promise<Values> {
  const owner = await requireOwner(p, user);
  const names = Object.keys(input);
  const unknown = names.find((k) => !Object.hasOwn(FIELD_COLUMNS, k));
  if (unknown) bad(`${unknown} cannot be edited here. Change it in your feed and the directory follows.`);
  if (!names.length) bad("Nothing to change.");
  for (const k of names) if (input[k] !== null && typeof input[k] !== "string") bad(`${k} must be text, or null to put the feed's own value back.`);
  const set = await columnsFor(p, input);
  const cleared = (names as (keyof ListingInput)[]).filter((k) => input[k] === null).flatMap((k) => FIELD_COLUMNS[k]);

  return withLock(`show:${p.slug}`, async (tx) => {
    const out = await writeEdits(tx, p.slug, (was) => {
      const next: Values = { ...was, ...set };
      for (const c of cleared) delete next[c];
      return next;
    });
    if (!out) throw new ConversionError(404, "not_listed", "This show is not in the directory right now.");
    if (!Object.keys(out.fields).length) await tx.run("DELETE FROM listing_edits WHERE slug = ?", [p.slug]);
    else
      await tx.run(
        `INSERT INTO listing_edits(slug, user_id, fields, original, updated_at) VALUES(?,?,?,?,?)
         ON CONFLICT(slug) DO UPDATE SET user_id = excluded.user_id, fields = excluded.fields, original = excluded.original, updated_at = excluded.updated_at
         RETURNING slug`,
        [p.slug, owner.id, JSON.stringify(out.fields), JSON.stringify(out.original), now()],
      );
    return out.fields;
  });
}

/** After a directory reload the rows carry the feed's text again. Put the corrections back, where the claim still stands. */
export async function reapplyListings(): Promise<number> {
  await ensureConversionTables();
  const rows = await all<Podcast & { e_fields: string }>(
    "SELECT p.*, e.fields AS e_fields FROM listing_edits e JOIN podcasts p ON p.slug = e.slug",
  );
  let n = 0;
  for (const p of rows) {
    const fields = json(p.e_fields);
    if (!(Object.keys(fields) as Column[]).some((c) => p[c] !== fields[c])) continue;
    if ((await ownership(p)).state !== "verified") continue;
    await withLock(`show:${p.slug}`, async (tx) => {
      const out = await writeEdits(tx, p.slug, (was) => was);
      if (out) n += await tx.run("UPDATE listing_edits SET original = ? WHERE slug = ?", [JSON.stringify(out.original), p.slug]);
    });
  }
  return n;
}
