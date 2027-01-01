import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { SQL } from "bun";

const DB = process.env.TEST_DATABASE_URL;
if (DB) process.env.DATABASE_URL = DB;
process.env.COINPAY_WEBHOOK_SECRET ??= "whsecret_test_only";

const proof = await import("../src/lib/conversions/proof.ts");
const net = await import("../src/lib/conversions/public-read.ts");
const claims = await import("../src/lib/conversions/claims.ts");
const listing = await import("../src/lib/conversions/listing.ts");
const plc = await import("../src/lib/conversions/placements.ts");
const outbox = await import("../src/lib/conversions/outbox.ts");
const { ensureConversionTables, withLock } = await import("../src/lib/conversions/db.ts");
const { handleCoinpayWebhook } = await import("../src/lib/studio/billing.ts");
const profiles = await import("../src/lib/openprofile/store.ts");
const DAY = 86400;
const nowS = () => Math.floor(Date.now() / 1000);

describe("claim proofs, without a database", () => {
  test("a code is 24 random bytes, kept only as a hash", () => {
    const c = proof.newClaimChallenge(1000);
    expect(Buffer.from(c.token, "base64url").length).toBe(24);
    expect(c.publish).toBe(`profullstack-claim=${c.token}`);
    expect(c.expiresAt).toBe(1000 + DAY);
    const state = { hash: c.hash, expiresAt: c.expiresAt, usedAt: null };
    expect(proof.checkClaimProof([c.publish], state, 1001)).toBe("ok");
    expect(proof.checkClaimProof([`${c.publish}x`], state, 1001)).toBe("missing");
    expect(proof.checkClaimProof([proof.newClaimChallenge(1).publish], state, 1001)).toBe("wrong");
    expect(proof.checkClaimProof([c.publish], state, 1000 + DAY)).toBe("expired");
    expect(proof.checkClaimProof([c.publish], { ...state, usedAt: 5 }, 1001)).toBe("used");
  });

  test("the feed counts in its channel and newest episode, not in an old one", () => {
    const feed = (head, newest, old) => `<rss><channel><title>T</title><description>${head}</description>
      <item><title>Old</title><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate><description>${old}</description></item>
      <item><title>New</title><pubDate>Mon, 01 Jan 2026 00:00:00 GMT</pubDate><description><![CDATA[<p>${newest}</p>]]></description></item></channel></rss>`;
    const has = (xml) => proof.feedProofText(xml).some((t) => t.includes("CODE"));
    expect(has(feed("CODE", "", ""))).toBe(true);
    expect(has(feed("", "CODE", ""))).toBe(true);
    expect(has(feed("", "", "CODE"))).toBe(false);
    expect(proof.feedProofText("not xml at all")).toEqual([]);
  });

  test("a page counts only in a named meta tag in its head", () => {
    expect(proof.pageProofText('<head><meta name="profullstack-claim" content="profullstack-claim=abc"></head>')).toEqual(["profullstack-claim=abc"]);
    expect(proof.pageProofText('<head></head><body><p>profullstack-claim=abc</p><meta name="profullstack-claim" content="x"></body>')).toEqual([]);
    expect(proof.fileProofText("hello profullstack-claim=abc\n")).toEqual([]);
  });

  test("shared names and private addresses", () => {
    for (const h of ["anchor.fm.wordpress.com", "sites.google.com", "alice.github.io", "www.youtube.com", "10.0.0.1", "localhost"]) expect(proof.isSharedName(h)).toBe(true);
    for (const h of ["show.example.com", "www.bbc.co.uk"]) expect(proof.isSharedName(h)).toBe(false);
    for (const ip of ["127.0.0.1", "10.1.1.1", "169.254.169.254", "::1", "fd00::1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::"]) expect(net.isPublicAddress(ip)).toBe(false);
    for (const ip of ["93.184.216.34", "2606:4700::1111"]) expect(net.isPublicAddress(ip)).toBe(true);
  });

  test("the reader refuses internal addresses before dialling", async () => {
    for (const u of ["http://127.0.0.1:5432/", "http://169.254.169.254/latest/", "http://[::1]/", "http://localhost/", "http://2130706433/", "http://[64:ff9b::7f00:1]/", "file:///etc/passwd", "http://a:b@example.com/"])
      expect((await net.readPublic(u, { maxBytes: 100, allowHttp: true })).ok).toBe(false);
    expect((await net.readPublic("http://example.com/", { maxBytes: 100 })).ok).toBe(false);
  });

  test("the merchant signature and customer key match CrawlProof's", () => {
    const body = '{"a":1}';
    expect(outbox.signRequest("s", "p0dcasters", body, 5000)).toBe(`t=5,v1=${createHmac("sha256", "s").update(`5.p0dcasters.${body}`).digest("hex")}`);
    expect(outbox.customerKey("A.b+x@GoogleMail.com")).toBe(outbox.customerKey("ab@gmail.com"));
    expect(outbox.customerKey("a.b@example.com")).not.toBe(outbox.customerKey("ab@example.com"));
  });

  test("the show page carries the card and its slot, and no new script", () => {
    const page = readFileSync(new URL("../src/app/podcast/[slug]/page.tsx", import.meta.url), "utf8");
    expect(page).toContain('<div data-cp-slot="show-claim" data-cp-entity={p.slug}></div>');
    expect(page).toContain("Is this your podcast?");
    expect(page).not.toMatch(/<Script/);
  });
});

describe.skipIf(!DB)("claims and placements against Postgres", () => {
  let sql;
  const u = {};
  const run = `${process.pid}-${Date.now()}`;
  let seq = 0;

  const rows = (text, p = []) => sql.unsafe(text, p);
  const show = async (slug) => (await import("../src/lib/queries.ts")).showBySlug(slug);

  async function addShow(over = {}) {
    const n = ++seq;
    const slug = `cv-${run}-${n}`;
    const r = { feed: `https://feeds${n}.cv-test.example/rss.xml`, link: `https://show${n}-${run}.com/podcast`, ...over };
    await rows(
      `INSERT INTO podcasts(slug, feed_url, title, description, image_url, link, host, author, language, lang_base, category, categories, episode_count, newest_pubdate, score)
       VALUES($1,$2,$3,'From the feed','',$4,$5,'Feed Author','en','en','cvtest','cvtest,other',10,$6,1.5)`,
      [slug, r.feed, `Show ${n}`, r.link, "cv-test.example", nowS()],
    );
    return show(slug);
  }
  /** Proof locations answering with fixed text, and remembering what was asked. */
  const io = (text, where = "feed") => ({
    asked: [],
    async read(url) {
      this.asked.push(url);
      if (where === "feed") return { ok: true, truncated: false, text: `<rss><channel><title>x</title><description>${text}</description></channel></rss>` };
      if (where === "site" && url.endsWith("profullstack-claim.txt")) return { ok: true, truncated: false, text: `${text}\n` };
      return { ok: false, reason: "it answered HTTP 404" };
    },
    async txt(name) {
      this.asked.push(name);
      return where === "dns" ? [text] : [];
    },
  });
  async function verify(p, user, method = "feed") {
    const c = await claims.startClaim(p, user);
    return claims.verifyClaim(p, user, method, io(c.publish, method));
  }
  const code = async (fn) => {
    try {
      await fn();
    } catch (e) {
      return e.code ?? String(e);
    }
    return "no error";
  };
  const order = async (id) => (await rows("SELECT * FROM placement_orders WHERE id = $1", [id]))[0];
  const days = async (id) => (await rows("SELECT day, slot FROM placement_days WHERE order_id = $1 ORDER BY day", [id])).map((d) => Number(d.day));
  const events = async (id) => (await rows("SELECT event_id, body FROM conversion_outbox WHERE event_id LIKE $1 ORDER BY seq", [`${id}:%`])).map((e) => JSON.parse(e.body));
  const pay = (id, over = {}) => ({ orderId: id, ref: `cs_${id}`, paymentId: `pay_${id}`, paidCents: 1900, ...over });
  const owned = async (user = u.a) => {
    const p = await addShow();
    await verify(p, user);
    return p;
  };

  beforeAll(async () => {
    sql = new SQL(DB, { max: 1 });
    await rows(readFileSync(new URL("../db/schema.pg.sql", import.meta.url), "utf8"));
    await ensureConversionTables();
    await rows("INSERT INTO platform_hosts(host, feeds) VALUES('measured-platform.com', 400) ON CONFLICT DO NOTHING");
    const { findOrCreateUser } = await import("../src/lib/auth/session.ts");
    for (const k of ["a", "b", "c"]) u[k] = await findOrCreateUser(`cv-${k}-${run}@example.com`);
  });
  beforeEach(async () => {
    delete process.env.CONVERSIONS_MERCHANT_SECRET;
    delete process.env.PLACEMENT_SALES;
    await rows("DELETE FROM placement_orders");
    await rows("DELETE FROM conversion_outbox");
    await rows("UPDATE show_claims SET created_at = created_at - 7200");
  });
  afterAll(async () => {
    await rows("DELETE FROM podcasts WHERE slug LIKE 'cv-%'");
    await sql.close();
  });

  test("the lazy tables and schema.pg.sql agree, and the way back runs", async () => {
    const shape = () =>
      rows(`SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
             WHERE table_name IN ('show_claims','show_disputes','listing_edits','placement_orders','placement_days','conversion_outbox','podcast_profiles') ORDER BY 1, 2`);
    const indexes = () => rows("SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN ('show_claims','show_disputes','listing_edits','placement_orders','placement_days','conversion_outbox') ORDER BY 1");
    const file = (path) => rows(readFileSync(new URL(`../db/${path}`, import.meta.url), "utf8"));
    await file("rollback/conversions.down.sql");
    await file("schema.pg.sql");
    const fromFile = [await shape(), await indexes()];
    await file("rollback/conversions.down.sql");
    expect((await shape()).map((c) => c.column_name)).not.toContain("verified_feed");
    const { DDL } = await import("../src/lib/conversions/db.ts");
    const { db } = await import("../src/lib/db.ts");
    for (const s of [...profiles.DDL, ...DDL]) await db().execute(s);
    expect([await shape(), await indexes()]).toEqual(fromFile);
  });

  test("claim by each proof; the code itself is never stored", async () => {
    for (const method of ["feed", "site", "dns"]) {
      const p = await addShow();
      const c = await claims.startClaim(p, u.a);
      await rows("UPDATE show_claims SET created_at = created_at - 7200");
      const places = io(c.publish, method);
      expect(await claims.verifyClaim(p, u.a, method, places)).toEqual({ result: "verified" });
      if (method === "site") expect(places.asked[0]).toBe(`${new URL(p.link).origin}/.well-known/profullstack-claim.txt`);
      if (method === "dns") expect(places.asked[0]).toBe(`_profullstack-claim.${new URL(p.link).hostname}`);
      expect(await claims.ownership(p)).toMatchObject({ state: "verified", userId: u.a.id, method });
      const [row] = await rows("SELECT * FROM show_claims WHERE slug = $1", [p.slug]);
      expect(JSON.stringify(row)).not.toContain(c.publish.split("=")[1]);
    }
  });

  test("a used code is refused on replay, and two checks at once spend it once", async () => {
    const p = await addShow();
    const c = await claims.startClaim(p, u.a);
    const both = await Promise.all([1, 2].map(() => code(() => claims.verifyClaim(p, u.a, "feed", io(c.publish)))));
    expect(both.sort()).toEqual(["no error", "used"]);
    const again = claims.verifyClaim(p, u.a, "feed", io(c.publish));
    await expect(again).rejects.toThrow(/used already.*Get a new code/);
  });

  test("an expired code, a wrong code, no code, and a code for another show", async () => {
    const p = await addShow();
    const other = await addShow();
    expect(await code(() => claims.verifyClaim(p, u.a, "feed", io("")))).toBe("no_code");
    const c = await claims.startClaim(p, u.a);
    expect(await code(() => claims.verifyClaim(other, u.a, "feed", io(c.publish)))).toBe("no_code");
    await claims.startClaim(other, u.a);
    expect(await code(() => claims.verifyClaim(other, u.a, "feed", io(c.publish)))).toBe("wrong_code");
    // Somebody else publishing this person's code gains nothing.
    await claims.startClaim(p, u.b);
    expect(await code(() => claims.verifyClaim(p, u.b, "feed", io(c.publish)))).toBe("wrong_code");
    expect(await code(() => claims.verifyClaim(p, u.a, "feed", io("nothing here")))).toBe("not_found");
    await rows("UPDATE show_claims SET expires_at = $1 WHERE slug = $2", [nowS() - 1, p.slug]);
    await expect(claims.verifyClaim(p, u.a, "feed", io(c.publish))).rejects.toThrow(/24 hours old.*Get a new code/);
    expect((await claims.ownership(p)).state).toBe("none");
  });

  test("shared hosts prove nothing by DNS or site, and the feed still does", async () => {
    for (const link of ["https://anchor.fm/some-show", "https://some-show.buzzsprout.com", "https://some-show.libsyn.com", "https://alice.github.io", "https://x.measured-platform.com/a"]) {
      const p = await addShow({ link });
      const c = await claims.startClaim(p, u.a);
      for (const m of ["dns", "site"]) {
        const places = io(c.publish, m);
        expect(await code(() => claims.verifyClaim(p, u.a, m, places))).toBe("shared_host");
        expect(places.asked).toEqual([]);
      }
      expect(await claims.verifyClaim(p, u.a, "feed", io(c.publish))).toEqual({ result: "verified" });
      await rows("UPDATE show_claims SET created_at = created_at - 7200");
    }
  });

  test("starting and checking are rate limited", async () => {
    const p = await addShow();
    for (let i = 0; i < 5; i++) await claims.startClaim(p, u.c);
    expect(await code(() => claims.startClaim(p, u.c))).toBe("too_many");
    const tries = await Promise.all(Array.from({ length: 12 }, () => code(() => claims.verifyClaim(p, u.c, "feed", io("")))));
    expect(tries.filter((t) => t === "not_found").length).toBe(10);
    expect(tries.filter((t) => t === "too_many").length).toBe(2);
  });

  test("a second person's good proof opens a dispute and changes nothing until staff decide", async () => {
    const p = await owned(u.a);
    expect(await verify(p, u.b)).toEqual({ result: "dispute" });
    expect(await claims.ownership(p)).toMatchObject({ state: "verified", userId: u.a.id });
    expect(await code(() => claims.startClaim(p, u.b))).toBe("in_dispute");
    expect(await code(() => listing.saveListing(p, u.b, { author: "Mallory" }))).toBe("not_owner");
    await listing.saveListing(p, u.a, { description: "The first owner's words" });

    const d = (await claims.openDisputes()).find((x) => x.slug === p.slug);
    await claims.resolveDispute(d.id, "grant", "staff@example.com", null);
    expect(await claims.ownership(p)).toMatchObject({ state: "verified", userId: u.b.id });
    expect((await show(p.slug)).description).toBe("From the feed");
    expect(await code(() => listing.saveListing(p, u.a, { author: "Old owner" }))).toBe("not_owner");
    expect(await code(() => claims.resolveDispute(d.id, "decline", "staff@example.com", null))).toBe("already_settled");
  });

  test("two people proving one unclaimed show at once: one owner, one dispute", async () => {
    const p = await addShow();
    const got = await Promise.all([verify(p, u.a), verify(p, u.b)]);
    expect(got.map((g) => g.result).sort()).toEqual(["dispute", "verified"]);
    expect((await rows("SELECT count(*)::int AS n FROM podcast_profiles WHERE slug = $1", [p.slug]))[0].n).toBe(1);
  });

  test("an OpenProfile claim is a holder too, but not proof", async () => {
    const p = await addShow();
    await rows("INSERT INTO podcast_profiles(slug, owner_user_id, owner_email, claimed_at, claim_method, updated_at) VALUES($1,$2,'x',1,'owner-email',1)", [p.slug, u.a.id]);
    expect((await claims.ownership(p)).state).toBe("claimed");
    expect(await code(() => listing.saveListing(p, u.a, { author: "A" }))).toBe("not_owner");
    expect(await verify(p, u.b)).toEqual({ result: "dispute" });
    expect(await verify(p, u.a)).toEqual({ result: "verified" });
  });

  test("a changed feed or site needs proving again; a cosmetic change does not", async () => {
    const p = await owned();
    const state = async () => (await claims.ownership(await show(p.slug))).state;
    await rows("UPDATE podcasts SET feed_url = $1 WHERE slug = $2", [`${p.feed_url.replace("https://", "http://www.")}/`, p.slug]);
    expect(await state()).toBe("verified");
    await rows("UPDATE podcasts SET feed_url = 'https://elsewhere.example/rss' WHERE slug = $1", [p.slug]);
    expect(await state()).toBe("lapsed");
    expect(await code(async () => listing.saveListing(await show(p.slug), u.a, { author: "A" }))).toBe("verify_again");
    await rows("UPDATE podcasts SET feed_url = $1, link = 'https://new-site.com' WHERE slug = $2", [p.feed_url, p.slug]);
    expect(await state()).toBe("lapsed");
    expect(await verify(await show(p.slug), u.a)).toEqual({ result: "verified" });
    expect(await state()).toBe("verified");
  });

  test("edits: owner only, listed fields only, survive a reload, and hand back", async () => {
    const p = await owned();
    expect(await code(() => listing.saveListing(p, null, { author: "X" }))).toBe("sign_in_required");
    expect(await code(() => listing.saveListing(p, u.b, { author: "X" }))).toBe("not_owner");
    for (const bad of [{ title: "X" }, { score: "99" }, { link: "https://evil.example" }, { author: "" }, { author: 5 }, { category: "no such subject" }, { author: "BBC Radio 4", constructor: "x" }, {}])
      expect(await code(() => listing.saveListing(p, u.a, bad))).toBe("bad_field");
    expect((await show(p.slug)).author).toBe("Feed Author");

    await listing.saveListing(p, u.a, { description: "First", author: "Me" });
    await listing.saveListing(await show(p.slug), u.a, { description: "Second" });
    expect(await show(p.slug)).toMatchObject({ description: "Second", author: "Me", score: p.score, title: p.title });
    // The reload puts a fresh row in place.
    await rows("UPDATE podcasts SET description = 'Newer from the feed', author = 'Feed Author' WHERE slug = $1", [p.slug]);
    await listing.reapplyListings();
    expect(await show(p.slug)).toMatchObject({ description: "Second", author: "Me" });
    await listing.saveListing(await show(p.slug), u.a, { description: null });
    expect(await show(p.slug)).toMatchObject({ description: "Newer from the feed", author: "Me" });
  });

  test("a network's name cannot be taken as an author", async () => {
    const { NETWORKS } = await import("../src/lib/networks.ts");
    const name = NETWORKS.flatMap((n) => n.match.owners ?? [])[0];
    expect(name).toBeTruthy();
    const p = await owned();
    expect(await code(() => listing.saveListing(p, u.a, { author: name }))).toBe("bad_field");
  });

  test("sales are off unless switched on, and need the verified owner", async () => {
    const p = await owned();
    const open = async () => ({ url: "https://pay.example/1" });
    expect(await code(() => plc.buy(p, u.a, open))).toBe("not_on_sale");
    process.env.PLACEMENT_SALES = "on";
    expect(await code(() => plc.buy(p, u.b, open))).toBe("not_owner");
    expect(await code(() => plc.buy(p, null, open))).toBe("sign_in_required");
    const first = await plc.buy(p, u.a, open);
    expect(first.url).toBe("https://pay.example/1");
    // A second click gets the same checkout, not a second hold.
    expect(await plc.buy(p, u.a, async () => ({ url: "https://pay.example/2" }))).toEqual(first);
    expect(Number((await rows("SELECT count(*) AS n FROM placement_orders"))[0].n)).toBe(1);
  });

  test("a payment page that does not open lets the week go at once", async () => {
    process.env.PLACEMENT_SALES = "on";
    const p = await owned();
    const boom = async () => {
      throw new Error("down");
    };
    expect(await code(() => plc.buy(p, u.a, boom))).toBe("payment_unavailable");
    const [o] = await rows("SELECT * FROM placement_orders");
    expect(o.status).toBe("failed");
    expect(await days(o.id)).toEqual([]);
    expect((await events(o.id)).map((e) => [e.status, e.reason])).toEqual([["created", undefined], ["failed", "provider_error"]]);
  });

  /** Fill every slot for the horizon except one seven-day run. */
  async function onlyOneWeekLeft(at) {
    const first = Math.floor(at / DAY) + 1;
    await rows("INSERT INTO placement_orders(id, slug, user_id, feed_key, status, amount_cents, created_at, hold_expires_at) VALUES('filler','filler',0,'f','completed',0,0,0)");
    await rows(
      `INSERT INTO placement_days(day, slot, order_id) SELECT d, 1, 'filler' FROM generate_series($1::int, $1::int + 40) d`,
      [first],
    );
    await rows("INSERT INTO placement_orders(id, slug, user_id, feed_key, status, amount_cents, created_at, hold_expires_at) VALUES('filler2','filler2',0,'f','completed',0,0,0)");
    await rows(`INSERT INTO placement_days(day, slot, order_id) SELECT d, 2, 'filler2' FROM generate_series($1::int + 7, $1::int + 40) d`, [first]);
    return first;
  }

  test("simultaneous buyers for the last slot: exactly one gets it", async () => {
    const shows = await Promise.all(Array.from({ length: 12 }, () => addShow()));
    const at = nowS();
    const first = await onlyOneWeekLeft(at);
    const buyers = shows.map((_, i) => ({ id: 900000 + i, email: `cv-buyer-${i}@example.com` }));
    const got = await Promise.all(shows.map((p, i) => code(() => plc.reserve(p, buyers[i], at))));
    expect(got.filter((g) => g === "no error").length).toBe(1);
    expect(got.filter((g) => g === "sold_out").length).toBe(11);
    const taken = await rows("SELECT order_id, day FROM placement_days WHERE slot = 2 AND day < $1", [first + 7]);
    expect(taken.length).toBe(7);
    expect(new Set(taken.map((t) => t.order_id)).size).toBe(1);
    // A refused buyer leaves nothing behind.
    expect(Number((await rows("SELECT count(*) AS n FROM placement_orders WHERE status = 'held'"))[0].n)).toBe(1);
    // And the database itself refuses the same slot twice, lock or no lock.
    await expect(rows("INSERT INTO placement_days(day, slot, order_id) VALUES($1, 2, 'filler')", [first]).then((r) => r)).rejects.toThrow(/duplicate key/);
  });

  test("an expired hold frees the slot for the next buyer", async () => {
    const at = nowS();
    const [p, q] = [await addShow(), await addShow()];
    await onlyOneWeekLeft(at);
    const r = await plc.reserve(p, u.a, at);
    expect(await code(() => plc.reserve(q, u.b, at + 60))).toBe("sold_out");
    const r2 = await plc.reserve(q, u.b, at + 301);
    expect((await order(r.id)).status).toBe("expired");
    expect((await days(r2.id)).length).toBe(7);
    expect((await events(r.id)).at(-1)).toMatchObject({ status: "failed", reason: "expired" });
  });

  const webhook = (orderId, over = {}) => {
    const body = JSON.stringify({
      id: `evt_${Math.random()}`,
      type: over.type ?? "payment.confirmed",
      data: { payment_id: `pay_${orderId}`, checkout_session_id: `cs_${orderId}`, status: over.status ?? "confirmed", amount_usd: over.amount ?? "19.00", metadata: { type: "featured_week", placement_order: orderId, checkout_option: "featured_week", checkout_total_cents: "1900" } },
    });
    const t = nowS();
    const sig = `t=${t},v1=${createHmac("sha256", over.secret ?? process.env.COINPAY_WEBHOOK_SECRET).update(`${t}.${body}`).digest("hex")}`;
    return handleCoinpayWebhook(body, sig);
  };

  test("only the signed webhook settles, and repeated deliveries settle once", async () => {
    const p = await owned();
    const r = await plc.reserve(p, u.a);
    expect((await webhook(r.id, { secret: "wrong" })).status).toBe(401);
    expect((await webhook(r.id, { type: "payment.detected", status: "pending" })).body.ignored).toBeTruthy();
    expect((await order(r.id)).status).toBe("held");
    const all = await Promise.all([webhook(r.id), webhook(r.id), webhook(r.id, { type: "payment.forwarded", status: "forwarded" })]);
    expect(all.every((x) => x.status === 200)).toBe(true);
    expect(all.filter((x) => x.body.settled).length).toBe(1);
    expect((await order(r.id)).status).toBe("scheduled");
    const paid = await rows("SELECT * FROM studio_payments WHERE ref = $1", [`cs_${r.id}`]);
    expect(paid.map((x) => [x.plan, Number(x.amount_cents)])).toEqual([["featured_week", 1900]]);
    expect((await events(r.id)).map((e) => e.status)).toEqual(["created", "settled"]);
    expect((await webhook("plc_unknown")).body).toMatchObject({ ok: true, settled: false, status: "unknown" });
  });

  test("paying too little, twice, or too late", async () => {
    const at = nowS();
    const a = await plc.reserve(await addShow(), u.a, at);
    expect(await plc.settle(pay(a.id, { paidCents: 500 }), at)).toMatchObject({ settled: true, status: "refund_due" });
    expect(await days(a.id)).toEqual([]);

    const b = await plc.reserve(await addShow(), u.a, at);
    await plc.settle(pay(b.id), at);
    expect(await plc.settle(pay(b.id, { ref: "cs_second", paymentId: "pay_second" }), at)).toMatchObject({ settled: false, note: "second payment" });
    expect((await plc.ordersForStaff()).find((o) => o.id === b.id).staff_note).toContain("cs_second");

    // The hold lapsed, then the money came: the next free week, all seven days of it.
    const c = await plc.reserve(await addShow(), u.b, at);
    const late = at + 3 * DAY;
    await plc.sweepPlacements(late);
    expect((await order(c.id)).status).toBe("expired");
    expect(await plc.settle(pay(c.id), late)).toMatchObject({ settled: true, status: "scheduled" });
    expect((await days(c.id)).length).toBe(7);
    expect((await days(c.id))[0]).toBeGreaterThan(Math.floor(late / DAY));
    await rows("DELETE FROM studio_payments WHERE plan = 'featured_week'");
  });

  test("a placement is labelled, starts when it is shown, ends after seven days, and is reported", async () => {
    const at = nowS();
    const p = await owned();
    const r = await plc.reserve(p, u.a, at);
    await plc.settle(pay(r.id), at);
    const begin = plc.dayStart((await order(r.id)).start_day);
    expect(await plc.sponsoredToday(at)).toEqual([]);
    await plc.sweepPlacements(begin + 60);
    expect(await order(r.id)).toMatchObject({ status: "active", started_at: null });
    expect((await plc.sponsoredToday(begin + 90)).map((x) => x.slug)).toEqual([p.slug]);
    await plc.sponsoredToday(begin + 500);
    expect(Number((await order(r.id)).started_at)).toBe(begin + 90);
    expect((await plc.sponsoredToday(begin + 7 * DAY - 1)).length).toBe(1);
    expect(await plc.sponsoredToday(begin + 7 * DAY)).toEqual([]);
    await plc.sweepPlacements(begin + 7 * DAY + 60);
    await plc.sweepPlacements(begin + 7 * DAY + 120);
    const done = await order(r.id);
    expect([done.status, Number(done.ended_at)]).toEqual(["completed", begin + 7 * DAY]);
    expect((await events(r.id)).map((e) => e.status)).toEqual(["created", "settled", "fulfilled"]);
    // Ranking is the score, and nothing here wrote to it.
    expect((await show(p.slug)).score).toBe(p.score);

    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { SponsoredCard } = await import("../src/components/Sponsored.tsx");
    expect(renderToStaticMarkup(createElement(SponsoredCard, { p }))).toContain(">Sponsored</span>");
  });

  test("a show that leaves the directory is retried for a day, then a refund is due and recorded", async () => {
    const at = nowS();
    const [gone, back] = [await owned(), await owned(u.b)];
    const [g, b] = [await plc.reserve(gone, u.a, at), await plc.reserve(back, u.b, at)];
    await plc.settle(pay(g.id), at);
    await plc.settle(pay(b.id), at);
    const begin = plc.dayStart((await order(g.id)).start_day);
    await rows("UPDATE podcasts SET slug = slug || '-off' WHERE slug = ANY($1::text[])", [`{${gone.slug},${back.slug}}`]);
    await plc.sweepPlacements(begin + 60);
    expect(await order(g.id)).toMatchObject({ status: "scheduled" });
    expect(Number((await order(g.id)).fault_since)).toBe(begin + 60);
    // One comes back in time and runs.
    await rows("UPDATE podcasts SET slug = $1 WHERE slug = $2", [back.slug, `${back.slug}-off`]);
    await plc.sweepPlacements(begin + 3600);
    expect(await order(b.id)).toMatchObject({ status: "active", fault_since: null });
    await plc.sponsoredToday(begin + 3700);
    await plc.sweepPlacements(begin + DAY + 120);
    expect(await order(g.id)).toMatchObject({ status: "refund_due", reason: "the show is no longer in the directory" });
    expect((await order(b.id)).status).toBe("active");
    expect((await days(g.id)).some((d) => d > Math.floor(begin / DAY) + 1)).toBe(false);

    expect(await code(() => plc.recordRefund(b.id, "rf", "staff"))).toBe("not_due");
    await plc.recordRefund(g.id, "rf_1", "staff");
    expect(await code(() => plc.recordRefund(g.id, "rf_1", "staff"))).toBe("not_due");
    expect((await events(g.id)).at(-1)).toMatchObject({ status: "refunded", refundId: "rf_1", refundMinor: 1900 });
  });

  test("a paid order with no free week waits, and is refunded after a day", async () => {
    const at = nowS();
    const r = await plc.reserve(await addShow(), u.a, at);
    await plc.sweepPlacements(at + 400);
    for (const slot of [1, 2]) {
      await rows("INSERT INTO placement_orders(id, slug, user_id, feed_key, status, amount_cents, created_at, hold_expires_at) VALUES($1,$1,0,'f','completed',0,0,0)", [`full${slot}`]);
      await rows("INSERT INTO placement_days(day, slot, order_id) SELECT d, $1::int, $2 FROM generate_series($3::int, $3::int + 45) d", [slot, `full${slot}`, Math.floor(at / DAY)]);
    }
    expect(await plc.settle(pay(r.id), at + 500)).toMatchObject({ settled: true, status: "paid" });
    await plc.sweepPlacements(at + 3600);
    expect((await order(r.id)).status).toBe("paid");
    await plc.sweepPlacements(at + 500 + DAY + 1);
    expect(await order(r.id)).toMatchObject({ status: "refund_due", reason: "no free week" });
  });

  test("outbox: silent without a secret, retried through an outage, sent once, and the sale never waits", async () => {
    const at = nowS();
    const r = await plc.reserve(await addShow(), u.a, at);
    expect((await plc.settle(pay(r.id), at)).settled).toBe(true);
    let calls = [];
    const down = async () => {
      calls.push("down");
      throw new TypeError("fetch failed");
    };
    expect(await outbox.flushOutbox({ fetch: down })).toEqual({ sent: 0, failed: 0 });
    expect(calls).toEqual([]);

    process.env.CONVERSIONS_MERCHANT_SECRET = "merchant-test";
    expect(await outbox.flushOutbox({ fetch: down })).toEqual({ sent: 0, failed: 2 });
    expect(await outbox.flushOutbox({ fetch: down })).toEqual({ sent: 0, failed: 0 });
    expect(calls.length).toBe(2);
    await rows("UPDATE conversion_outbox SET next_at = 0");
    calls = [];
    const up = async (url, init) => {
      calls.push({ url, ...init });
      return Response.json({ ok: true, result: "created" });
    };
    // Two servers sweeping together still send each event once.
    const both = await Promise.all([outbox.flushOutbox({ fetch: up }), outbox.flushOutbox({ fetch: up })]);
    expect(both[0].sent + both[1].sent).toBe(2);
    expect(calls.length).toBe(2);
    const settled = calls.find((c) => JSON.parse(c.body).status === "settled");
    expect(settled.url).toBe("https://crawlproof.com/api/conversions/orders");
    expect(settled.headers["x-conversions-merchant"]).toBe("p0dcasters");
    expect(settled.headers["x-conversions-signature"]).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/);
    expect(JSON.parse(settled.body)).toMatchObject({ schema: 1, eventId: `${r.id}:settled`, merchantId: "p0dcasters", orderId: r.id, product: "featured_week", currency: "USD", eligibleNetMinor: 1900, internal: false });
    expect(settled.body).not.toContain("@example.com");
    await rows("DELETE FROM studio_payments WHERE plan = 'featured_week'");
  });

  test("the lock helper rolls back on an error", async () => {
    await expect(
      withLock("t", async (tx) => {
        await tx.run("INSERT INTO conversion_outbox(event_id, body, created_at, next_at) VALUES('x:1','{}',0,0) RETURNING event_id");
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect((await rows("SELECT 1 FROM conversion_outbox WHERE event_id = 'x:1'")).length).toBe(0);
  });
});
