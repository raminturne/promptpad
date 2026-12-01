// HTTP-level tests: the real sign-in module and the real Drive client, talking to
// tools/mock-google.js over actual sockets.
//
//   node tools/test-cloud-http.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { startMock } = require('./mock-google');
const { createGoogleAuth } = require('../cloud/google-auth');
const { createDrive, CloudError } = require('../cloud/drive');
const { createEngine } = require('../cloud/engine');
const core = require('../src/sync-core.js');

let passed = 0;
let failed = 0;
const pending = [];
const test = (name, fn) => pending.push({ name, fn });
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const fakeSafe = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from('ENC:' + s),
  decryptString: (b) => b.toString().slice(4)
};

async function newAuth(mock, extra) {
  const dir = tmp('pp-auth-');
  const changes = [];
  const urls = [];
  const auth = createGoogleAuth(Object.assign({
    cfg: Object.assign({ scopes: ['openid', 'email', 'profile', 'https://www.googleapis.com/auth/drive.appdata'], configured: true }, mock.config),
    fetchFn: fetch,
    openExternal: async (u) => { urls.push(u); },
    safeStorage: fakeSafe,
    dir,
    onChange: (s) => changes.push(s)
  }, extra || {}));
  return { auth, dir, changes, urls };
}

// Pretend to be the user's browser: follow the consent URL, which the mock
// answers by redirecting to the app's loopback port.
async function approve(url) {
  const r = await fetch(url, { redirect: 'follow' });
  return { status: r.status, html: await r.text() };
}

async function signIn(auth) {
  let browser;
  const p = auth.signIn({ onUrl: (u) => { browser = approve(u); } });
  const account = await p;
  return { account, page: await browser };
}

// ====================================================================== auth
test('sign-in through the token proxy: PKCE verified, secret never sent by the app', async () => {
  const g = await startMock();
  const { auth, dir } = await newAuth(g);
  const { account, page } = await signIn(auth);
  assert.strictEqual(account.email, 'tester@example.com');
  assert.ok(page.html.includes('signed in'));
  assert.strictEqual(g.S.posted.length, 1);
  assert.strictEqual(g.S.posted[0].client_secret, undefined);
  assert.ok(g.S.posted[0].code_verifier.length >= 43);
  assert.ok(/^http:\/\/127\.0\.0\.1:\d+\/oauth2callback$/.test(g.S.posted[0].redirect_uri));
  assert.strictEqual(g.S.lastAuth.code_challenge_method, 'S256');
  assert.strictEqual(g.S.lastAuth.access_type, 'offline');
  assert.ok(g.S.lastAuth.scope.includes('drive.appdata'));
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'promptpad-google.json'), 'utf8'));
  assert.ok(saved.refresh.enc && !JSON.stringify(saved).includes('1//'), 'refresh token is sealed on disk');
  assert.strictEqual(auth.status().signedIn, true);
  await g.stop();
});

test('sign-in directly against Google with a client secret also works', async () => {
  const g = await startMock({ direct: true });
  const { auth } = await newAuth(g);
  const { account } = await signIn(auth);
  assert.strictEqual(account.sub, '1000001');
  await g.stop();
});

test('a callback with the wrong state is ignored and the real one still completes', async () => {
  const g = await startMock();
  const { auth } = await newAuth(g);
  let browser;
  const p = auth.signIn({
    onUrl: async (u) => {
      const redirect = new URL(u).searchParams.get('redirect_uri');
      const bad = await fetch(redirect + '?code=evil&state=nope');
      assert.strictEqual(bad.status, 400);
      browser = approve(u);
    }
  });
  const account = await p;
  assert.strictEqual(account.email, 'tester@example.com');
  await browser;
  await g.stop();
});

test('the user denying access ends the attempt without leaving credentials', async () => {
  const g = await startMock({ deny: true });
  const { auth, dir } = await newAuth(g);
  let browser;
  await assert.rejects(auth.signIn({ onUrl: (u) => { browser = approve(u); } }), (e) => e.code === 'cancelled');
  await browser;
  assert.strictEqual(auth.status().signedIn, false);
  assert.ok(!fs.existsSync(path.join(dir, 'promptpad-google.json')));
  assert.strictEqual(auth.status().signingIn, false);
  await g.stop();
});

test('unticking the Drive permission is caught, and the grant is revoked', async () => {
  const g = await startMock({ grantDrive: false });
  const { auth } = await newAuth(g);
  let browser;
  await assert.rejects(auth.signIn({ onUrl: (u) => { browser = approve(u); } }), (e) => e.code === 'scope');
  const page = await browser;
  assert.ok(page.html.includes('permission'));
  assert.strictEqual(auth.status().signedIn, false);
  assert.strictEqual(g.S.revoked.size, 1);
  await g.stop();
});

test('cancelling a sign-in in progress frees the port and the state', async () => {
  const g = await startMock();
  const { auth } = await newAuth(g);
  const p = auth.signIn({ onUrl: () => {} });
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(auth.status().signingIn, true);
  auth.cancel();
  await assert.rejects(p, (e) => e.code === 'cancelled');
  assert.strictEqual(auth.status().signingIn, false);
  await g.stop();
});

test('an expired access token is refreshed transparently', async () => {
  const g = await startMock();
  const { auth } = await newAuth(g);
  await signIn(auth);
  const first = await auth.getAccessToken();
  g.expireAccessTokens();
  const second = await auth.getAccessToken(true);
  assert.notStrictEqual(first, second);
  assert.strictEqual(g.S.posted.filter((x) => x.grant_type === 'refresh_token').length, 1);
  await g.stop();
});

test('a revoked refresh token marks the account as needing sign-in', async () => {
  const g = await startMock();
  const { auth, dir } = await newAuth(g);
  await signIn(auth);
  g.revokeAll();
  await assert.rejects(auth.getAccessToken(true), (e) => e.code === 'auth');
  assert.strictEqual(auth.status().needsAuth, true);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'promptpad-google.json'), 'utf8')).needsAuth, true);
  await g.stop();
});

test('an address with markup in it cannot inject into the sign-in page', async () => {
  const g = await startMock({ account: { email: 'a<img src=x onerror=alert(1)>@example.com' } });
  const { auth } = await newAuth(g);
  const { page } = await signIn(auth);
  assert.ok(!page.html.includes('<img src=x'), 'raw markup must not appear');
  assert.ok(page.html.includes('&lt;img src=x'));
  await g.stop();
});

test('credentials survive a restart; sign-out revokes and deletes them', async () => {
  const g = await startMock();
  const { auth, dir } = await newAuth(g);
  await signIn(auth);
  const again = createGoogleAuth({ cfg: Object.assign({ scopes: [], configured: true }, g.config), fetchFn: fetch, openExternal: async () => {}, safeStorage: fakeSafe, dir });
  assert.strictEqual(again.status().signedIn, true);
  assert.ok((await again.getAccessToken(true)).startsWith('ya29.'));
  await again.signOut();
  assert.strictEqual(again.status().signedIn, false);
  assert.ok(!fs.existsSync(path.join(dir, 'promptpad-google.json')));
  assert.strictEqual(g.S.revoked.size, 1);
  await g.stop();
});

test('an unconfigured build refuses to start a sign-in', async () => {
  const dir = tmp('pp-auth-');
  const auth = createGoogleAuth({ cfg: { configured: false, scopes: [] }, fetchFn: fetch, openExternal: async () => {}, safeStorage: fakeSafe, dir });
  await assert.rejects(auth.signIn(), (e) => e.code === 'config');
});

// ===================================================================== drive
async function signedDrive(extraMock, driveOpts) {
  const g = await startMock(extraMock);
  const { auth } = await newAuth(g);
  await signIn(auth);
  const drive = createDrive(Object.assign({
    fetchFn: fetch, getToken: (force) => auth.getAccessToken(force), base: g.url, sleepFn: async () => {}
  }, driveOpts || {}));
  return { g, auth, drive };
}

test('drive: create, list, read, update, delete (Persian text and emoji survive)', async () => {
  const { g, drive } = await signedDrive();
  const text = JSON.stringify({ v: 1, recs: { a: { m: 1, p: { content: 'سلام دنیا 👋 — "quoted" \\ back' } } } });
  const made = await drive.create('pp.test.json', text);
  assert.ok(made.id && made.version === '1');
  const list = await drive.list();
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].name, 'pp.test.json');
  assert.strictEqual((await drive.download(made.id)).toString('utf8'), text);
  const up = await drive.update(made.id, text.replace('سلام', 'خداحافظ'));
  assert.strictEqual(up.version, '2');
  assert.ok((await drive.download(made.id)).toString('utf8').includes('خداحافظ'));
  await drive.remove(made.id);
  assert.strictEqual((await drive.list()).length, 0);
  await assert.rejects(drive.download(made.id), (e) => e.status === 404);
  await g.stop();
});

test('drive: big files go through the resumable path intact', async () => {
  const { g, drive } = await signedDrive();
  const big = Buffer.alloc(6 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) & 255;
  const made = await drive.create('pp.bi.big.png', big, 'image/png');
  assert.ok(g.S.log.some((l) => l.startsWith('PUT /session/')), 'used a resumable session');
  assert.ok((await drive.download(made.id)).equals(big));
  big[5] ^= 255;
  await drive.update(made.id, big, 'image/png');
  assert.ok((await drive.download(made.id)).equals(big));
  await g.stop();
});

test('drive: listing follows page tokens', async () => {
  const { g, drive } = await signedDrive({ pageSize: 3 });
  for (let i = 0; i < 8; i++) await drive.create('pp.n.x.' + i + '.json', '{}');
  const list = await drive.list();
  assert.strictEqual(list.length, 8);
  assert.strictEqual(new Set(list.map((f) => f.id)).size, 8);
  await g.stop();
});

test('drive: a 401 mid-session refreshes the token once and carries on', async () => {
  const { g, drive } = await signedDrive();
  await drive.create('pp.a.json', '{}');
  g.expireAccessTokens();
  assert.strictEqual((await drive.list()).length, 1);
  await g.stop();
});

test('drive: rate limiting is retried, and gives up with a quota error', async () => {
  const { g, drive } = await signedDrive();
  g.failNext(2, 429);
  assert.strictEqual((await drive.list()).length, 0);
  g.failNext(10, 403, { error: { errors: [{ reason: 'userRateLimitExceeded' }], message: 'User rate limit exceeded' } });
  await assert.rejects(drive.list(), (e) => e instanceof CloudError && e.code === 'quota');
  g.S.fail.length = 0;
  g.failNext(2, 503);
  assert.strictEqual((await drive.list()).length, 0);
  await g.stop();
});

test('drive: an unreachable server is a network error, not a crash', async () => {
  const { g, drive } = await signedDrive();
  await g.stop();
  await assert.rejects(drive.list(), (e) => e.code === 'network');
});

test('drive: a revoked login is an auth error', async () => {
  const { g, drive, auth } = await signedDrive();
  g.revokeAll(); g.expireAccessTokens();
  await assert.rejects(drive.list(), (e) => e.code === 'auth');
  assert.strictEqual(auth.status().needsAuth, true);
  await g.stop();
});

// ============================================================ engine over HTTP
function device(g, auth, name) {
  const dir = tmp('pp-dev-' + name + '-');
  fs.mkdirSync(path.join(dir, 'images')); fs.mkdirSync(path.join(dir, 'files'));
  const pid = 'p_' + name;
  const data = {
    profiles: [{ id: pid, name: 'Profile 1', color: '#5290e0', createdAt: 1 }], activeProfileId: pid, profileData: {},
    shared: { promptLab: [] }, notes: { tabs: [], groups: [], templates: [], fastSave: { messages: [] }, promptLab: [] }, settings: {}
  };
  const host = {
    getData: () => data, commit: () => true, emit: () => {}, backup: () => {}, reloadAll: async () => {},
    emptyWorkspace: () => ({ tabs: [], groups: [], templates: [], fastSave: { messages: [] } }),
    withShared: (d, ws) => Object.assign({}, ws, { promptLab: d.shared.promptLab }),
    blobDir: (k) => path.join(dir, k === 'i' ? 'images' : 'files'),
    applyActive: async (patch) => {
      const applied = [];
      patch.ops.forEach((o) => { if (core.applyOp(data.notes, data.shared, o)) applied.push(o.key); });
      return { applied, skipped: [] };
    }
  };
  const drive = createDrive({ fetchFn: fetch, getToken: (f) => auth.getAccessToken(f), base: g.url, sleepFn: async () => {} });
  const engine = createEngine({ host, drive, dir, autoStart: false, log: () => {} });
  engine.start({ sub: '1000001' });
  return { dir, data, engine, host };
}

test('two engines over real HTTP converge, including an attachment and a deletion', async () => {
  const g = await startMock({ pageSize: 4 });
  const { auth } = await newAuth(g);
  await signIn(auth);
  const A = device(g, auth, 'A');
  const B = device(g, auth, 'B');
  fs.writeFileSync(path.join(A.dir, 'images', 'ipic.png'), Buffer.from([137, 80, 78, 71, 1, 2, 3]));
  for (let i = 0; i < 9; i++) A.data.notes.tabs.push({ id: 'tA' + i, name: '', custom: false, content: 'note ' + i + ' ![img](ppimg://' + (i === 0 ? 'ipic.png' : 'none' + i + '.png') + ')', dir: 'auto', align: 'auto' });
  for (const d of [A, B, A, B]) { const s = await d.engine.syncNow(); assert.strictEqual(s.state, 'idle', s.lastError); }
  assert.strictEqual(B.data.notes.tabs.length, 9);
  assert.ok(fs.existsSync(path.join(B.dir, 'images', 'ipic.png')));
  A.data.notes.tabs.splice(0, 3);
  for (const d of [A, B, A, B]) await d.engine.syncNow();
  assert.strictEqual(B.data.notes.tabs.length, 6);
  assert.ok(g.files().every((f) => f.name.startsWith('pp.')), 'only PromptPad files exist in the app folder');
  await g.stop();
});

(async () => {
  for (const { name, fn } of pending) {
    try { await fn(); passed++; console.log('  ok   ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e).toString().split('\n').slice(0, 8).join('\n       ')); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
