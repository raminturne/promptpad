# PromptPad on a phone

The sync side is done: a phone client has to speak the format in [`SYNC-FORMAT.md`](SYNC-FORMAT.md)
and sign in with the same Google account. This is how I would build it, and the one thing to settle
first.

## Recommendation: a PWA first, a store app later

**Phase 1 — a PWA at `raminturne.ir/promptpad/app/`.**
Installs from the browser on Android and iOS ("Add to Home screen"), no store, no review, updates
the moment you deploy. It reuses what already exists:

| Piece | Reuse |
|---|---|
| Merge, hashing, apply | `src/sync-core.js` — unchanged |
| The sync cycle | `cloud/engine.js` with `fs` swapped for IndexedDB / Cache API for attachments |
| Drive calls | `cloud/drive.js` already takes an injected `fetch` |
| Sign-in | Google's authorization-code flow, the same token function (`/api/promptpad/google-token`) — it needs one more client id (a *Web application* client) added next to the desktop one |
| UI | a new responsive shell: one column, a notes list, an editor, the placeholder bar as a sheet. The desktop layout (rail + editor + side bar) does not fit a phone; this is the bulk of the work |

**Phase 2 — wrap the same code with Capacitor** for an Android APK (and iOS if you ever want it), so
it can go on Google Play / Cafe Bazaar / Myket, get a launcher icon and share-sheet entry
("send this text to PromptPad"), and keep working in the background.

Why not a native rewrite (Flutter / Kotlin): you would re-implement the merge and the editor behaviour
a second time and keep two copies in step. The PWA shares the part that is hardest to get right.

## The one thing to check first (an hour)

Whether the hidden app folder is **shared between OAuth clients of the same Cloud project**.
The desktop app signs in with a *Desktop* client; a PWA needs a *Web* client. Google's documentation
says only that the folder is "accessible only by the application that created it", without saying whether
"application" means the client or the project. So test it before building anything on top:

1. In the same Cloud project, create a **Web application** client (authorized JavaScript origin
   `https://raminturne.ir`, redirect `https://raminturne.ir/promptpad/app/`).
2. Sign in on the desktop app and let it upload.
3. Sign in with the Web client (any 20-line page) and call
   `GET /drive/v3/files?spaces=appDataFolder` — do the `pp.*` files show up?

- **They show up** → nothing else to decide; go ahead.
- **They don't** → the folder is per client. Then use **one** client for everything: make the desktop app use
  the same *Web* client (loopback redirects with a fixed list of ports registered on it, e.g.
  `http://127.0.0.1:41871/oauth2callback` … `41875`), keep the secret in the same Cloudflare function, and the
  phone uses it too. A small change in `cloud/google-auth.js`; existing desktop users would sign in once more.

I can run this test as soon as the Cloud project exists.

## What the phone app should and should not do

- **Same rules as the desktop** (SYNC-FORMAT.md, "Rules a second client must keep"): local-first, never
  overwrite a note being typed in, tombstones only, hold on mass disappearance.
- **Not synced** (yet): passwords, tokens, locked notes. They need an end-to-end encryption design, not a quick
  addition — see below.
- **Offline first.** IndexedDB holds the notes; the sync runs when the page is open and on a timer/focus.
  iOS gives web apps no background sync, so on iPhone it syncs when opened. That is a platform limit, not a bug.

## Next step after the phone: secrets

Passwords, tokens and locked notes should sync **end-to-end encrypted**, so Google never holds anything
readable. The clean design is a separate *sync passphrase*, not the PIN: the user sets it once; every device
derives a key from it (PBKDF2, with a salt kept in the cloud) and a small `pp.secrets.json` holds only
ciphertext. A new device asks for the passphrase once and caches the derived key in the OS keychain. It keeps
the PIN vault as it is. I would build this after the phone app works, because the phone needs it too.

## Rough size

| Step | Work |
|---|---|
| The one-hour client test | 1 hour |
| PWA shell: sign-in, notes list, editor, sync | the main piece, a few days |
| Attachments, groups, profiles, Prompt Lab view | a few more days |
| Capacitor wrap + store listing | about a day, plus store review time |
