# The sync format

What PromptPad writes to a user's Google Drive, and the rules for merging it, written down so a
second client (a phone app) can read and write the same files. The reference implementation is
two files, both free of platform code and written to run unchanged in Node, Electron and a browser:

- [`src/sync-core.js`](../src/sync-core.js) — keys, payloads, hashing, the merge (`plan`),
  applying changes (`applyOp`). Pure functions.
- [`cloud/engine.js`](../cloud/engine.js) — one sync cycle: list, read, merge, apply, write.
  Node-only because it touches the filesystem for attachments; the cycle itself is portable.

## Where it lives

The Drive **`appDataFolder`**, scope `https://www.googleapis.com/auth/drive.appdata`. Flat: no
sub-folders. Every file is JSON except attachments.

| File | Holds |
|---|---|
| `pp.n.<profile>.<note>.json` | one note |
| `pp.w.<profile>.json` | that profile's groups, templates, blocks, placeholder presets, and the tab order |
| `pp.f.<profile>.json` | that profile's Fast Save messages |
| `pp.g.json` | the Prompt Lab library and the list of profiles (shared by every profile) |
| `pp.bi.<name>` | an image / audio / video file a note points at (`ppimg://<name>`) |
| `pp.bf.<name>` | an attachment (a note's `files[].storedName`) |

## A file

```json
{ "v": 1, "recs": { "<key>": { "m": 1796115823719, "p": { ... } },
                    "<key>": { "m": 1796115829105, "x": 1 } } }
```

- **`<key>`** is `kind|scope|id`. Kinds: `note`, `group`, `tpl` (template), `block`, `preset`,
  `order`, `fast`, `lab`, `prof`. `scope` is a profile id, or `*` for the shared kinds.
- **`m`** — when the record was last changed on the device that wrote it (ms since epoch).
- **`p`** — the payload (below). **`x: 1`** — a *tombstone*: the record was deleted. A deletion is
  always explicit; a record that is merely *absent* means "not uploaded yet", never "deleted".
  `det: 1` on a tombstone means "taken out of sync" (the note was locked or shared on that device),
  not "deleted": other devices keep their copy.
- Tombstones older than 90 days are dropped when a file is rewritten.

## Payloads

```
note   { id, name, custom, content, dir, align, md, pinned, color, groupId, files:[{name,storedName,size,ext}] }
group  { id, name }                       tpl    { id, name, content }
block  { id, name, body }                 preset { id, name, values:{ "[token]": "value" } }
order  { ids:[ noteId, ... ] }            fast   { id, ts, text, image?, audio?, file? }
lab    { id, ts, title, prompt, category, image?, audio?, video? }
prof   { id, name, color, createdAt }
```

Never synced: locked notes (ciphertext only this install can open), shared notes (they have their
own live channel), passwords, tokens, AI keys, settings, history snapshots, undo stacks.
An untouched blank note is not a record.

## Identity: the hash

Two payloads are the same record state when their **hashes** match. The hash is `hash53` (a 53-bit
cyrb53) of the payload's *canonical JSON* — keys sorted, `undefined` dropped — see `canon` and
`hash53` in `sync-core.js`. A new client must produce byte-identical canonical JSON, so reuse the
file rather than reimplement it.

## Merging

Each device keeps a **journal**: for every record, the hash it last saw locally (`h`), when that
changed (`m`), and the hash both sides agreed on at the last sync (the **base**, `b`).

For each record, with `L` = local, `R` = remote, `B` = base:

| Situation | Action |
|---|---|
| `L == R` | nothing |
| only `L` changed (`R == B`) | push L |
| only `R` changed (`L == B`) | pull R |
| both changed | the newer `m` wins; for a note, the loser's text is kept as a new note named *"… (conflict copy)"* |
| R is a tombstone, `L` unchanged | delete locally |
| R is a tombstone, `L` edited since the base | **keep L** and push it back (an edit outranks a deletion) |
| L deleted, `R` edited since the base | pull R back (never throw away an edit you have not seen) |
| `L` missing, `R` live | pull R as a new record |

Drive has **no compare-and-swap**, so the merge is built to converge without one: it is idempotent,
a lost write is simply noticed on the next cycle (local newer than remote → write again), and a
file is re-read whenever its Drive `version` differs from the one last seen. Before overwriting a
file, ask for its current `version` once more and start over if it moved.

## Rules a second client must keep

1. **Never apply a remote change to a note that has unsaved local edits.** Skip it and retry shortly;
   the merge will then see a real conflict and keep both texts.
2. **Never read a missing file as a deletion.** Only tombstones delete.
3. **Do not treat a large, sudden disappearance of local notes as a deletion.** If many synced
   notes vanish at once (a reset, a lost database), stop and ask — the engine's `massMissing` /
   `holdSet` do this.
4. **Leave locked and shared notes alone**, even if the cloud has a record with the same id.
5. **Keep the journal per Google account** (`sub`); start fresh when the account changes.
6. Attachments are uploaded only if absent from Drive, downloaded only if absent locally, and
   never deleted automatically. Skip anything over 25 MB.

## Files outside this folder

Local-only, never uploaded: `promptpad-google.json` (the sign-in; the refresh token sealed by the OS
keychain) and `promptpad-sync.json` (the journal). Neither is in the app's *Export all data*.
