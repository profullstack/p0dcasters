import { createHash, randomBytes } from "node:crypto";
import { env, now } from "@/lib/auth/crypto";
import { safeNext } from "@/lib/auth/next";
import { exec, n, nOrNull, q, q1 } from "./db";
import { StudioError, siteBase } from "./core";
import { decrypt, encrypt } from "./vault";
import pkg from "../../../package.json";

/**
 * Connected accounts for Studio: nixamp and PairUX, over OAuth 2.1.
 *
 * p0dcasters is a public client at each provider: authorization code + PKCE
 * S256 + single-use state, no client secret. The client is registered once by
 * Dynamic Client Registration (RFC 7591) and the id is kept in
 * studio_oauth_clients; NIXAMP_OAUTH_CLIENT_ID / PAIRUX_OAUTH_CLIENT_ID pin a
 * pre-registered id instead. Endpoints come from each provider's
 * /.well-known/oauth-authorization-server, so nothing here hard-codes a path
 * the provider can move.
 *
 * Linking is always done by a signed-in browser: the state row is bound to the
 * user who started it and the callback refuses a different (or no) session,
 * so a link mailed to someone cannot attach their nixamp account to another
 * p0dcasters account. The CLI opens /studio/connect/<provider> in the browser
 * and then polls /api/v1/studio/connections.
 *
 * Tokens are encrypted at rest (vault.ts) and refreshed here when they are
 * within a minute of expiring; refresh tokens rotate, so the new one is saved
 * on every refresh.
 *
 * CoinPay is the identity, not a third connection: "Sign in with CoinPay" on
 * /login already makes or opens the p0dcasters account (bound by CoinPay sub),
 * and nixamp and PairUX both sign people in with CoinPay too, so one CoinPay
 * account carries through all three consent screens.
 */

export type ProviderId = "nixamp" | "pairux";

export type Provider = {
  id: ProviderId;
  name: string;
  issuer: string;
  scopes: string;
  /** What the connection lets Studio do, for the /studio card. */
  blurb: string;
  home: string;
};

export const PROVIDERS: Record<ProviderId, Provider> = {
  nixamp: {
    id: "nixamp",
    name: "nixamp",
    issuer: "https://nixamp.com",
    scopes: "profile streams stations offline_access",
    blurb: "Go live on your nixamp station while you record, and publish finished tracks to it.",
    home: "https://nixamp.com",
  },
  pairux: {
    id: "pairux",
    name: "PairUX",
    issuer: "https://pairux.com",
    scopes: "mcp",
    blurb: "Go live as a PairUX broadcast and pull your PairUX recordings into Studio.",
    home: "https://pairux.com",
  },
};

export function isProvider(v: unknown): v is ProviderId {
  return v === "nixamp" || v === "pairux";
}

export function providerOr404(v: unknown): Provider {
  if (!isProvider(v)) throw new StudioError(404, "not_found", "Unknown provider: use nixamp or pairux.");
  return providerWithEnv(PROVIDERS[v]);
}

function providerWithEnv(p: Provider): Provider {
  const issuer = (env(`${p.id.toUpperCase()}_OAUTH_ISSUER`) || p.issuer).trim().replace(/\/+$/, "");
  return { ...p, issuer };
}

export const UA = `p0dcasters.com/${pkg.version} (+https://p0dcasters.com/studio)`;

/** fetch with our UA and a timeout; providers are other people's servers. */
export async function pfetch(url: string, init: RequestInit = {}, timeoutMs = 15_000): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("user-agent", UA);
  if (!headers.has("accept")) headers.set("accept", "application/json");
  return fetch(url, { ...init, headers, signal: AbortSignal.timeout(timeoutMs), cache: "no-store" });
}

export const callbackPath = (p: ProviderId) => `/api/v1/studio/connect/${p}/callback`;
export const redirectUri = (p: ProviderId) => siteBase() + callbackPath(p);

// ---- discovery + registration -----------------------------------------------

export type Metadata = {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
  userinfo_endpoint?: string;
};

const metaCache = new Map<string, { at: number; meta: Metadata }>();

export async function metadata(p: Provider): Promise<Metadata> {
  const hit = metaCache.get(p.issuer);
  if (hit && now() - hit.at < 3600) return hit.meta;
  const res = await pfetch(`${p.issuer}/.well-known/oauth-authorization-server`).catch(() => null);
  if (!res?.ok) throw new StudioError(502, "provider_unavailable", `${p.name} did not answer its OAuth discovery document.`);
  const meta = (await res.json()) as Metadata;
  if (!meta.authorization_endpoint || !meta.token_endpoint) {
    throw new StudioError(502, "provider_unavailable", `${p.name}'s OAuth discovery document has no authorize or token endpoint.`);
  }
  // Every endpoint must live on the issuer's own origin: a tampered document
  // must not send our users' codes or tokens anywhere else.
  const origin = new URL(p.issuer).origin;
  for (const k of ["authorization_endpoint", "token_endpoint", "registration_endpoint", "revocation_endpoint", "userinfo_endpoint"] as const) {
    const v = meta[k];
    if (v && new URL(v).origin !== origin) throw new StudioError(502, "provider_unavailable", `${p.name}'s ${k} is off-origin.`);
  }
  metaCache.set(p.issuer, { at: now(), meta });
  return meta;
}

export async function clientId(p: Provider, meta: Metadata): Promise<string> {
  const pinned = env(`${p.id.toUpperCase()}_OAUTH_CLIENT_ID`)?.trim();
  if (pinned) return pinned;
  const redirect = redirectUri(p.id);
  const row = await q1<{ client_id: string }>(
    "SELECT client_id FROM studio_oauth_clients WHERE provider = ? AND issuer = ? AND redirect_uri = ?",
    [p.id, p.issuer, redirect],
  );
  if (row) return row.client_id;
  if (!meta.registration_endpoint) {
    throw new StudioError(503, "not_configured", `${p.name} has no open client registration; set ${p.id.toUpperCase()}_OAUTH_CLIENT_ID.`);
  }
  const res = await pfetch(meta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "p0dcasters Studio",
      client_uri: "https://p0dcasters.com/studio",
      logo_uri: "https://p0dcasters.com/logo.png",
      redirect_uris: [redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: p.scopes,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { client_id?: string; error_description?: string; error?: string };
  if (!res.ok || !body.client_id) {
    throw new StudioError(502, "registration_failed", `${p.name} refused our client registration: ${body.error_description || body.error || res.status}`);
  }
  await exec(
    "INSERT INTO studio_oauth_clients(provider, issuer, redirect_uri, client_id, created_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
    [p.id, p.issuer, redirect, body.client_id, now()],
  );
  return body.client_id;
}

// ---- PKCE -------------------------------------------------------------------

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export const PENDING_TTL = 600;

/** The authorize URL that starts a link for this signed-in user. */
export async function beginConnect(user: { id: number }, pid: ProviderId, next: string): Promise<string> {
  const p = providerOr404(pid);
  const meta = await metadata(p);
  const cid = await clientId(p, meta);
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(24).toString("base64url");
  await exec("DELETE FROM studio_oauth_pending WHERE expires_at < ?", [now()]);
  await exec("INSERT INTO studio_oauth_pending(state, user_id, provider, verifier, next, expires_at) VALUES(?,?,?,?,?,?)", [
    state,
    user.id,
    p.id,
    verifier,
    safeNext(next) || "/studio",
    now() + PENDING_TTL,
  ]);
  const u = new URL(meta.authorization_endpoint);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", cid);
  u.searchParams.set("redirect_uri", redirectUri(p.id));
  u.searchParams.set("scope", p.scopes);
  u.searchParams.set("state", state);
  u.searchParams.set("code_challenge", challenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

type TokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; error?: string; error_description?: string };

async function tokenRequest(p: Provider, params: Record<string, string>): Promise<TokenResponse> {
  const meta = await metadata(p);
  const res = await pfetch(meta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  const body = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || !body.access_token) {
    const err = new StudioError(res.status === 400 || res.status === 401 ? 401 : 502, "provider_token", `${p.name}: ${body.error_description || body.error || `token endpoint ${res.status}`}`);
    (err as StudioError & { oauthError?: string }).oauthError = body.error;
    throw err;
  }
  return body;
}

/**
 * Finish a link. Returns where to send the browser. The state is consumed
 * whatever happens, so a code can never be replayed against it.
 */
export async function finishConnect(
  sessionUser: { id: number } | null,
  pid: ProviderId,
  params: { state: string | null; code: string | null; error: string | null },
): Promise<string> {
  const p = providerOr404(pid);
  const pending = params.state
    ? await q1<{ user_id: number; provider: string; verifier: string; next: string; expires_at: number }>(
        "SELECT user_id, provider, verifier, next, expires_at FROM studio_oauth_pending WHERE state = ?",
        [params.state],
      )
    : null;
  if (params.state) await exec("DELETE FROM studio_oauth_pending WHERE state = ?", [params.state]);
  const back = (status: string) => {
    const next = pending?.next || "/studio";
    return `${next}${next.includes("?") ? "&" : "?"}connect=${p.id}:${status}`;
  };
  if (!pending || pending.provider !== p.id || n(pending.expires_at) < now()) return back("expired");
  if (!sessionUser || sessionUser.id !== n(pending.user_id)) return back("wrong_account");
  if (params.error || !params.code) return back(params.error === "access_denied" ? "denied" : "error");

  const meta = await metadata(p);
  const cid = await clientId(p, meta);
  const tok = await tokenRequest(p, {
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: redirectUri(p.id),
    client_id: cid,
    code_verifier: pending.verifier,
  }).catch(() => null);
  if (!tok?.access_token) return back("error");
  const account = await accountLabel(p, meta, tok.access_token);
  await saveTokens(sessionUser.id, p.id, tok, account);
  return back("ok");
}

async function accountLabel(p: Provider, meta: Metadata, access: string): Promise<string> {
  if (!meta.userinfo_endpoint) return "";
  const res = await pfetch(meta.userinfo_endpoint, { headers: { authorization: `Bearer ${access}` } }).catch(() => null);
  if (!res?.ok) return "";
  const u = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  const pick = [u.preferred_username, u.name, u.username, u.email, u.sub].find((x) => typeof x === "string" && x);
  return String(pick ?? "").slice(0, 120);
}

async function saveTokens(userId: number, pid: ProviderId, tok: TokenResponse, account?: string): Promise<void> {
  const t = now();
  const expires = tok.expires_in ? t + Math.max(60, Number(tok.expires_in)) : null;
  const access = encrypt(tok.access_token!, `access:${userId}:${pid}`);
  const refresh = tok.refresh_token ? encrypt(tok.refresh_token, `refresh:${userId}:${pid}`) : null;
  const existing = await q1<{ user_id: number }>("SELECT user_id FROM studio_connections WHERE user_id = ? AND provider = ?", [userId, pid]);
  if (existing) {
    await exec(
      `UPDATE studio_connections SET access_enc = ?, refresh_enc = COALESCE(?, refresh_enc), expires_at = ?, scope = COALESCE(?, scope),
         account = COALESCE(?, account), updated_at = ? WHERE user_id = ? AND provider = ?`,
      [access, refresh, expires, tok.scope ?? null, account || null, t, userId, pid],
    );
  } else {
    await exec(
      `INSERT INTO studio_connections(user_id, provider, account, scope, access_enc, refresh_enc, expires_at, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      [userId, pid, account ?? "", tok.scope ?? PROVIDERS[pid].scopes, access, refresh, expires, t, t],
    );
  }
}

// ---- use ----------------------------------------------------------------------

type Row = { provider: string; account: string; scope: string; access_enc: string; refresh_enc: string | null; expires_at: number | null; created_at: number; updated_at: number };

export async function connectionsOf(userId: number) {
  const rows = await q<Row>("SELECT * FROM studio_connections WHERE user_id = ?", [userId]);
  return (Object.keys(PROVIDERS) as ProviderId[]).map((id) => {
    const r = rows.find((x) => x.provider === id);
    const p = PROVIDERS[id];
    return {
      provider: id,
      name: p.name,
      blurb: p.blurb,
      connected: !!r,
      account: r?.account || null,
      scope: r?.scope || null,
      connectedAt: r ? n(r.created_at) : null,
      connectUrl: `${siteBase()}/studio/connect/${id}`,
    };
  });
}

/** A live access token for this user at this provider, refreshed if needed. */
export async function accessToken(userId: number, pid: ProviderId): Promise<string> {
  const p = providerOr404(pid);
  const r = await q1<Row>("SELECT * FROM studio_connections WHERE user_id = ? AND provider = ?", [userId, pid]);
  if (!r) throw new StudioError(409, "not_connected", `Connect ${p.name} first: ${siteBase()}/studio/connect/${pid}`);
  const exp = nOrNull(r.expires_at);
  const access = decrypt(r.access_enc, `access:${userId}:${pid}`);
  if (access && (exp === null || exp - now() > 60)) return access;
  const refresh = decrypt(r.refresh_enc, `refresh:${userId}:${pid}`);
  if (!refresh) throw new StudioError(409, "reconnect", `Your ${p.name} link expired; connect it again at ${siteBase()}/studio/connect/${pid}`);
  const meta = await metadata(p);
  const cid = await clientId(p, meta);
  try {
    const tok = await tokenRequest(p, { grant_type: "refresh_token", refresh_token: refresh, client_id: cid });
    await saveTokens(userId, pid, tok);
    return tok.access_token!;
  } catch (e) {
    if ((e as { oauthError?: string }).oauthError === "invalid_grant") {
      await exec("DELETE FROM studio_connections WHERE user_id = ? AND provider = ?", [userId, pid]);
      throw new StudioError(409, "reconnect", `${p.name} revoked the link; connect it again at ${siteBase()}/studio/connect/${pid}`);
    }
    throw e;
  }
}

/** Revoke at the provider (best effort) and forget the tokens. */
export async function disconnect(userId: number, pid: ProviderId): Promise<boolean> {
  const p = providerOr404(pid);
  const r = await q1<Row>("SELECT * FROM studio_connections WHERE user_id = ? AND provider = ?", [userId, pid]);
  if (!r) return false;
  const meta = await metadata(p).catch(() => null);
  if (meta?.revocation_endpoint) {
    const cid = await clientId(p, meta).catch(() => "");
    for (const [tok, hint] of [
      [decrypt(r.refresh_enc, `refresh:${userId}:${pid}`), "refresh_token"],
      [decrypt(r.access_enc, `access:${userId}:${pid}`), "access_token"],
    ] as const) {
      if (!tok) continue;
      await pfetch(meta.revocation_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tok, token_type_hint: hint, client_id: cid }).toString(),
      }).catch(() => null);
    }
  }
  await exec("DELETE FROM studio_connections WHERE user_id = ? AND provider = ?", [userId, pid]);
  return true;
}
