// Tests for the Cloudflare Pages Function that swaps Google OAuth codes for tokens
// (google-setup/token-proxy/google-token.js).
//
//   node tools/test-token-proxy.js
//
// The function is an ES module meant for Cloudflare's runtime; here it is loaded
// from a temporary .mjs copy and run against a fake `fetch`, so no network and no
// Google are involved.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');

const SRC = path.join(__dirname, '..', 'google-setup', 'token-proxy', 'google-token.js');

let passed = 0;
let failed = 0;
const pending = [];
const test = (name, fn) => pending.push({ name, fn });

const ENV = { GOOGLE_CLIENT_ID: 'cid.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'GOCSPX-top-secret' };

async function load() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-proxy-'));
  const file = path.join(dir, 'google-token.mjs');
  fs.copyFileSync(SRC, file);
  return import(pathToFileURL(file).href);
}

function post(body, env, headers) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const req = new Request('https://raminturne.ir/api/promptpad/google-token', {
    method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}), body: text
  });
  return { request: req, env: env || ENV };
}

// Replace global fetch for the duration of one call and record what was sent.
async function withUpstream(reply, fn) {
  const real = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url, init });
    if (reply instanceof Error) throw reply;
    return new Response(JSON.stringify(reply.body), { status: reply.status || 200, headers: { 'Content-Type': 'application/json' } });
  };
  try { return { result: await fn(), calls }; } finally { global.fetch = real; }
}

const CODE = { grant_type: 'authorization_code', code: '4/0AbC', code_verifier: 'v'.repeat(43), redirect_uri: 'http://127.0.0.1:53211/oauth2callback' };

test('an authorization code is forwarded to Google with the secret added', async () => {
  const m = await load();
  const { result, calls } = await withUpstream({ body: { access_token: 'ya29.x', refresh_token: '1//r', expires_in: 3599 } }, () => m.onRequestPost(post(CODE)));
  assert.strictEqual(result.status, 200);
  assert.strictEqual((await result.json()).refresh_token, '1//r');
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].url, 'https://oauth2.googleapis.com/token');
  const sent = new URLSearchParams(calls[0].init.body);
  assert.strictEqual(sent.get('client_id'), ENV.GOOGLE_CLIENT_ID);
  assert.strictEqual(sent.get('client_secret'), ENV.GOOGLE_CLIENT_SECRET);
  assert.strictEqual(sent.get('grant_type'), 'authorization_code');
  assert.strictEqual(sent.get('code'), CODE.code);
  assert.strictEqual(sent.get('code_verifier'), CODE.code_verifier);
  assert.strictEqual(sent.get('redirect_uri'), CODE.redirect_uri);
});

test('secrets that were stored with a trailing newline are trimmed before use', async () => {
  const m = await load();
  const env = { GOOGLE_CLIENT_ID: ENV.GOOGLE_CLIENT_ID + '\r\n', GOOGLE_CLIENT_SECRET: '  ' + ENV.GOOGLE_CLIENT_SECRET + '\n' };
  const { result, calls } = await withUpstream({ body: { access_token: 'ya29.x' } }, () => m.onRequestPost(post(CODE, env)));
  assert.strictEqual(result.status, 200);
  const sent = new URLSearchParams(calls[0].init.body);
  assert.strictEqual(sent.get('client_id'), ENV.GOOGLE_CLIENT_ID);
  assert.strictEqual(sent.get('client_secret'), ENV.GOOGLE_CLIENT_SECRET);
});

test('a refresh token is forwarded too', async () => {
  const m = await load();
  const { result, calls } = await withUpstream({ body: { access_token: 'ya29.y', expires_in: 3599 } }, () => m.onRequestPost(post({ grant_type: 'refresh_token', refresh_token: '1//abc' })));
  assert.strictEqual(result.status, 200);
  const sent = new URLSearchParams(calls[0].init.body);
  assert.strictEqual(sent.get('grant_type'), 'refresh_token');
  assert.strictEqual(sent.get('refresh_token'), '1//abc');
  assert.strictEqual(sent.get('client_secret'), ENV.GOOGLE_CLIENT_SECRET);
});

test("Google's refusal comes back unchanged, status included", async () => {
  const m = await load();
  const { result } = await withUpstream({ status: 400, body: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } }, () => m.onRequestPost(post({ grant_type: 'refresh_token', refresh_token: '1//dead' })));
  assert.strictEqual(result.status, 400);
  assert.strictEqual((await result.json()).error, 'invalid_grant');
});

test('only loopback redirects are accepted, and nothing reaches Google otherwise', async () => {
  const m = await load();
  for (const bad of ['https://evil.example/cb', 'http://evil.example:80/cb', 'http://127.0.0.1.evil.com:5000/x', 'http://127.0.0.1/x', 'javascript:alert(1)', '', 'http://127.0.0.1:53211/../../x?y=1']) {
    const { result, calls } = await withUpstream({ body: {} }, () => m.onRequestPost(post(Object.assign({}, CODE, { redirect_uri: bad }))));
    assert.strictEqual(result.status, 400, 'redirect ' + bad);
    assert.strictEqual(calls.length, 0, 'no call for ' + bad);
  }
  for (const good of ['http://127.0.0.1:53211/oauth2callback', 'http://localhost:8080/', 'http://[::1]:9000/cb']) {
    const { result } = await withUpstream({ body: { access_token: 'a' } }, () => m.onRequestPost(post(Object.assign({}, CODE, { redirect_uri: good }))));
    assert.strictEqual(result.status, 200, 'redirect ' + good);
  }
});

test('other grant types and malformed requests are refused', async () => {
  const m = await load();
  const cases = [
    [{ grant_type: 'password', username: 'a', password: 'b' }, 400],
    [{ grant_type: 'client_credentials' }, 400],
    [{ grant_type: 'authorization_code' }, 400],
    [{ grant_type: 'authorization_code', code: 'x', code_verifier: 'y' }, 400],
    [{ grant_type: 'refresh_token' }, 400],
    [{ grant_type: 'refresh_token', refresh_token: 42 }, 400],
    [{}, 400],
    ['not json', 400],
    ['null', 400]
  ];
  for (const [body, status] of cases) {
    const { result, calls } = await withUpstream({ body: {} }, () => m.onRequestPost(post(body)));
    assert.strictEqual(result.status, status, JSON.stringify(body));
    assert.strictEqual(calls.length, 0);
  }
});

test('a body that is far too big is refused before it is read', async () => {
  const m = await load();
  const big = JSON.stringify({ grant_type: 'refresh_token', refresh_token: 'x'.repeat(5000) });
  const { result, calls } = await withUpstream({ body: {} }, () => m.onRequestPost(post(big, ENV, { 'Content-Length': String(big.length) })));
  assert.strictEqual(result.status, 413);
  assert.strictEqual(calls.length, 0);
});

test('without its secrets the function says so instead of guessing', async () => {
  const m = await load();
  const { result, calls } = await withUpstream({ body: {} }, () => m.onRequestPost(post(CODE, {})));
  assert.strictEqual(result.status, 503);
  assert.strictEqual(calls.length, 0);
  const { result: r2 } = await withUpstream({ body: {} }, () => m.onRequestPost(post(CODE, { GOOGLE_CLIENT_ID: 'only-id' })));
  assert.strictEqual(r2.status, 503);
});

test('an unreachable Google is a 502, not a crash', async () => {
  const m = await load();
  const { result } = await withUpstream(new Error('boom'), () => m.onRequestPost(post(CODE)));
  assert.strictEqual(result.status, 502);
});

test('the secret never appears in anything sent back', async () => {
  const m = await load();
  const { result } = await withUpstream({ status: 400, body: { error: 'invalid_request', error_description: 'bad' } }, () => m.onRequestPost(post(CODE)));
  const text = await result.text();
  assert.ok(!text.includes(ENV.GOOGLE_CLIENT_SECRET));
  const r503 = await m.onRequestPost(post(CODE, {}));
  assert.ok(!(await r503.text()).includes('GOCSPX'));
});

test('replies are never cached and are marked as JSON', async () => {
  const m = await load();
  const { result } = await withUpstream({ body: { access_token: 'a' } }, () => m.onRequestPost(post(CODE)));
  assert.strictEqual(result.headers.get('cache-control'), 'no-store');
  assert.strictEqual(result.headers.get('content-type'), 'application/json');
});

test('a plain visit (GET and friends) is refused with Allow: POST', async () => {
  const m = await load();
  const r = await m.onRequest({ request: new Request('https://raminturne.ir/api/promptpad/google-token'), env: ENV });
  assert.strictEqual(r.status, 405);
  assert.strictEqual(r.headers.get('allow'), 'POST');
});

(async () => {
  for (const { name, fn } of pending) {
    try { await fn(); passed++; console.log('  ok   ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n       ')); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
