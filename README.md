# p0dcasters

Every podcast with a feed — on any host.

The live part of the [Podcast Index](https://podcastindex.org) (about 9% of its 4.7M
feeds) plus the big network libraries that publish RSS: shows on their own domain, shows
on Anchor, Buzzsprout, Libsyn and every other host, and TWiT, NPR, BBC, CBC, ABC
Australia, PRX, Relay FM and the other networks. Hundreds of thousands of shows.

## Inclusion rules

Any host qualifies. A feed is listed when it:

- returned HTTP 200 on the last fetch and published within 90 days;
- has 3+ episodes plus a title, description and artwork;
- is not a bulk-dump content farm (10+ episodes/day averaged over its lifetime).

Near-identical copies of one feed on the same host are collapsed.

## Platforms, networks, self-hosted

- A domain carrying 25+ live feeds is a **hosting platform** (`platform_hosts`, measured
  at every rebuild). It is a label on the show ("Hosted on Buzzsprout"), not a filter.
  Until 2026-10 it was the filter: the directory listed only the shows below that line.
- Those shows, on their creator's own domain, are still listed together at `/self-hosted`.
- `/networks` groups the broadcasters and podcast networks whose whole library is RSS,
  each at `/networks/<slug>`.

## Why popularity ranking is not used

93% of live feeds sit on a domain in the global top million, because they are on the same
twenty platforms. Domain popularity measures the platform, never the show, and would bury
every show on its own small domain. Shows are ordered by catalogue depth and longevity,
weighted by recency.

## Stack

Next.js (App Router) on Node, Postgres through
[`@profullstack/libsql-pg`](https://github.com/profullstack/libsql-pg), which keeps the
`@libsql/client` surface the queries were written against. The schema is
`db/schema.pg.sql`. Search is a weighted tsvector expression index (`p0d_search_vector`);
raw input is tokenised before it reaches `to_tsquery`, which treats punctuation as query
syntax and would otherwise 500.

## Listening

Every show page carries its full episode list, read live from the publisher's own feed
and cached for half an hour — nothing about episodes is stored here. Playing one hands it
to a player that lives in the root layout and keeps running while you move around the
site, which is why **every internal link is a `next/link`**: a plain `<a href>` reloads
the document and takes the audio with it.

About 8% of the directory still serves its mp3s over plain `http`, which a browser on an
`https` page refuses to play and no CSP can permit. Those go through `/api/audio`, which
streams them over TLS with `Range` passed through in both directions. The URL is
HMAC-signed with `AUTH_SECRET` so the route cannot be used as an open proxy.

A publisher's feed is the slowest thing on a show page, so the episode list is wrapped in
`<Suspense>` and streams in behind the rest of the page: first byte stays ~100ms whether
the feed answers in 200ms or nine seconds.

## Accounts

Emailed magic link plus passkeys, the house pattern — there is no password. Opening the
link *is* the registration, so an unknown address makes the account; `/signup` and
`/login` are the same component with different wording. The endpoint answers "if that
address can receive mail, a link is on its way" whether or not the address is known,
whether it was rate limited, and even when Resend is down, so it cannot be used to
enumerate who has an account.

Signed-in state is fetched from `/api/me` in the browser rather than read from cookies in
the root layout. A single `cookies()` call there would opt every show page out of
static rendering.

Every table is created by `db/schema.pg.sql` (idempotent; `psql "$DATABASE_URL" -f
db/schema.pg.sql`). The account tables live in the same Postgres database as
`podcasts` but the directory rebuild never touches them, and
`follows` keys shows by **slug** — the reload reassigns `podcasts.id`, so a numeric key
would silently repoint everyone's follows at other shows.

### Environment

| Variable | Needed for |
| --- | --- |
| `DATABASE_URL` | the database, `postgres://...`; the app refuses to start on anything else (schema: `db/schema.pg.sql`) |
| `AUTH_SECRET` | session and audio-proxy signing. **Required in production** |
| `RESEND_API_KEY` | sending the magic link. Without it, outside production, the link is printed to the console instead |
| `SUBMIT_FORWARD_TO` | where `/api/submit` also sends a listed feed. Defaults to `https://rssamplifier.com` in production; set it empty to stop forwarding |
| `ADMIN_EMAILS` | comma-separated addresses that may review submissions at `/admin/submissions` and get an email per submission. Defaults to the operator's address in `src/lib/review.ts` |
| `CRAWLER_TOKENS` | comma-separated `name:token` pairs for our own crawlers. A `POST /api/submit` with header `x-crawler-token: <token>` is recorded as `submitted_by = crawler:<name>`, skips the hourly per-address limit, and a feed that passes the rules is listed at once (no review queue, no admin email). Everything else still waits for review |
| `COINPAY_X402_KEY`, `CRAWL_PAY_TO` | selling crawl access to AI training crawlers (see below). Until both are set, training crawlers get `402` with an empty offer: nothing is sold, nothing is given away |

## Show claims and the featured placement

`/podcast/<slug>/claim` is where a show's owner proves it is theirs and then looks after
it. The code is `src/lib/conversions/`.

- **Proof.** A signed-in person gets a code, shown once, stored as a hash, good for 24
  hours and one use. They publish `profullstack-claim=<code>` in the feed (the channel or
  the newest episode), on the show's own site (`/.well-known/profullstack-claim.txt`, or a
  `<meta name="profullstack-claim">` in the home page's head) or as a DNS TXT record. An
  email address in the feed is not proof here. A domain many shows share (Anchor,
  Buzzsprout, Libsyn, `platform_hosts`, ...) never counts; the feed does.
- **Owner.** Kept on `podcast_profiles`, the OpenProfile claim's own row, so a show has one
  owner. Good proof from a second person opens a dispute at `/admin/claims` and changes
  nothing until staff decide. A changed feed address or site domain needs proving again.
- **Corrections.** Description, author, subject and language, written to the `podcasts` row
  and put back after every directory reload from `listing_edits`.
- **Featured for 7 days.** Two slots a day in the sponsored row on `/podcasts`, booked in
  `placement_days` before checkout (`primary key (day, slot)`), settled only by the CoinPay
  webhook into `studio_payments`. What cannot be delivered is tried for a day, then listed
  at `/admin/claims` as a refund due. Staff send the money back in CoinPay and record it there.
- **Reports to CrawlProof** wait in `conversion_outbox` and are sent by the sweep.

| Variable | Needed for |
| --- | --- |
| `PLACEMENT_SALES` | `on` sells the placement. Anything else, or unset: not on sale |
| `CONVERSIONS_MERCHANT_SECRET` | signing order events to CrawlProof. Unset: nothing is sent |
| `CONVERSIONS_BASE_URL` | where they go. Defaults to `https://crawlproof.com` |

The sweep in `src/instrumentation.ts` runs every five minutes, and `STUDIO_SWEEP=0` turns
it off; a placement cannot start or end without it. The tables are additive, and the way
back is `db/rollback/conversions.down.sql`.

## Studio (browser podcast recorder)

`/studio` is a paid recorder in the style of a remote recording studio, with no AI in
the chain. A signed-in account makes a **room** and gets one permanent link,
`/studio/r/<slug>`. Guests open it, type a name and join (no account). The call is a
WebRTC mesh (up to six people) whose signalling rides a one-second poll; STUN plus our
TURN relay (`STUDIO_TURN_URLS`, `STUDIO_TURN_USERNAME`, `STUDIO_TURN_CREDENTIAL`).

The recording is **not** the call. When the host presses Record, every browser runs a
`MediaRecorder` on its own microphone (and camera, for video sessions), cuts it into
5-second parts and uploads each part as it is made, retrying until it lands
(`PUT /api/v1/studio/tracks/<id>/parts/<n>`). Stop flushes the last part, the browser
calls `complete`, and the server concatenates the parts into one file per participant.
A tab that dies mid-session loses at most one part; the sweep assembles whatever
arrived after three minutes. When every track is in, the owner (and the room's editor
addresses) get an email with signed links, and a Studio room's webhook gets a Standard
Webhooks signed CloudEvent `studio.session.ready`.

- **Plans, limits and prices** live in one file: `src/lib/studio/plans.ts`.
- **Payment** is CoinPay only: `/studio/checkout/<solo|studio>` (`@profullstack/checkout`),
  webhook `/api/webhooks/coinpay` verified with `COINPAY_WEBHOOK_SECRET`, plan granted
  for the term into `studio_plans`. Nothing renews.
- **Storage**: Cloudflare R2 (private, presigned downloads) when `R2_ACCOUNT_ID`,
  `R2_BUCKET`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` are set; otherwise the
  `STUDIO_STORAGE_DIR` volume (default `/data/studio`), capped at `STUDIO_DISK_CAP_GB`
  (10) in total and refusing parts (507) when free space drops under
  `STUDIO_DISK_FLOOR_GB` (40). Retention per plan is enforced by the sweep in
  `src/instrumentation.ts`.
- **API** `/api/v1/studio/*`, **MCP** `studio_list_rooms`, `studio_list_sessions`,
  `studio_get_track_links`, **CLI** `p0d studio rooms|sessions|tracks`, all with a
  personal `p0ds_` key made on `/studio`.
- Transcripts are "coming soon" on paid plans. Tracks are delivered as the browser
  recorded them (WebM/Opus, VP9 for video; MP4 on Safari).

## Rebuilding the data

```sh
python3 ../p0dcasters-data/export_indie.py    # writes p0dcasters.db (the whole live catalogue, every host; the name is historical)
DATABASE_URL=postgres://... node scripts/load_directory.mjs
```

## Data-quality fixes applied

- **Duplicate listings.** Collapsed entries sharing domain + title + episode count +
  latest episode — sites that publish per-category feeds emit a dozen with identical
  metadata. Deliberately *not* keyed on (host, title) alone: some stations run many
  distinct programmes under one generic title.
- **Bare public-suffix hosts.** The Podcast Index `host` column sometimes holds `co.nz` or
  `com.br` rather than the registrable domain, which both mis-attributes the show and
  duplicates it under a second "host". Re-derived from the feed URL.

## Crawl status

`/crawlstats` is the status board for the pipeline above, with `/api/crawlstats` as the
same figures in JSON. It exists because that pipeline can die without anything looking
wrong: the site keeps serving, the shows are all still there, and they quietly describe a
directory that stopped being true weeks ago. Nothing about that is visible from outside.

The page answers four questions — is the cron check still running, when did a rebuild last
land, what did it change, and how much of the directory is drifting towards the 90-day
cutoff — plus a freshness histogram, per-category sizes with a sparkline per row, the most
recently published shows, and the ones closest to being dropped.

Two things shape how it is built:

- **The health badge reads the check, not the rebuild.** A fortnight without a rebuild is
  normal, because Podcast Index had not republished. A day without a *check* is not, and
  it is the only outage this page can detect on its own.
- **It is uncached, and every relative figure is derived at render.** Caching an object
  holding "last checked 20 minutes ago" freezes that sentence, and a page that reports a
  dead pipeline as cheerfully current is worse than no page. The reads are one batch
  each, so the cost is a round trip per batch. (It was written for a 21k-row directory;
  re-check the render time now that the directory holds every host.)

Its history comes from `refresh_runs`, written by the pipeline itself — see
`scripts/README.md`. The table is part of `db/schema.pg.sql`, and do **not**
add it to the rebuild's drop list: like the account tables it has to survive a reload,
because it is the only record of anything that happened before the current directory
existed.

## AI crawlers

Two kinds of AI crawler visit and only one sends a listener back. Retrieval crawlers
(OAI-SearchBot, Claude-SearchBot, PerplexityBot, Applebot, Amazonbot, DuckAssistBot, ...)
feed the live index that AI answers cite from, and a citation is a link to a show page:
they read free, like people and Googlebot. Training crawlers (GPTBot, ClaudeBot, CCBot,
meta-externalagent, Bytespider, Applebot-Extended, ...) copy pages into a corpus and cite
nothing back; Meta's alone was a third of one week's hits. Those pay.

`src/middleware.ts` runs [`@profullstack/x402-gateway`](https://github.com/profullstack/x402-gateway):
a training crawler gets `402 Payment Required` with an x402 offer ($1 buys a day, USDC,
settled by CoinPay) or the sales page at `/crawl` if it asked for HTML; a paid pass in the
`x-crawl-pass` header lets it through. `robots.txt` is generated from the same lists in
`src/lib/crawl-gateway.ts`, so the two cannot disagree: training crawlers get
`Disallow: /` plus `Allow: /crawl`, retrieval crawlers are named and allowed. `/llms.txt`
and `/skill.md` stay readable to a refused crawler so the refusal is legible.

The lists catch crawlers that say who they are. Two controls in `src/lib/crawl-gateway.ts`
cover the ones that do not: OVH's VPS ranges (a fleet seen wearing "Chrome/148" on
rssamplifier, 2026-08-28) get a tiny `403` before anything else runs, and a request that
claims `Chrome/…` but sends no `Sec-Fetch-Mode` (a header every Chromium sends and nothing
can strip) is charged like GPTBot. A crawler that declares itself, Googlebot's evergreen
string included, is judged by the lists alone. A request carrying the `p0d_session` cookie
is never charged.
