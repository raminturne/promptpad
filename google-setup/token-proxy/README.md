# The token function

`google-token.js` is a Cloudflare Pages Function. It is served at
`https://raminturne.pages.dev/api/promptpad/google-token` (and, since the apex `raminturne.ir` is a custom
domain of the same Pages project, at `https://raminturne.ir/api/promptpad/google-token` too) and does exactly one thing: swap a Google sign-in
code (or a refresh token) for tokens, adding the OAuth *client secret* that a desktop app cannot keep.
See `../GOOGLE-SETUP.md` for why, and for how to set it up.

**The copy that is deployed** is `functions/api/promptpad/google-token.js` in the website
(`E:\Claude Code\Website\RaminTurne.ir`). This folder holds the source of truth, so it is versioned
with the app and covered by `tools/test-token-proxy.js`. After changing it, copy it over and redeploy:

```powershell
Copy-Item google-setup\token-proxy\google-token.js "E:\Claude Code\Website\RaminTurne.ir\functions\api\promptpad\google-token.js"
```

Environment: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` (set with `wrangler pages secret put`).
Without both it answers `503`.

What it accepts, and nothing else:

```json
{ "grant_type": "authorization_code", "code": "...", "code_verifier": "...", "redirect_uri": "http://127.0.0.1:PORT/path" }
{ "grant_type": "refresh_token", "refresh_token": "..." }
```

It stores nothing and logs nothing. Run `node tools/test-token-proxy.js` for its tests.
