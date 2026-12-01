// Signing in with Google, the way Google asks desktop apps to do it:
//
//   1. open the system browser on Google's own consent page (never an embedded
//      window - Google blocks those, and a user should see a real address bar),
//   2. let Google redirect back to a one-shot server on 127.0.0.1,
//   3. swap the code it hands over for tokens, proving we started the request
//      with PKCE (a random secret whose hash went out in step 1).
//
// What is kept: the refresh token, in the OS keychain through Electron's
// safeStorage (DPAPI on Windows, Keychain on macOS, libsecret on Linux), in a
// file of its own. It is deliberately NOT in promptpad-data.json - that file is
// what "Export all data" writes out and what people attach to bug reports.
// The access token lives in memory only and is good for about an hour.
'use strict';

const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CloudError } = require('./drive');

const FILE = 'promptpad-google.json';
const APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const SIGNIN_TIMEOUT = 5 * 60 * 1000;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const b64url = (buf) => Buffer.from(buf).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function createGoogleAuth({ cfg, fetchFn, openExternal, safeStorage, dir, onChange, log = () => {} }) {
  const file = path.join(dir, FILE);
  let creds = null;          // { sub, email, name, picture, refresh, needsAuth }
  let access = null;         // { token, exp }
  let refreshing = null;
  let pending = null;        // the sign-in in progress

  // ------------------------------------------------------------ persistence
  function seal(secret) {
    try {
      if (safeStorage && safeStorage.isEncryptionAvailable()) {
        return { enc: true, v: safeStorage.encryptString(secret).toString('base64') };
      }
    } catch (e) { log('safeStorage seal failed', e); }
    return { enc: false, v: secret };
  }
  function unseal(blob) {
    if (!blob) return '';
    if (!blob.enc) return blob.v || '';
    try { return safeStorage.decryptString(Buffer.from(blob.v, 'base64')); } catch (e) { return ''; }
  }

  function load() {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (j && j.v === 1 && j.sub) {
        creds = {
          sub: j.sub, email: j.email || '', name: j.name || '', picture: j.picture || '',
          refresh: unseal(j.refresh), needsAuth: !!j.needsAuth
        };
        if (!creds.refresh) creds.needsAuth = true;
      }
    } catch (e) { creds = null; }
    return creds;
  }

  function save() {
    if (!creds) { try { fs.unlinkSync(file); } catch (e) { /* none */ } return; }
    const body = {
      v: 1, sub: creds.sub, email: creds.email, name: creds.name, picture: creds.picture,
      needsAuth: !!creds.needsAuth, refresh: seal(creds.refresh)
    };
    const tmp = file + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(body), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) { log('could not save the Google credentials', e); }
  }

  const changed = () => { try { onChange && onChange(status()); } catch (e) { /* ignore */ } };

  // ------------------------------------------------------------------ status
  function status() {
    return {
      configured: !!cfg.configured,
      signedIn: !!(creds && creds.refresh),
      needsAuth: !!(creds && creds.needsAuth),
      signingIn: !!pending,
      account: creds ? { sub: creds.sub, email: creds.email, name: creds.name, picture: creds.picture } : null
    };
  }

  // ------------------------------------------------------------ token calls
  // The exchange goes through the project's proxy when one is configured (it
  // holds the client secret), straight to Google otherwise.
  async function tokenCall(params) {
    let res;
    try {
      if (cfg.tokenProxy) {
        res = await fetchFn(cfg.tokenProxy, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(params)
        });
      } else {
        const form = new URLSearchParams(Object.assign({ client_id: cfg.clientId }, params));
        if (cfg.clientSecret) form.set('client_secret', cfg.clientSecret);
        res = await fetchFn(cfg.tokenUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString()
        });
      }
    } catch (e) {
      throw new CloudError('network', String((e && e.message) || e));
    }
    let j = null;
    try { j = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok || !j || j.error) {
      const err = (j && j.error) || ('http_' + res.status);
      if (err === 'invalid_grant' || err === 'invalid_client' || err === 'unauthorized_client') {
        throw new CloudError('auth', (j && j.error_description) || err, res.status);
      }
      throw new CloudError('http', 'Sign-in failed: ' + err + ((j && j.error_description) ? ' (' + j.error_description + ')' : ''), res.status);
    }
    return j;
  }

  async function userinfo(token) {
    let res;
    try { res = await fetchFn(cfg.userinfoUrl, { headers: { Authorization: 'Bearer ' + token } }); }
    catch (e) { throw new CloudError('network', String((e && e.message) || e)); }
    if (!res.ok) throw new CloudError('http', 'Could not read the Google profile (' + res.status + ')', res.status);
    return res.json();
  }

  // ------------------------------------------------------------ access token
  async function getAccessToken(force) {
    if (!creds || !creds.refresh) throw new CloudError('auth', 'Not signed in');
    if (creds.needsAuth) throw new CloudError('auth', 'Signed out by Google');
    if (!force && access && access.exp - Date.now() > 60 * 1000) return access.token;
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const j = await tokenCall({ grant_type: 'refresh_token', refresh_token: creds.refresh });
        access = { token: j.access_token, exp: Date.now() + (j.expires_in || 3000) * 1000 };
        return access.token;
      } catch (e) {
        if (e.code === 'auth') { creds.needsAuth = true; access = null; save(); changed(); }
        throw e;
      } finally { refreshing = null; }
    })();
    return refreshing;
  }

  // ----------------------------------------------------------------- sign in
  const PAGE = (ok, title, line1, line2) => '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">' +
    '<title>PromptPad</title><style>' +
    'html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#202120;color:#eeeeea;' +
    'font:16px/1.6 "Segoe UI Variable Text","Segoe UI",system-ui,sans-serif}' +
    '.c{max-width:420px;padding:36px;text-align:center}.m{width:52px;height:52px;border-radius:13px;background:#2c2d2b;' +
    'display:grid;place-items:center;margin:0 auto 22px;font-size:26px;color:' + (ok ? '#9fd8a8' : '#e8a5a1') + '}' +
    'h1{font-size:20px;font-weight:600;margin:0 0 8px}p{margin:6px 0;color:#b9bab4}p[dir=rtl]{font-family:Vazirmatn,Tahoma,sans-serif}' +
    '</style></head><body><div class="c"><div class="m">' + (ok ? '&#10003;' : '!') + '</div>' +
    '<h1>' + title + '</h1><p>' + line1 + '</p><p dir="rtl">' + line2 + '</p></div>' +
    '<script>try{history.replaceState(null,"","/")}catch(e){}</script></body></html>';

  function signIn(opts = {}) {
    if (!cfg.configured) return Promise.reject(new CloudError('config', 'Google sign-in is not set up in this build'));
    if (pending) return pending.promise;

    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    const p = { cancelled: false };

    p.promise = new Promise((resolve, reject) => {
      let timer = null;
      let server = null;
      const finish = (err, value) => {
        clearTimeout(timer);
        try { server && server.close(); } catch (e) { /* closed */ }
        pending = null;
        changed();
        if (err) reject(err); else resolve(value);
      };
      p.cancel = () => { p.cancelled = true; finish(new CloudError('cancelled', 'Sign-in cancelled')); };

      server = http.createServer(async (req, res) => {
        let u;
        try { u = new URL(req.url, 'http://127.0.0.1'); } catch (e) { res.writeHead(400).end(); return; }
        if (u.pathname !== '/oauth2callback') { res.writeHead(404).end(); return; }
        const send = (code, html) => {
          res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
          res.end(html);
        };
        if (u.searchParams.get('state') !== state) {
          send(400, PAGE(false, 'Something went wrong', 'This sign-in link does not belong to PromptPad. Close this tab and try again.', 'این پیوند مال پرامپت‌پد نیست. این تب را ببند و دوباره امتحان کن.'));
          return; // not our request: keep waiting for the real one
        }
        const code = u.searchParams.get('code');
        const err = u.searchParams.get('error');
        if (err || !code) {
          send(200, PAGE(false, 'Sign-in was cancelled', 'Nothing was changed. You can close this tab and go back to PromptPad.', 'ورود لغو شد و چیزی تغییر نکرد. می‌توانی این تب را ببندی.'));
          finish(new CloudError('cancelled', err === 'access_denied' ? 'Access was denied' : 'Sign-in failed (' + (err || 'no code') + ')'));
          return;
        }
        try {
          const redirect = 'http://127.0.0.1:' + server.address().port + '/oauth2callback';
          const j = await tokenCall({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirect });
          if (!j.refresh_token) throw new CloudError('http', 'Google did not grant offline access. Try again.');
          const granted = String(j.scope || '');
          if (granted.indexOf(APPDATA_SCOPE) < 0) {
            // Google lets people untick individual permissions. Without this one there is nothing to sync to.
            try { await revoke(j.refresh_token); } catch (e) { /* best effort */ }
            send(200, PAGE(false, 'One permission is missing', 'PromptPad needs permission to keep its data in your Google Drive to sync. Go back to PromptPad and try again, and leave that box ticked.', 'برای همگام‌سازی، پرامپت‌پد باید اجازه داشته باشد داده‌هایش را در گوگل‌درایو تو نگه دارد. دوباره امتحان کن و آن گزینه را تیک‌دار بگذار.'));
            finish(new CloudError('scope', 'The Drive permission was not granted'));
            return;
          }
          const info = await userinfo(j.access_token);
          if (!info.sub) throw new CloudError('http', 'Google returned no account id');
          creds = {
            sub: String(info.sub), email: info.email || '', name: info.name || info.email || '',
            picture: info.picture || '', refresh: j.refresh_token, needsAuth: false
          };
          access = { token: j.access_token, exp: Date.now() + (j.expires_in || 3000) * 1000 };
          save();
          send(200, PAGE(true, 'You are signed in', 'PromptPad is connected to ' + esc(creds.email || 'your Google account') + '. You can close this tab and go back to the app.', 'پرامپت‌پد به حساب گوگل تو وصل شد. می‌توانی این تب را ببندی و به برنامه برگردی.'));
          finish(null, status().account);
        } catch (e) {
          send(200, PAGE(false, 'Sign-in did not finish', 'Go back to PromptPad - it shows what happened.', 'به پرامپت‌پد برگرد؛ آنجا نوشته چه شد.'));
          finish(e);
        }
      });

      server.on('error', (e) => finish(new CloudError('network', 'Could not open the local sign-in port: ' + e.message)));
      server.listen(0, '127.0.0.1', () => {
        const redirect = 'http://127.0.0.1:' + server.address().port + '/oauth2callback';
        const q = new URLSearchParams({
          client_id: cfg.clientId,
          redirect_uri: redirect,
          response_type: 'code',
          scope: cfg.scopes.join(' '),
          code_challenge: challenge,
          code_challenge_method: 'S256',
          state,
          access_type: 'offline',
          prompt: 'select_account consent'
        });
        if (opts.loginHint) q.set('login_hint', opts.loginHint);
        const url = cfg.authUrl + '?' + q.toString();
        p.url = url;
        if (opts.onUrl) { try { opts.onUrl(url); } catch (e) { /* ignore */ } }
        if (!cfg.noBrowser) {
          Promise.resolve(openExternal(url)).catch(() => {
            finish(new CloudError('http', 'Could not open your browser'));
          });
        }
        timer = setTimeout(() => finish(new CloudError('timeout', 'Sign-in took too long')), SIGNIN_TIMEOUT);
        changed();
      });
    });

    pending = p;
    return p.promise;
  }

  function cancel() { if (pending && pending.cancel) pending.cancel(); }

  // --------------------------------------------------------------- sign out
  async function revoke(token) {
    try {
      await fetchFn(cfg.revokeUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token }).toString()
      });
    } catch (e) { /* offline: the token stays valid on Google's side until the user revokes it there */ }
  }

  async function signOut() {
    const token = creds && creds.refresh;
    creds = null;
    access = null;
    save();
    changed();
    if (token) await revoke(token);
  }

  function setPicture(url) { if (creds) { creds.picture = url; save(); } }

  load();
  return { status, signIn, cancel, signOut, getAccessToken, setPicture, load };
}

module.exports = { createGoogleAuth };
