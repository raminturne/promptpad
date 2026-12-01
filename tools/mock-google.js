// A stand-in for the parts of Google that PromptPad talks to, so sign-in and sync
// can be exercised end to end without an account, a network or a Cloud project.
//
//   const { startMock } = require('./mock-google');
//   const g = await startMock();            // g.url, g.config (what to hand cloud/config.js)
//
// It speaks just enough of the real protocols to catch real mistakes:
//   OAuth     authorization endpoint (302 back to the loopback redirect), a token
//             endpoint that checks the PKCE verifier, redirect_uri and - when
//             asked to - the client secret, userinfo, revoke
//   proxy     POST /api/promptpad/google-token, the same contract as the Cloudflare
//             function (JSON in, adds the secret, forwards to the token logic)
//   Drive v3  list (paged, appDataFolder only), get/alt=media, multipart / media /
//             resumable upload, delete; access tokens that expire
//   faults    failNext(n, status) makes the next n Drive calls fail
'use strict';

const http = require('http');
const crypto = require('crypto');

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function startMock(opts = {}) {
  const S = {
    clientId: opts.clientId || 'mock-client.apps.googleusercontent.com',
    clientSecret: opts.clientSecret || 'mock-secret',
    requireSecret: opts.requireSecret !== false,
    tokenTtl: opts.tokenTtl || 3600,           // seconds
    pageSize: opts.pageSize || 1000,
    grantDrive: opts.grantDrive !== false,
    account: Object.assign({ sub: '1000001', email: 'tester@example.com', name: 'Test User', picture: '' }, opts.account || {}),
    codes: new Map(),                          // code -> { challenge, redirect, scope }
    access: new Map(),                         // access token -> expires (ms)
    refresh: new Map(),                        // refresh token -> sub
    revoked: new Set(),
    files: new Map(),                          // id -> { id, name, version, mt, data, parents }
    sessions: new Map(),                       // resumable session id -> { method, id, meta, mime }
    seq: 1,
    fail: [],                                  // pending injected failures: { status, body }
    log: [],
    posted: []
  };

  const send = (res, code, body, headers) => {
    const isBuf = Buffer.isBuffer(body);
    res.writeHead(code, Object.assign({ 'Content-Type': isBuf ? 'application/octet-stream' : 'application/json' }, headers || {}));
    res.end(isBuf ? body : (body === undefined || body === null ? '' : JSON.stringify(body)));
  };

  const readBody = (req) => new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });

  function issue(sub, withRefresh) {
    const access = 'ya29.' + b64url(crypto.randomBytes(12));
    S.access.set(access, Date.now() + S.tokenTtl * 1000);
    const out = { access_token: access, expires_in: S.tokenTtl, token_type: 'Bearer' };
    if (withRefresh) {
      const r = '1//' + b64url(crypto.randomBytes(16));
      S.refresh.set(r, sub);
      out.refresh_token = r;
    }
    return out;
  }

  // The token endpoint's logic, shared by /token and the proxy.
  function tokenLogic(p, viaProxy) {
    if (!viaProxy && S.requireSecret && p.client_secret !== S.clientSecret) {
      return [400, { error: 'invalid_request', error_description: 'client_secret is missing.' }];
    }
    if (p.grant_type === 'authorization_code') {
      const c = S.codes.get(p.code);
      if (!c) return [400, { error: 'invalid_grant', error_description: 'Bad Request' }];
      S.codes.delete(p.code);
      if (c.redirect !== p.redirect_uri) return [400, { error: 'redirect_uri_mismatch' }];
      const want = b64url(crypto.createHash('sha256').update(String(p.code_verifier || '')).digest());
      if (want !== c.challenge) return [400, { error: 'invalid_grant', error_description: 'Code verifier did not match' }];
      const t = issue(S.account.sub, true);
      t.scope = c.scope;
      t.id_token = 'x.y.z';
      return [200, t];
    }
    if (p.grant_type === 'refresh_token') {
      if (S.revoked.has(p.refresh_token) || !S.refresh.has(p.refresh_token)) {
        return [400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }];
      }
      return [200, issue(S.refresh.get(p.refresh_token), false)];
    }
    return [400, { error: 'unsupported_grant_type' }];
  }

  const bearer = (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const exp = S.access.get(m[1]);
    return exp && exp > Date.now() ? m[1] : null;
  };

  function parseMultipart(buf, contentType) {
    const m = /boundary=(.+)$/.exec(contentType || '');
    if (!m) return null;
    const boundary = Buffer.from('--' + m[1]);
    const parts = [];
    let pos = buf.indexOf(boundary);
    while (pos >= 0) {
      const next = buf.indexOf(boundary, pos + boundary.length);
      if (next < 0) break;
      let chunk = buf.slice(pos + boundary.length, next);
      if (chunk.slice(0, 2).toString() === '\r\n') chunk = chunk.slice(2);
      if (chunk.slice(-2).toString() === '\r\n') chunk = chunk.slice(0, -2);
      const split = chunk.indexOf('\r\n\r\n');
      parts.push({ head: chunk.slice(0, split).toString(), body: chunk.slice(split + 4) });
      pos = next;
    }
    return parts;
  }

  const fileJson = (f) => ({ id: f.id, name: f.name, version: String(f.version), modifiedTime: new Date(f.mt).toISOString(), size: String(f.data.length), md5Checksum: crypto.createHash('md5').update(f.data).digest('hex') });
  const wantFields = (f, fields) => {
    if (!fields) return fileJson(f);
    const all = fileJson(f);
    const out = {};
    fields.split(',').forEach((k) => { if (k in all) out[k] = all[k]; });
    return out;
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    S.log.push(req.method + ' ' + p);
    const body = await readBody(req);

    // ---------------------------------------------------------------- OAuth
    if (p === '/o/oauth2/v2/auth') {
      const q = u.searchParams;
      if (q.get('client_id') !== S.clientId) return send(res, 400, { error: 'invalid_client' });
      const code = 'code-' + b64url(crypto.randomBytes(8));
      const scope = S.grantDrive ? q.get('scope') : q.get('scope').split(' ').filter((s) => !/drive/.test(s)).join(' ');
      S.codes.set(code, { challenge: q.get('code_challenge'), redirect: q.get('redirect_uri'), scope });
      S.lastAuth = Object.fromEntries(q.entries());
      if (opts.deny) { res.writeHead(302, { Location: q.get('redirect_uri') + '?error=access_denied&state=' + q.get('state') }); return res.end(); }
      res.writeHead(302, { Location: q.get('redirect_uri') + '?code=' + code + '&state=' + q.get('state') });
      return res.end();
    }
    if (p === '/token' && req.method === 'POST') {
      const params = Object.fromEntries(new URLSearchParams(body.toString()).entries());
      if (params.client_id !== S.clientId) return send(res, 401, { error: 'invalid_client' });
      const [code, out] = tokenLogic(params, false);
      return send(res, code, out);
    }
    if (p === '/api/promptpad/google-token' && req.method === 'POST') {
      let params;
      try { params = JSON.parse(body.toString()); } catch (e) { return send(res, 400, { error: 'invalid_request' }); }
      S.posted.push(params);
      const [code, out] = tokenLogic(params, true);
      return send(res, code, out);
    }
    if (p === '/userinfo') {
      if (!bearer(req)) return send(res, 401, { error: 'invalid_token' });
      return send(res, 200, S.account);
    }
    if (p === '/revoke' && req.method === 'POST') {
      const tok = new URLSearchParams(body.toString()).get('token');
      S.revoked.add(tok);
      return send(res, 200, {});
    }

    // --------------------------------------------------------------- Drive
    if (p.startsWith('/drive/') || p.startsWith('/upload/drive/')) {
      if (!bearer(req)) return send(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });
      if (S.fail.length) {
        const f = S.fail.shift();
        return send(res, f.status, f.body || { error: { code: f.status, message: 'injected' } });
      }
      const mFile = /^\/(?:upload\/)?drive\/v3\/files\/([^/]+)$/.exec(p);

      if (p === '/drive/v3/files' && req.method === 'GET') {
        if (u.searchParams.get('spaces') !== 'appDataFolder') return send(res, 400, { error: { message: 'only appDataFolder in this mock' } });
        const all = Array.from(S.files.values()).sort((a, b) => a.id.localeCompare(b.id));
        const start = Number(u.searchParams.get('pageToken') || 0);
        const size = Math.min(S.pageSize, Number(u.searchParams.get('pageSize') || 100));
        const page = all.slice(start, start + size);
        const out = { files: page.map(fileJson) };
        if (start + size < all.length) out.nextPageToken = String(start + size);
        return send(res, 200, out);
      }
      if (mFile && req.method === 'GET' && !p.startsWith('/upload')) {
        const f = S.files.get(decodeURIComponent(mFile[1]));
        if (!f) return send(res, 404, { error: { code: 404, message: 'File not found' } });
        if (u.searchParams.get('alt') === 'media') return send(res, 200, f.data);
        return send(res, 200, wantFields(f, u.searchParams.get('fields')));
      }
      if (mFile && req.method === 'DELETE') {
        if (!S.files.delete(decodeURIComponent(mFile[1]))) return send(res, 404, { error: { code: 404 } });
        res.writeHead(204); return res.end();
      }

      // uploads
      const type = u.searchParams.get('uploadType');
      if (p === '/upload/drive/v3/files' && req.method === 'POST' && type === 'multipart') {
        const parts = parseMultipart(body, req.headers['content-type']);
        if (!parts || parts.length < 2) return send(res, 400, { error: { message: 'bad multipart' } });
        const meta = JSON.parse(parts[0].body.toString());
        if (!meta.parents || meta.parents[0] !== 'appDataFolder') return send(res, 400, { error: { message: 'parents must be appDataFolder' } });
        const f = { id: 'M' + String(S.seq++).padStart(5, '0'), name: meta.name, version: 1, mt: Date.now(), data: parts[1].body };
        S.files.set(f.id, f);
        return send(res, 200, wantFields(f, u.searchParams.get('fields')));
      }
      if (mFile && p.startsWith('/upload') && req.method === 'PATCH' && type === 'media') {
        const f = S.files.get(decodeURIComponent(mFile[1]));
        if (!f) return send(res, 404, { error: { code: 404, message: 'File not found' } });
        f.data = body; f.version += 1; f.mt = Date.now();
        return send(res, 200, wantFields(f, u.searchParams.get('fields')));
      }
      if (type === 'resumable' && (req.method === 'POST' || req.method === 'PATCH')) {
        const sid = 'sess' + S.seq++;
        S.sessions.set(sid, { method: req.method, id: mFile && decodeURIComponent(mFile[1]), meta: body.length ? JSON.parse(body.toString()) : {}, mime: req.headers['x-upload-content-type'], fields: u.searchParams.get('fields') });
        res.writeHead(200, { Location: 'http://' + req.headers.host + '/session/' + sid });
        return res.end();
      }
    }
    if (p.startsWith('/session/') && req.method === 'PUT') {
      if (!bearer(req)) return send(res, 401, { error: { code: 401 } });
      const s = S.sessions.get(p.slice('/session/'.length));
      if (!s) return send(res, 404, {});
      S.sessions.delete(p.slice('/session/'.length));
      let f;
      if (s.method === 'POST') {
        f = { id: 'R' + String(S.seq++).padStart(5, '0'), name: s.meta.name, version: 1, mt: Date.now(), data: body };
        S.files.set(f.id, f);
      } else {
        f = S.files.get(s.id);
        if (!f) return send(res, 404, {});
        f.data = body; f.version += 1; f.mt = Date.now();
      }
      return send(res, 200, wantFields(f, s.fields));
    }
    send(res, 404, { error: 'not found: ' + req.method + ' ' + p });
  });

  return new Promise((resolve) => {
    server.listen(opts.port || 0, '127.0.0.1', () => {
      const url = 'http://127.0.0.1:' + server.address().port;
      resolve({
        url, S,
        config: {
          clientId: S.clientId,
          authUrl: url + '/o/oauth2/v2/auth',
          tokenUrl: url + '/token',
          revokeUrl: url + '/revoke',
          userinfoUrl: url + '/userinfo',
          apiBase: url,
          tokenProxy: opts.direct ? '' : url + '/api/promptpad/google-token',
          clientSecret: opts.direct ? S.clientSecret : '',
          noBrowser: true
        },
        failNext(n, status, body) { for (let i = 0; i < n; i++) S.fail.push({ status, body }); },
        expireAccessTokens() { S.access.clear(); },
        revokeAll() { S.refresh.clear(); },
        files: () => Array.from(S.files.values()),
        stop: () => new Promise((r) => server.close(() => r()))
      });
    });
  });
}

module.exports = { startMock };

if (require.main === module) {
  startMock({ port: Number(process.argv[2]) || 0 }).then((g) => console.log('mock google on ' + g.url + '\n' + JSON.stringify(g.config)));
}
