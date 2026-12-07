import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { run, credentialsPath } from '../public/cli/p0d.mjs';

function io(routes = {}) {
  const out = [];
  const err = [];
  const calls = [];
  return {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    env: {},
    readFile: async () => '',
    fetch: async (url, init) => {
      calls.push({ url, init });
      const r = routes[new URL(url).pathname];
      if (!r) return new Response('{"error":"not found"}', { status: 404 });
      return new Response(JSON.stringify(r), { status: 200 });
    },
    out_: out,
    err_: err,
    calls,
  };
}

test('credentials live under the config dir, never without a home', () => {
  assert.equal(credentialsPath({}), null);
  assert.equal(credentialsPath({ HOME: '/home/a' }), '/home/a/.config/p0d/credentials.json');
  assert.equal(credentialsPath({ HOME: '/home/a', XDG_CONFIG_HOME: '/x' }), '/x/p0d/credentials.json');
  assert.equal(credentialsPath({ P0D_CONFIG_DIR: '/c' }), '/c/credentials.json');
});

test('login: PKCE through the loopback, key saved 0600, used by studio, revoked by logout', async () => {
  const cfg = mkdtempSync(`${process.env.STUDIO_TEST_DIR || tmpdir()}/p0d-cfg-`);
  try {
    let opened;
    const o = io({
      '/api/v1/cli/token': { access_token: 'test-fixture-key', token_type: 'Bearer' },
      '/api/v1/studio/me': { user: { email: 'host@example.com' }, plan: { id: 'solo', name: 'Solo' }, usage: { minutesLeft: 5 } },
      '/api/v1/studio/connections': {
        connections: [
          { provider: 'nixamp', connected: true, account: 'djhost', connectUrl: 'https://p0dcasters.com/studio/connect/nixamp' },
          { provider: 'pairux', connected: false, account: null, connectUrl: 'https://p0dcasters.com/studio/connect/pairux' },
        ],
      },
      '/api/v1/studio/sessions/s_1/publish': { ok: true, server: 'Home', published: [{ track: 't1', filename: 'Show_host_audio.webm' }] },
      '/api/v1/studio/keys': { ok: true },
    });
    o.env = { P0D_CONFIG_DIR: cfg };
    o.openUrl = async (u) => {
      opened = u;
    };
    o.loopback = async (begin) => {
      await begin('http://127.0.0.1:41234/callback');
      return new URLSearchParams({ code: 'the-code', state: new URL(opened).searchParams.get('state') });
    };
    assert.equal(await run(['login'], o), 0);
    const auth = new URL(opened);
    assert.equal(auth.pathname, '/cli/authorize');
    assert.equal(auth.searchParams.get('redirect_uri'), 'http://127.0.0.1:41234/callback');
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    const sent = JSON.parse(o.calls.find((c) => c.url.endsWith('/api/v1/cli/token')).init.body);
    assert.equal(sent.code, 'the-code');
    assert.equal(sent.redirect_uri, 'http://127.0.0.1:41234/callback');
    assert.equal(createHash('sha256').update(sent.code_verifier).digest('base64url'), auth.searchParams.get('code_challenge'));
    assert.match(o.out_.at(-1), /signed in as host@example\.com · Studio Solo/);
    const file = `${cfg}/credentials.json`;
    assert.equal(JSON.parse(readFileSync(file, 'utf8'))['https://p0dcasters.com'].key, 'test-fixture-key');
    assert.equal(statSync(file).mode & 0o777, 0o600);

    assert.equal(await run(['studio', 'connections'], o), 0);
    assert.equal(o.calls.at(-1).init.headers.authorization, 'Bearer test-fixture-key');
    assert.match(o.out_.at(-2), /nixamp  linked as djhost/);
    assert.match(o.out_.at(-1), /pairux  not linked — p0d studio connect pairux/);

    assert.equal(await run(['studio', 'connect', 'nixamp'], o), 0);
    assert.match(o.out_.at(-1), /already linked as djhost/);

    assert.equal(await run(['studio', 'publish', 's_1', '--server', 's9'], o), 0);
    assert.deepEqual(JSON.parse(o.calls.at(-1).init.body), { to: 'nixamp', server: 's9' });
    assert.match(o.out_.at(-1), /playing on Home  Show_host_audio\.webm/);

    assert.equal(await run(['logout'], o), 0);
    const del = o.calls.at(-1);
    assert.equal(del.init.method, 'DELETE');
    assert.deepEqual(JSON.parse(del.init.body), { id: createHash('sha256').update('test-fixture-key').digest('hex').slice(0, 12) });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test('login --paste uses oob and the pasted code', async () => {
  const cfg = mkdtempSync(`${process.env.STUDIO_TEST_DIR || tmpdir()}/p0d-cfg-`);
  try {
    const o = io({ '/api/v1/cli/token': { access_token: 'p0ds_p' }, '/api/v1/studio/me': {} });
    o.env = { P0D_CONFIG_DIR: cfg };
    o.prompt = async () => 'pasted';
    assert.equal(await run(['login', '--paste'], o), 0);
    assert.match(o.out_[0], /redirect_uri=oob/);
    assert.deepEqual(
      (({ code, redirect_uri }) => ({ code, redirect_uri }))(JSON.parse(o.calls[0].init.body)),
      { code: 'pasted', redirect_uri: 'oob' },
    );
  } finally {
    rmSync(cfg, { recursive: true, force: true });
  }
});

test('login refuses a callback for a different state; connect waits for the link to land', async () => {
  const o = io();
  o.env = { P0D_CONFIG_DIR: '/nonexistent-p0d-test' };
  o.openUrl = async () => {};
  o.loopback = async (begin) => {
    await begin('http://127.0.0.1:1/callback');
    return new URLSearchParams({ code: 'x', state: 'forged' });
  };
  assert.equal(await run(['login'], o), 1);
  assert.match(o.err_.join('\n'), /different sign-in/);

  let polls = 0;
  const c = io();
  c.env = { P0D_STUDIO_KEY: 'p0ds_k' };
  c.openUrl = async () => {};
  c.sleep = async () => {};
  c.fetch = async () => {
    polls += 1;
    const connected = polls > 2;
    return new Response(
      JSON.stringify({ connections: [{ provider: 'pairux', connected, account: connected ? 'me' : null, connectUrl: 'https://p0dcasters.com/studio/connect/pairux' }] }),
      { status: 200 },
    );
  };
  assert.equal(await run(['studio', 'connect', 'pairux'], c), 0);
  assert.match(c.out_.at(-1), /linked pairux as me/);
});
