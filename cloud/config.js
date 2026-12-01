// Where PromptPad talks to Google, and as which app.
//
// `clientId` is the OAuth client of the "Desktop app" type that is created once
// in Google Cloud (see google-setup/GOOGLE-SETUP.md). It is an identifier, not a
// secret: it is sent to Google in the sign-in URL of every user, so it is fine
// to commit and to ship.
//
// The client SECRET is not here and never will be. A desktop app cannot keep a
// secret - anything in the installer can be read out of it - so the one step
// that needs it (swapping the sign-in code for tokens) is done by a tiny
// function on the project's own website, which holds it. See
// google-setup/token-proxy/.
'use strict';

const DEFAULTS = {
  clientId: '998869192772-kfmspiplqcvvvt9a8eipelesl4594qiu.apps.googleusercontent.com',
  // Where the code exchange and token refresh go. Leave empty to talk to
  // Google directly (only useful with a client secret, i.e. in development).
  //
  // The function runs on the Cloudflare Pages project `raminturne`. Since
  // 2026-12-01 the apex raminturne.ir points at that same project again, so
  // https://raminturne.ir/api/promptpad/google-token answers too; the pages.dev
  // address is kept because it is the one that was tested from every network.
  // Switch to the apex once it has been confirmed to open on a normal connection;
  // the app only needs the URL.
  tokenProxy: 'https://raminturne.pages.dev/api/promptpad/google-token',

  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
  apiBase: 'https://www.googleapis.com',

  // `drive.appdata` is the narrowest Drive scope there is: PromptPad can see
  // only the hidden folder it made itself, never a file of the user's.
  scopes: [
    'openid',
    'email',
    'profile',
    'https://www.googleapis.com/auth/drive.appdata'
  ],

  clientSecret: '',   // development only; see above
  noBrowser: false    // tests: do not open the system browser
};

// A packaged app always uses the real endpoints. Only a development run may
// point them somewhere else (a local stand-in for Google, for the tests), so a
// stray environment variable can never send a user's tokens anywhere.
function load({ packaged, env }) {
  const cfg = Object.assign({}, DEFAULTS);
  if (!packaged && env && env.PP_GOOGLE_TEST) {
    try { Object.assign(cfg, JSON.parse(env.PP_GOOGLE_TEST)); } catch (e) { /* ignore */ }
  }
  cfg.configured = !!cfg.clientId;
  return cfg;
}

module.exports = { DEFAULTS, load };
