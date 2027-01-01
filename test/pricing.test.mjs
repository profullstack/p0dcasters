import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// /pricing is a server component with no session and no database: rendering it
// here is what a signed-out visitor is sent.
const { PLANS, PAID, featureRows, yearlySaving } = await import("../src/lib/studio/plans.ts");
const { default: PricingPage, metadata } = await import("../src/app/pricing/page.tsx");
const { PlanTable } = await import("../src/components/studio/PlanTable.tsx");

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const html = renderToStaticMarkup(createElement(PricingPage));
// React writes "$15" and a following text node with a comment between them.
const text = html.replace(/<!-- -->/g, "");
const hrefs = [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map((m) => ({ href: m[1], label: m[2].replace(/<!-- -->/g, "") }));

test("/pricing renders signed out: no session, no database, no client code", () => {
  assert.match(text, /<h1>Pricing<\/h1>/);
  assert.ok(text.includes(`It has a ${PLANS.free.name} plan and ${PAID.length} paid plans, ${PLANS.solo.name} and ${PLANS.studio.name}.`));
  assert.equal(metadata.title, "Pricing");
  assert.equal(metadata.alternates.canonical, "https://p0dcasters.com/pricing");
  const source = read("src/app/pricing/page.tsx");
  assert.doesNotMatch(source, /currentUser|@\/lib\/auth|@\/lib\/db|@\/lib\/studio\/db|use client|force-dynamic/);
});

test("every plan in plans.ts is on the page with its price", () => {
  assert.deepEqual(PAID, ["solo", "studio"]);
  for (const plan of Object.values(PLANS)) {
    assert.ok(text.includes(`<h3>${plan.name}</h3>`), `${plan.name} is listed`);
    assert.ok(text.includes(plan.tagline), `${plan.name} has its tagline`);
  }
  for (const id of PAID) {
    const plan = PLANS[id];
    assert.ok(text.includes(`<b>$${plan.price.month}</b>/month`), `${plan.name} monthly price`);
    assert.ok(text.includes(`or $${plan.price.year}/year (save ${yearlySaving(plan)}%)`), `${plan.name} yearly price`);
  }
  assert.ok(text.includes("<b>$0</b>"), "Free is $0");
  // What those are today, so a changed price fails here and is noticed.
  assert.ok(text.includes("<b>$15</b>/month") && text.includes("or $144/year (save 20%)"));
  assert.ok(text.includes("<b>$79</b>/month") && text.includes("or $756/year (save 20%)"));
});

test("every feature row of plans.ts is in the comparison table, for every plan", () => {
  const rows = featureRows();
  assert.equal(rows.length, 10);
  for (const row of rows) {
    const cells = [PLANS.free, PLANS.solo, PLANS.studio].map((plan) => `<td>${row.value(plan)}</td>`).join("");
    assert.ok(text.includes(`<tr><th scope="row">${row.label}</th>${cells}</tr>`), row.label);
  }
});

test("each paid plan has a button to its existing checkout, and Free to sign-in", () => {
  for (const id of PAID) {
    const button = hrefs.find((a) => a.href === `/studio/checkout/${id}`);
    assert.ok(button, `${id} has a checkout button`);
    assert.equal(button.label, `Get ${PLANS[id].name}`);
    assert.match(html, new RegExp(`<a class="btn primary" href="/studio/checkout/${id}">`));
  }
  assert.equal(hrefs.filter((a) => a.href.startsWith("/studio/checkout/")).length, PAID.length);
  assert.ok(hrefs.some((a) => a.href === "/login?next=/studio" && a.label === "Start free"));
  // The checkout those buttons open is the one that takes the money, and it asks for an account.
  const billing = read("src/lib/studio/billing.ts");
  assert.match(billing, /page: `\/studio\/checkout\/\$\{tier\}`/);
  assert.match(billing, /requireAccount: true,\s+signIn: "\/login",/);
  for (const id of PAID) assert.ok(read("src/app/studio/checkout/[tier]/page.tsx").includes(`tier !== "${id}"`));
});

test("/studio and /pricing draw the plans with the same component", () => {
  assert.ok(html.includes(renderToStaticMarkup(createElement(PlanTable))));
  const studio = read("src/app/studio/page.tsx");
  assert.match(studio, /import \{ PlanTable \} from "@\/components\/studio\/PlanTable";/);
  assert.doesNotMatch(studio, /function PlanTable/);
  // Signed in, the plan you hold is a badge, not a button to buy it again.
  const mine = renderToStaticMarkup(createElement(PlanTable, { current: "solo" }));
  assert.ok(mine.includes('<span class="studio-badge">Your plan</span>'));
  assert.ok(!mine.includes('href="/studio/checkout/solo"'));
});

test("the page's words: plain, no em or en dash, no number typed outside plans.ts", () => {
  assert.doesNotMatch(text, /[–—]/);
  const source = read("src/app/pricing/page.tsx");
  assert.doesNotMatch(source.replace(/\/\*[\s\S]*?\*\//g, ""), /\$\s*\d|\d+\s*(?:hours?|days?|guests?|seats?|rooms?|%)/);
});

test("/pricing is linked from the header, the footer and the Studio pages, and is in the sitemap and llms.txt", () => {
  assert.match(read("src/components/SiteNav.tsx"), /\{ href: "\/pricing", label: "Pricing" \},/);
  const layout = read("src/app/layout.tsx");
  assert.match(layout, /\{ label: "Pricing", href: "\/pricing" \},/);
  assert.match(layout, /pricing: "\/pricing"/);
  assert.equal((read("src/app/studio/page.tsx").match(/<Link href="\/pricing">Pricing<\/Link>/g) ?? []).length, 2);
  assert.match(read("src/app/studio/checkout/[tier]/page.tsx"), /<Link href="\/pricing">Pricing<\/Link>/);
  const statics = read("src/app/sitemaps/[chunk]/route.ts").match(/const statics = \[(.*)\];/)[1];
  assert.ok(statics.split(",").map((s) => s.trim()).includes('"/pricing"'));
  const llms = read("src/app/llms.txt/route.ts");
  assert.match(llms, /- \[Pricing\]\(https:\/\/p0dcasters\.com\/pricing\)/);
  assert.match(llms, /PLANS\[id\]\.price!\.month/);
});

test("the crawl gateway does not single /pricing out: a browser reads it like /about", async () => {
  // The same gate src/middleware.ts runs before every page.
  const { x402Proxy } = await import("@profullstack/x402-gateway/next");
  const { gateway } = await import("../src/lib/crawl-gateway.ts");
  const gate = x402Proxy(gateway);
  const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Safari/537.36";
  const ask = (path, headers) => gate(new Request(`https://p0dcasters.com${path}`, { headers: { "x-forwarded-for": "37.231.157.22", ...headers } }));
  for (const path of ["/pricing", "/about"]) {
    assert.equal((await ask(path, { "user-agent": chrome, "sec-fetch-mode": "navigate" })) ?? undefined, undefined, `${path} for a browser`);
    assert.equal((await ask(path, { "user-agent": "GPTBot/1.2" }))?.status, 402, `${path} for a training crawler`);
  }
});

test("the featured week is stated with its real price, limits and label", async () => {
  const { OFFER } = await import("../src/lib/conversions/offer.ts");
  assert.ok(text.includes(`$${OFFER.priceCents / 100} once for ${OFFER.days} days`));
  assert.match(text, /marked &quot;Sponsored&quot;/);
  assert.match(text, /does not renew.*cannot promise/s);
  assert.ok(metadata.description.includes(`$${OFFER.priceCents / 100} for ${OFFER.days} days`));
  assert.equal(OFFER.priceCents, 1900);
});
