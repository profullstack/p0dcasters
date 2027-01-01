import { createGateway } from "@profullstack/x402-gateway";
import { RETRIEVAL_AGENTS, TRAINING_AGENTS } from "@profullstack/x402-gateway/agents";
import { SESSION_COOKIE } from "@/lib/auth/cookie";

// This module is imported by the middleware, which runs in the edge runtime:
// nothing here may import node:, and nothing from src/lib that does (db.ts,
// auth/crypto.ts) either. The gateway itself is Web Crypto + fetch only.

// Next inlines `process.env.FOO` at build time, so a literal lookup freezes
// (and usually drops) the value into the build output. Read through a variable
// key to keep it a real runtime lookup — same reason as src/lib/db.ts.
function env(key: string): string | undefined {
  return process.env[key];
}

// Who pays and who reads free. The library's lists are the documented pairs
// (GPTBot / OAI-SearchBot, ClaudeBot / Claude-SearchBot, meta-externalagent /
// Meta-ExternalFetcher, Applebot-Extended / Applebot). The extras below are the
// agents the old hand-written robots.txt named that the library does not, kept
// on the record so an auditor grepping for them still finds a decision.
//
// Lightpanda is a headless browser, not a crawler with an operator page, but on
// 2026-10-06 it was 86% of the site's traffic: 999 residential addresses in one
// hour, each loading one page plus its prefetches (~81 requests in 27 s) and
// leaving. That stays under the per-address allowance in lib/throttle.ts, and
// because it runs JavaScript every visit counted as a live reader in the
// analytics (322 "active users"). It names itself, so it is charged like GPTBot.
export const TRAINING = [...TRAINING_AGENTS, "cohere-ai", "Lightpanda"];
export const RETRIEVAL = [
  ...RETRIEVAL_AGENTS,
  "Applebot",
  "Amazonbot",
  "DuckAssistBot",
  "MistralAI-User",
  "YouBot",
];

// OVH's VPS fleet, measured on rssamplifier 2026-08-28: vps-*.vps.ovh.net hosts
// wearing "Chrome/148" and fetching every page. Hosting ranges serve no
// readers, only machines, so these are answered with a tiny 403 before
// anything else runs. The gateway reads the address from the LAST hop of
// x-forwarded-for (the one Railway's proxy appends), so a client cannot step
// around this by seeding the header.
const OVH_VPS_RANGES = [
  "51.38.0.0/16",
  "54.38.0.0/16",
  "141.94.0.0/16",
  "145.239.0.0/16",
  "149.202.0.0/16",
  "151.80.0.0/16",
  "57.129.0.0/16",
  "213.32.0.0/16",
];

// The fleet's own crawlers, by name AND address: dev2's docker networks,
// loopback and dev2's public address (apps.buffalo).
const OWN_NETWORKS = ["172.16.0.0/12", "127.0.0.0/8", "23.95.228.174/32"];
const OWN_CRAWLERS = [{ userAgent: "niche-db/", cidrs: OWN_NETWORKS }];

// A signed-in reader is not judged by their client string (a hint only). Only
// the cookie's presence is checked here: verifying it needs the database, which
// the edge runtime cannot reach, and a made-up cookie buys nothing but a page
// render the session check then refuses.
function signedIn(request: Request): boolean {
  const cookie = request.headers.get("cookie") ?? "";
  return cookie.split(";").some((c) => c.trim().startsWith(`${SESSION_COOKIE}=`));
}

// Sells a day of crawl access to training crawlers over x402, settled by
// CoinPay in USDC. Without COINPAY_X402_KEY and CRAWL_PAY_TO the gateway still
// answers training crawlers 402, but with an empty offer and a page that says
// payments are off: nothing is sold, and nothing is given away either.
export const gateway = createGateway({
  siteUrl: "https://p0dcasters.com",
  siteName: "p0dcasters",
  coinpay: { apiKey: env("COINPAY_X402_KEY") },
  payTo: env("CRAWL_PAY_TO"),
  contact: "mailto:hello@p0dcasters.com",
  // A refused crawler may still read the map of the site, so the refusal is
  // legible to it rather than a wall. robots.txt and /crawl are always open.
  //
  // /mcp is how an agent uses the directory, not how it copies it, so no
  // user-agent list or spoofed-browser check ever answers it 402. Connector
  // clients (claude.ai's custom-connector verifier among them) read any non-2xx
  // without WWW-Authenticate as "needs sign-in", find no OAuth metadata and
  // fail with "couldn't register with the sign-in service" (2026-11-11). The
  // endpoint keeps its own per-caller budget in lib/throttle.ts.
  // /api/v1/mcp/oauth/ is the open sign-in those same clients insist on
  // (lib/mcp/open-oauth.ts); /.well-known/ is open by default.
  // /api/v1/studio/ is the podcast recorder: every route there needs a session,
  // a p0ds_ key or a room's participant token, so there is nothing to crawl and
  // the p0d CLI must reach it without a browser's headers. CoinPay posts the
  // payment webhook from its own servers.
  openPaths: ["/llms.txt", "/skill.md", "/mcp", "/api/mcp", "/api/v1/mcp/oauth/", "/api/v1/studio/", "/api/webhooks/coinpay"],
  training: TRAINING,
  retrieval: RETRIEVAL,
  denyCidrs: OVH_VPS_RANGES,
  // A request that says "Chrome/…" but sends no Sec-Fetch-Mode is an HTTP
  // client with a copied string: every Chromium since 76 sends that header on
  // every request and nothing can strip it. Charged like GPTBot. A crawler
  // that declares itself (Googlebot's evergreen string claims Chrome too) is
  // judged by the lists above, never by this.
  chargeSpoofedBrowsers: true,
  // These are SHAPES (the session cookie's name), which any client can
  // send, so they are a hint, never a pass (x402-gateway 0.18.3 `sessionCookie`):
  // they spare an odd browser string, but GPTBot wearing one is still charged.
  // They used to be `exempt`, which let a forged one read free.
  sessionCookie: signedIn,
  // A browser from a data centre pays (x402-gateway 0.25). 2027-01-01, dev2
  // nginx, 19 hours: 98% of the 392k Chrome page loads this site served came
  // from 5,889 Tencent Cloud and Huawei Cloud addresses, a few pages an hour
  // each with the surge challenge solved, so no rate limit could see them.
  // People do not read podcast pages from cloud VMs. Verified Googlebot and
  // Bingbot are checked by address first and still read free.
  chargeHosting: true,
  // Our own NicheDB crawler (niche-db/0.1) reaches this site over dev2's
  // docker network. It reads free and is never counted as the swarm; the name
  // alone, from anywhere else, buys nothing.
  trustedCrawlers: OWN_CRAWLERS,
});
