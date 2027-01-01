import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

let session = { signedIn: false, known: false };
mock.module("@/components/Session", () => ({ useSession: () => session }));
const { default: Ad } = await import("../src/components/Ad.tsx");
const html = (next) => {
  session = next;
  return renderToStaticMarkup(createElement(Ad, { format: "text_link" }));
};

test("the cached page carries no slot id, so ad.js fills nothing before the plan is known", () => {
  const out = html({ signedIn: false, known: false });
  assert.match(out, /data-cp-ad/);
  assert.doesNotMatch(out, /data-slot/);
});

test("a visitor and a free account get the ad", () => {
  assert.match(html({ signedIn: false, known: true }), /data-slot="/);
  assert.match(html({ signedIn: true, known: true, adFree: false }), /data-slot="/);
});

test("a paid Studio plan gets none", () => {
  assert.equal(html({ signedIn: true, known: true, adFree: true }), "");
});
