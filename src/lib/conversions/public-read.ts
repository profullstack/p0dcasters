import http from "node:http";
import https from "node:https";
import { lookup as dnsLookup } from "node:dns";
import { resolveTxt } from "node:dns/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { Readable } from "node:stream";
import { checkUrl, isPrivateAddress } from "@profullstack/webhooks";

/**
 * Reading an address somebody else chose. The guard is the one the Studio
 * webhooks already use (@profullstack/webhooks: no credentials, no internal
 * host names, every resolved address public), checked again on each redirect,
 * and again at connect time on the address actually dialled, so a name that
 * answers differently the second time gains nothing.
 */
const UA = "p0dcasters/1.0 (+https://p0dcasters.com; claim check)";
const MAX_HOPS = 4;

/** IPv6 forms that carry an IPv4 destination inside them are refused as well. */
export function isPublicAddress(ip: string): boolean {
  if (isPrivateAddress(ip)) return false;
  if (!ip.includes(":")) return true;
  const [a, b] = ip.toLowerCase().split(":");
  const first = parseInt(a || "0", 16);
  return first >= 0x2000 && first <= 0x3fff && first !== 0x2002 && !(first === 0x2001 && parseInt(b || "0", 16) === 0);
}

type LookupCb = (err: Error | null, address?: unknown, family?: number) => void;
function publicLookup(host: string, options: { all?: boolean }, cb: LookupCb) {
  dnsLookup(host, { all: true, verbatim: true }, (err, found) => {
    if (err) return cb(err);
    if (!found.length || found.some((a) => !isPublicAddress(a.address))) return cb(new Error("address is not public"));
    if (options?.all) cb(null, found);
    else cb(null, found[0].address, found[0].family);
  });
}

export type ReadOptions = {
  maxBytes: number;
  /** Whole read, redirects included. */
  timeoutMs?: number;
  allowHttp?: boolean;
  /** Asked about every URL before it is fetched, redirects included. */
  allow?: (url: URL) => boolean;
};
export type ReadResult = { ok: true; text: string; truncated: boolean } | { ok: false; reason: string };

function once(url: URL, o: ReadOptions, signal: AbortSignal): Promise<ReadResult | { redirect: string }> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "http:" ? http : https;
    const req = mod.request(
      url,
      {
        method: "GET",
        headers: { "user-agent": UA, accept: "*/*", "accept-encoding": "identity" },
        lookup: publicLookup as never,
        signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.destroy();
          return resolve({ redirect: res.headers.location });
        }
        if (status !== 200) {
          res.destroy();
          return resolve({ ok: false, reason: `it answered HTTP ${status}` });
        }
        const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
        const z = enc === "gzip" ? createGunzip() : enc === "br" ? createBrotliDecompress() : enc === "deflate" ? createInflate() : null;
        const body: Readable = z ? res.pipe(z) : res;
        const chunks: Buffer[] = [];
        let size = 0;
        const done = (truncated: boolean) => resolve({ ok: true, text: Buffer.concat(chunks).toString("utf8"), truncated });
        body.on("data", (c: Buffer) => {
          const room = o.maxBytes - size;
          if (room <= 0) return;
          chunks.push(c.length > room ? c.subarray(0, room) : c);
          size += Math.min(c.length, room);
          if (c.length > room) {
            done(true);
            res.destroy();
          }
        });
        body.on("end", () => done(false));
        body.on("error", reject);
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export async function readPublic(raw: string, o: ReadOptions): Promise<ReadResult> {
  const signal = AbortSignal.timeout(o.timeoutMs ?? 12_000);
  let current = raw;
  try {
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const safe = await checkUrl(current, { allowHttp: o.allowHttp ?? false });
      if (!safe.ok) return { ok: false, reason: safe.reason ?? "that address is not allowed" };
      const url = new URL(safe.url!);
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (host.includes(":") && !isPublicAddress(host)) return { ok: false, reason: "that host is not on the public internet" };
      if (o.allow && !o.allow(url)) return { ok: false, reason: `it redirects to another site (${url.hostname})` };
      const r = await once(url, o, signal);
      if (!("redirect" in r)) return r;
      current = new URL(r.redirect, url).toString();
    }
    return { ok: false, reason: "too many redirects" };
  } catch {
    // Never the raw error: it can name an internal address.
    return { ok: false, reason: signal.aborted ? "it took too long to answer" : "it could not be reached" };
  }
}

/** TXT records as strings. No record and no such name are the same answer: none. */
export async function readTxt(name: string): Promise<string[]> {
  try {
    return (await resolveTxt(name)).map((parts) => parts.join(""));
  } catch {
    return [];
  }
}
