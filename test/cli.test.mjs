import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { run, parseArgs, apiBase, COMMANDS, VERSION } from '../public/cli/p0d.mjs';

function io(routes = {}) {
  const out = [];
  const err = [];
  const calls = [];
  return {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {},
    readFile: async () => '<opml version="2.0"><body><outline xmlUrl="https://x.org/feed"/></body></opml>',
    fetch: async (url, init) => {
      calls.push({ url, init });
      const path = new URL(url).pathname + new URL(url).search;
      const r = routes[path] ?? routes[new URL(url).pathname];
      if (!r) return new Response('{"error":"not found"}', { status: 404, headers: { 'content-type': 'application/json' } });
      return new Response(typeof r === 'string' ? r : JSON.stringify(r), { status: 200 });
    },
    out_: out,
    err_: err,
    calls,
  };
}

test('VERSION matches the one the installer would report', () => {
  const src = readFileSync(new URL('../public/cli/p0d.mjs', import.meta.url), 'utf8');
  assert.equal(/VERSION = '([^']+)'/.exec(src)[1], VERSION);
  assert.ok(src.startsWith('#!/usr/bin/env node'));
});

test('parseArgs and apiBase', () => {
  assert.deepEqual(parseArgs(['search', 'a', 'b', '--limit', '5', '--json', '--x=y']), {
    args: ['search', 'a', 'b'],
    flags: { limit: '5', json: true, x: 'y' },
  });
  assert.equal(apiBase({}, {}), 'https://p0dcasters.com');
  assert.equal(apiBase({ api: 'http://localhost:3000/' }, {}), 'http://localhost:3000');
  assert.equal(apiBase({}, { P0D_API: 'https://x.org' }), 'https://x.org');
});

test('every documented command is dispatched', async () => {
  for (const c of COMMANDS) {
    const o = io();
    const code = await run([c.name], { ...o, argv1: '/nowhere/p0d' });
    assert.ok(!o.err_.some((l) => l.includes('unknown command')), c.name);
    assert.ok([0, 1].includes(code), c.name);
  }
  const o = io();
  assert.equal(await run(['bogus'], o), 1);
  assert.match(o.err_[0], /unknown command/);
});

test('help lists every command and version prints it', async () => {
  const o = io();
  assert.equal(await run([], o), 0);
  for (const c of COMMANDS) assert.ok(o.out_.join('\n').includes(c.usage), c.usage);
  const v = io();
  await run(['version'], v);
  assert.deepEqual(v.out_, [VERSION]);
});

test('search prints slugs and --json prints the body', async () => {
  const body = { query: 'x', shows: [{ slug: 'a-show', title: 'A Show', host: 'a.org', author: null, episodes: 3, cadence: 'weekly', page: 'https://p0dcasters.com/podcast/a-show' }] };
  const o = io({ '/api/search?q=x&limit=20': body });
  assert.equal(await run(['search', 'x'], o), 0);
  assert.match(o.out_[0], /^a-show\n/);
  const j = io({ '/api/search?q=x&limit=20': body });
  await run(['search', 'x', '--json'], j);
  assert.deepEqual(JSON.parse(j.out_[0]), body);
});

test('submit posts urls, or an OPML file, and exits 1 when nothing was added', async () => {
  const o = io({ '/api/submit': { ok: true, accepted: [{ page: 'https://p0dcasters.com/podcast/x', existing: false }], rejected: [], queued: 0, total: 1 } });
  assert.equal(await run(['submit', 'example.org', '--email', 'me@example.org'], o), 0);
  assert.deepEqual(JSON.parse(o.calls[0].init.body), { urls: ['example.org'], email: 'me@example.org' });
  assert.match(o.out_[0], /^added/);

  const f = io({ '/api/submit': { ok: true, accepted: [], rejected: [], queued: 1, total: 1, statusUrl: 'https://p0dcasters.com/submissions/abc' } });
  f.env.P0D_EMAIL = 'env@example.org';
  assert.equal(await run(['submit', 'subs.opml'], f), 0);
  assert.equal(JSON.parse(f.calls[0].init.body).email, 'env@example.org');
  assert.ok(JSON.parse(f.calls[0].init.body).opml.includes('<opml'));
  assert.match(f.out_[0], /queued/);

  const r = io({ '/api/submit': { ok: false, accepted: [], rejected: [{ url: 'x', error: 'no-feed-found', message: 'No feed.' }], queued: 0, total: 1 } });
  assert.equal(await run(['submit', 'x', '--email=me@example.org'], r), 1);
  assert.match(r.out_[0], /not listed/);
  assert.equal(await run(['submit'], io()), 1);
  const n = io();
  assert.equal(await run(['submit', 'example.org'], n), 1);
  assert.equal(n.calls.length, 0);
});

test('update and remove refuse outside an installed copy', async () => {
  const u = io();
  assert.equal(await run(['update'], { ...u, argv1: '/nowhere/p0d' }), 1);
  assert.match(u.err_[0], /not an installed copy/);
  const r = io();
  assert.equal(await run(['remove', '--yes'], { ...r, argv1: '/nowhere/p0d' }), 1);
});

test('review accept-all lists every waiting submission, only with --yes', async () => {
  const o = io();
  o.env.P0D_TOKEN = 'tok';
  o.fetch = async (url, init = {}) => {
    o.calls.push({ url, init });
    if ((init.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ ok: true, submissions: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, listed: 1, existing: 1, failed: 0, results: [] }), { status: 200 });
  };
  assert.equal(await run(['review', 'accept-all'], o), 1);
  assert.equal(o.calls.length, 1);
  assert.equal(await run(['review', 'accept-all', '--yes'], o), 0);
  const post = o.calls.at(-1);
  assert.equal(post.init.method, 'POST');
  assert.equal(post.init.headers.authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(post.init.body), { decision: 'approve', ids: ['a', 'b'] });
  assert.match(o.out_.at(-1), /listed 1, already listed 1/);
});

test('review needs a token', async () => {
  const o = io();
  assert.equal(await run(['review'], o), 1);
});

test('studio: needs a key, then lists rooms, sessions and track links', async () => {
  const none = io();
  assert.equal(await run(['studio', 'rooms'], none), 1);
  assert.match(none.err_.join('\n'), /P0D_STUDIO_KEY/);

  const t = io({
    '/api/v1/studio/me': { plan: { id: 'solo', name: 'Solo' }, expiresAt: null, usage: { minutesLeft: 590 } },
    '/api/v1/studio/rooms': { rooms: [{ slug: 'show-ab12', name: 'Show', url: 'https://p0dcasters.com/studio/r/show-ab12' }] },
    '/api/v1/studio/rooms/show-ab12/sessions': {
      room: 'show-ab12',
      sessions: [{ id: 's_1', startedAt: 1700000000, durationSeconds: 600, status: 'ready', tracks: [{ participant: 'Ann', kind: 'audio', status: 'ready', bytes: 2048 }] }],
    },
    '/api/v1/studio/sessions/s_1': {
      session: { id: 's_1', status: 'ready', tracks: [{ status: 'ready', url: 'https://p0dcasters.com/api/v1/studio/tracks/t_1/download?exp=1&sig=x' }, { status: 'failed' }] },
    },
  });
  t.env.P0D_STUDIO_KEY = 'p0ds_test';
  assert.equal(await run(['studio', 'rooms'], t), 0);
  assert.match(t.out_.join('\n'), /plan Solo · 590 min left/);
  assert.match(t.out_.join('\n'), /show-ab12  Show  https:\/\/p0dcasters\.com\/studio\/r\/show-ab12/);
  assert.equal(t.calls[0].init.headers.authorization, 'Bearer p0ds_test');
  assert.equal(await run(['studio', 'sessions', 'show-ab12'], t), 0);
  assert.match(t.out_.join('\n'), /s_1 .* 10 min  ready/);
  assert.match(t.out_.join('\n'), /Ann audio  ready  2 KB/);
  t.out_.length = 0;
  assert.equal(await run(['studio', 'tracks', 's_1'], t), 0);
  assert.deepEqual(t.out_, ['https://p0dcasters.com/api/v1/studio/tracks/t_1/download?exp=1&sig=x']);
});
