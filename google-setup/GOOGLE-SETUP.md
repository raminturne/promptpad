# Sign in with Google & sync — one-time setup (~15 minutes)

You do this **once**, as the owner. Your users never see any of it: they click
**Sign in with Google** in Settings → Account and their notes start following them. All the
code is written and tested; this guide only creates the Google "app" that the sign-in belongs
to, and gives its secret to the one place that needs it.

**What you end up with**

- Users sign in with their own Google account. Their notes live in a *hidden app folder in
  their own Google Drive* (the `drive.appdata` scope). Nobody needs a Supabase account, and
  you pay for no storage.
- Nothing secret ships in the installer. The OAuth *client secret* lives on your website as a
  Cloudflare secret, behind one tiny function (`google-token.js`) that swaps a sign-in code for
  tokens.

```
PromptPad ──code──▶ raminturne.pages.dev/api/promptpad/google-token ──(+secret)──▶ Google
PromptPad ◀──tokens─────────────────────────────────────────────────────────────── Google
PromptPad ◀────────── notes, directly ──────────▶ the user's Google Drive (hidden folder)
```

---

## Status (done on 2026-12-01)

Parts A and B1 were done in the owner's Chrome, so this guide is now a record, plus what to repeat if
the project is ever lost:

- Google Cloud project **`promptpad-516412`** ("PromptPad") under **raminturne@gmail.com**; Drive API enabled.
- Auth Platform: External, **In production**, no logo, home page `https://raminturne.ir/promptpad/`,
  privacy page `https://raminturne.ir/promptpad/privacy/`, authorized domain `raminturne.ir`; the four
  non-sensitive scopes only (`openid`, `userinfo.email`, `userinfo.profile`, `drive.appdata`).
- Desktop client **"PromptPad desktop"**, id `998869192772-kfmspiplqcvvvt9a8eipelesl4594qiu.apps.googleusercontent.com`
  (already in `cloud/config.js`). Its first secret was disabled because it appeared in a tool log; the second
  (`…xUGz`) is the live one.
- Cloudflare Pages project `raminturne` (production) holds `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`
  as encrypted secrets, and serves the token function at
  `https://raminturne.pages.dev/api/promptpad/google-token` (that URL is `tokenProxy` in `cloud/config.js`).
  The apex `raminturne.ir` is a custom domain of that same Pages project again (see below), so
  `https://raminturne.ir/api/promptpad/google-token` answers too; `pages.dev` stays in the config because it is
  the one that was tested end to end. The secrets are trimmed by the function itself (a value piped in from
  PowerShell carries a trailing CRLF, and Google then answers `invalid_client`).
- The function is live and was checked against Google: a dummy refresh token gets `invalid_grant`
  (client id + secret accepted); a deleted client would say `invalid_client`.
- **Hosting of `raminturne.ir` (2026-12-01):** for one day the site ran on Runflare (static nginx), whose free
  HTTPS certificate never got issued (the temporary `CN=cert-manager.local` one was served, so browsers
  showed "Privacy error"). It was moved back to **Cloudflare Pages**: the two apex `A` records that pointed at
  Runflare were replaced by a proxied `CNAME raminturne.ir → raminturne.pages.dev`, the custom domain on the
  Pages project went `Active` with SSL, and the Runflare `site` service was deleted. Runflare keeps only the
  `gateway` service (`api.raminturne.ir`, project `speedo-gw`); the `api` record, the mail records and the
  `TXT` records were not touched. Publish the site with the `wrangler` command in Part B2; nothing else is needed.
- **Not a mistake, do not restore:** a first, empty duplicate project `promptpad-516411` was created by
  accident under **raminrelaxx@gmail.com** and shut down on purpose at 12:20 UTC on 2026-12-01. Google's
  "Your project promptpad-516411 has been shut down" email is about that one; it is deleted for good on
  2026-12-31. The real project is `promptpad-516412` (note the last digit).
- **Still to do:** one real sign-in (Part C), and opening `https://raminturne.ir/promptpad/privacy/` once on a
  normal connection (from the owner's PC, HTTPS to Cloudflare-proxied `.ir` domains fails the TLS handshake, so
  it could not be checked there). After that, `tokenProxy` may point at the apex.

---

## Part A — Create the Google app

> Google Cloud's console is blocked from some countries. If it does not open from your
> connection, use a VPN just for this part. No billing account, card or paid plan is needed.

1. Open **https://console.cloud.google.com** and sign in with the Google account that will
   *own* the app (use one you will keep — recovering a lost owner is painful).
2. Project picker (top bar) → **New project** → name it `PromptPad` → **Create**, then make
   sure it is the selected project.
3. **APIs & Services → Library** → search **Google Drive API** → **Enable**.
4. **Google Auth Platform** (APIs & Services → *OAuth consent screen* opens it) →
   **Get started**:
   - *App information*: name `PromptPad`, your support email.
   - *Audience*: **External**.
   - *Contact information*: your email. Accept the policy, **Create**.
   - **Do not upload a logo.** An app with a logo is sent for brand verification, which can take
     days. Without one the consent screen simply shows a generic icon.
5. **Data access → Add or remove scopes**, tick these four, **Update**, **Save**:
   - `openid`
   - `.../auth/userinfo.email`
   - `.../auth/userinfo.profile`
   - `.../auth/drive.appdata`  ← *"See, create, and delete its own configuration data in your
     Google Drive"*

   All four are **non-sensitive**, so Google does not require a verification review.
6. **Audience → Publish app → Confirm.** The status must read **In production**.
   (In *Testing* the sign-in expires every 7 days and only 100 listed people can use it.)
7. **Clients → Create client** → application type **Desktop app** → name `PromptPad desktop`
   → **Create**. A dialog shows the **Client ID** and **Client secret**. Keep that dialog (or
   download the JSON) until Part B is done.

---

## Part B — Put the values where they belong

### 1. The client ID goes in the app

It is an identifier, not a secret, so it is committed. Open **`cloud/config.js`** and set:

```js
clientId: '1234567890-abcdefg.apps.googleusercontent.com',
```

### 2. The client ID and secret go on the website

From the website folder (`E:\Claude Code\Website\RaminTurne.ir`):

```powershell
npx wrangler pages secret put GOOGLE_CLIENT_ID --project-name raminturne
npx wrangler pages secret put GOOGLE_CLIENT_SECRET --project-name raminturne
```

Each command asks for the value; paste it and press Enter. (Or: Cloudflare dashboard → Workers &
Pages → `raminturne` → Settings → Variables and Secrets.)

The function itself is already in the site at `functions/api/promptpad/google-token.js`
(its source of truth is `google-setup/token-proxy/google-token.js` in this repo). Deploy:

```powershell
npx wrangler pages deploy . --project-name raminturne --commit-dirty=true
```

Check it is alive — a plain visit must answer `405`, *not* `404`:

```powershell
curl.exe -i https://raminturne.pages.dev/api/promptpad/google-token
```

The privacy page Google asks for lives at **https://raminturne.ir/promptpad/privacy/** and is published
by the same `wrangler` command: the apex is a custom domain of this Pages project, so there is only one
place to deploy. (If the consent screen asks for a homepage and a privacy link, use
`https://raminturne.ir/promptpad/` and that page. Adding an authorized domain is optional; if you
add `raminturne.ir`, Google will ask you to prove you own it in Search Console.)

> `www.raminturne.ir` has no DNS record (Cloudflare suggests adding one). It is optional: add the `www`
> custom domain to the Pages project if you want it, and a redirect to the apex.

---

## Part C — Try it

```powershell
cd "E:\Claude Code\Software\NotePrompt"
npm start
```

Settings → **Account** → **Sign in with Google**. Your browser opens Google's own page, you pick
an account, and PromptPad shows your name and *Synced · just now*. Install it on a second
computer, sign in with the same account, and the notes arrive.

Things you will see, and what they mean:

| What you see | Why |
|---|---|
| *"Google hasn't verified this app"* | You are in *Testing*, or a sensitive scope slipped in. Re-check Part A steps 5–6. |
| *"Error 400: redirect_uri_mismatch"* | The client is not of type **Desktop app**. Create a new one (Part A step 7). |
| Sign-in works but never finishes | The website function is missing or its secrets are not set: the curl check above. |
| *"PromptPad needs permission to keep its data in your Google Drive"* | The user unticked the Drive box on Google's page. Try again with it ticked. |

---

## Testing without Google

Everything except the real handshake is covered by tests that use a stand-in for Google:

```powershell
node tools/test-sync.js            # the merge engine, two "devices" and a pretend Drive
node tools/test-cloud-http.js      # sign-in + the Drive client against tools/mock-google.js
node tools/test-token-proxy.js     # the Cloudflare function
node tools/verify-account.js       # the real app, twice, signing in and syncing with each other
```

## Good to know

- **Where the data is.** In each user's Drive, in the hidden *App data* folder: files named `pp.*`.
  Users can see it under Drive → Settings → Manage apps → PromptPad, and delete it from there, from
  Settings → Account → *Delete the cloud copy*, or by revoking access in their Google account.
- **Limits.** Drive allows far more than this app uses. Attachments over 25 MB stay on their device.
- **Rotating the secret.** Create a new secret in the Cloud console, `wrangler pages secret put`
  it, redeploy. Installed apps need no update, because they never held it.
- **Users who cannot reach Google** (filtering) keep a fully working app: sync pauses and retries
  quietly. The notes on the device are always complete.
- **A phone app.** See `MOBILE-PLAN.md` and `SYNC-FORMAT.md` in this folder.
