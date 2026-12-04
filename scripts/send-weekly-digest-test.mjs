#!/usr/bin/env bun
// A read-only, one-recipient transport check. The recipient is intentionally
// fixed to Riotcoder so this can never turn into a list send by accident.
import { createClient } from "@profullstack/libsql-pg";
import { promoBlock } from "@profullstack/cross-promo";
import { sendBatches } from "@profullstack/weekly-digest";
import {
  buildIssue,
  isoWeek,
  listUnsubscribeHeaders,
  recipientDigest,
  slotFor,
  slotFrom,
  sqlStore,
} from "../src/lib/newsletter.ts";
import { sendMail } from "../src/lib/auth/mail.ts";
import { secret } from "../src/lib/auth/crypto.ts";

const TO = "riotcoder@profullstack.com";
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");

const client = createClient({ url, dialect: "sqlite" });
const db = {
  all: async (sql, params = []) => (await client.execute({ sql, args: params })).rows,
  run: async (sql, params = []) => Number((await client.execute({ sql, args: params })).rowsAffected ?? 0),
};

try {
  const store = sqlStore(db, { ddl: false });
  const now = new Date();
  const slotAt = slotFor(now, slotFrom(process.env));
  const week = isoWeek(slotAt);
  const until = Math.floor(Math.min(now.getTime(), slotAt.getTime()) / 1000);
  const data = await store.gather(until, week);
  const promo = await promoBlock({ site: "p0dcasters.com", audience: "podcasters", seed: week });
  const issue = buildIssue(data, promo);
  if (issue.payload.top.length !== 10) {
    throw new Error(`expected ten ranked listings for the test issue, found ${issue.payload.top.length}`);
  }

  const account = await db.all("SELECT id FROM users WHERE lower(email) = lower(?) LIMIT 1", [TO]);
  const userId = account[0] ? Number(account[0].id) : 0;
  const owned = userId ? await store.owned(userId, issue.payload.since, issue.payload.until) : [];
  const body = recipientDigest(issue, userId, secret(), owned);
  const mail = {
    to: TO,
    ...body,
    subject: `[TEST] ${issue.subject}`,
    headers: listUnsubscribeHeaders(userId, secret()),
  };
  const [result] = await sendBatches([mail], {
    batchSize: 1,
    concurrency: 1,
    send: (message) => sendMail(message.to, message.subject, message.html, message.text, message.headers),
  });
  if (result?.error) throw new Error(result.error);
  console.log(JSON.stringify({
    to: TO,
    week,
    subject: mail.subject,
    providerId: result?.id ?? null,
    topCount: issue.payload.top.length,
    ownerCount: owned.length,
    unsubscribeHeaders: Object.keys(mail.headers),
  }));
} finally {
  await client.close();
}
