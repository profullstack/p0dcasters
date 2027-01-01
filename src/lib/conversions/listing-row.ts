import type { Tx } from "./db";

/** The columns of a podcasts row an owner's corrections can land on, and how they get there and back. */
export const COLUMNS = ["description", "author", "language", "lang_base", "category", "categories"] as const;
export type Column = (typeof COLUMNS)[number];
export type Values = Partial<Record<Column, string | null>>;

const json = (raw: string | undefined): Values => (raw ? (JSON.parse(raw) as Values) : {});
const keys = (v: Values) => Object.keys(v) as Column[];
type Edit = { user_id: number; fields: string; original: string };

/**
 * Make the row say `next` (our corrections), and keep what the feed says
 * underneath. A column that does not hold our last text holds the feed's: it
 * was never corrected, or the directory was reloaded since. A correction that
 * is gone from `next` gives the column back to the feed.
 */
export async function writeEdits(tx: Tx, slug: string, next: (now: Values) => Values): Promise<{ fields: Values; original: Values } | null> {
  const row = await tx.row<Record<Column, string | null>>(`SELECT ${COLUMNS.join(", ")} FROM podcasts WHERE slug = ? FOR UPDATE`, [slug]);
  if (!row) return null;
  const e = await tx.row<Edit>("SELECT * FROM listing_edits WHERE slug = ?", [slug]);
  const was = json(e?.fields);
  const fields = next(was);
  const feed = json(e?.original);
  for (const c of new Set([...keys(was), ...keys(fields)])) if (!(c in was) || row[c] !== was[c]) feed[c] = row[c];
  const want: Values = { ...feed, ...fields };
  const cols = keys(want).filter((c) => want[c] !== row[c]);
  if (cols.length) await tx.run(`UPDATE podcasts SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE slug = ?`, [...cols.map((c) => want[c]), slug]);
  return { fields, original: Object.fromEntries(keys(fields).map((c) => [c, feed[c] ?? null])) };
}

/** A new owner does not inherit the last one's corrections. */
export async function dropOthersEdits(tx: Tx, slug: string, userId: number): Promise<void> {
  if (!(await tx.row("SELECT 1 AS x FROM listing_edits WHERE slug = ? AND user_id <> ?", [slug, userId]))) return;
  await writeEdits(tx, slug, () => ({}));
  await tx.run("DELETE FROM listing_edits WHERE slug = ?", [slug]);
}
