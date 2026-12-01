// Cloudflare Pages Function:  POST /api/promptpad/google-token
//
// PromptPad is a desktop app, and a desktop app cannot keep a secret: whatever
// is in the installer can be read out of it. Google's OAuth "Desktop app" client
// still has a client secret that the code-for-tokens exchange must carry. So the
// app never holds it. It sends the one-time code (and, an hour later, the
// refresh token) here, this function adds the secret, asks Google, and hands
// Google's answer straight back.
//
// It is deliberately dumb:
//   * stateless - nothing is stored, nothing is logged, there is no database;
//   * it forwards two grant types only, and for the first it insists the
//     redirect is a loopback address, which is all a desktop app ever uses;
//   * it can only exchange a code or token that Google itself issued to THIS
//     client, so holding the endpoint's URL gets an attacker nothing.
//
// Environment (Pages -> Settings -> Variables and Secrets, or wrangler):
//   GOOGLE_CLIENT_ID       the OAuth client id        (plain variable is fine)
//   GOOGLE_CLIENT_SECRET   the OAuth client secret    (encrypt it)

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

// http://127.0.0.1:PORT/path - what a desktop app's one-shot server looks like.
const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}\/[A-Za-z0-9_\-./]{0,64}$/;

const HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff'
};

const reply = (obj, status, extra) =>
  new Response(JSON.stringify(obj), { status, headers: Object.assign({}, HEADERS, extra || {}) });

const isStr = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;

export async function onRequestPost({ request, env }) {
  // Secrets piped in from a shell often arrive with a trailing CR/LF, and a client
  // id with one is a different (unknown) client to Google. Trim both, always.
  const clientId = String(env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(env.GOOGLE_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    return reply({ error: 'server_not_configured' }, 503);
  }

  // A token request is a few hundred bytes; refuse anything that is not.
  const len = Number(request.headers.get('content-length') || 0);
  if (len > 4096) return reply({ error: 'invalid_request' }, 413);

  let body;
  try { body = await request.json(); } catch (e) { return reply({ error: 'invalid_request' }, 400); }
  if (!body || typeof body !== 'object') return reply({ error: 'invalid_request' }, 400);

  const form = new URLSearchParams();
  form.set('client_id', clientId);
  form.set('client_secret', clientSecret);

  if (body.grant_type === 'authorization_code') {
    if (!isStr(body.code, 2048) || !isStr(body.code_verifier, 256) || !LOOPBACK.test(String(body.redirect_uri || ''))) {
      return reply({ error: 'invalid_request' }, 400);
    }
    form.set('grant_type', 'authorization_code');
    form.set('code', body.code);
    form.set('code_verifier', body.code_verifier);
    form.set('redirect_uri', body.redirect_uri);
  } else if (body.grant_type === 'refresh_token') {
    if (!isStr(body.refresh_token, 2048)) return reply({ error: 'invalid_request' }, 400);
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', body.refresh_token);
  } else {
    return reply({ error: 'unsupported_grant_type' }, 400);
  }

  let res;
  try {
    res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString()
    });
  } catch (e) {
    return reply({ error: 'upstream_unreachable' }, 502);
  }
  // Google's own answer, status and all: the app already knows how to read it.
  return new Response(await res.text(), { status: res.status, headers: HEADERS });
}

// Anything else on this path (a browser visit, a probe) gets a plain refusal.
export async function onRequest() {
  return reply({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
}
