// PromptPad sync core.
//
// Everything in here is a pure function of its arguments, so the same file runs
// in the main process (which talks to Google Drive), in the renderer (which
// holds the live workspace and must apply remote changes without losing a
// keystroke) and in plain Node (where the tests run it against a pretend Drive).
// A future phone client can load it unchanged.
//
// THE MODEL
//   The workspace is flattened into RECORDS. A record is one note, one group,
//   one template, one Fast Save message ... with a stable id. Each record has a
//   KEY ("note|<profile>|<id>") and a PAYLOAD, a plain JSON object holding only
//   the fields that are worth sharing. The payload's HASH is what every
//   comparison is made with: two payloads are the same record state when their
//   hashes match, whichever device they were built on.
//
//   Records travel in small JSON files in the user's own Google Drive (the
//   hidden "appDataFolder"). Every file has the same shape:
//        { v: 1, recs: { "<key>": { m, p } | { m, x: 1 } } }
//   m  = when the record was last changed (ms), p = payload, x = deleted.
//   A deletion is a tombstone, never an absence, so "missing" can safely mean
//   "not uploaded yet" and a half-written or overwritten file heals itself.
//
//   Drive offers no compare-and-swap, so nothing here pretends to be atomic.
//   Instead the merge is a state-based one: it is idempotent, and any two
//   devices that run it against the same remote state agree on the result. A
//   write that gets lost in a race is simply noticed (local differs from remote
//   and local is newer) and written again on the next pass.
//
//   For each record the merge also knows the BASE: the hash both sides agreed
//   on the last time they synced. With it the merge can tell "only I changed
//   this" from "both of us changed this", and in the second case a note is
//   never silently overwritten: the older text is kept as a conflict copy.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PPSyncCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const SEP = '|';
  const FILE_V = 1;
  const TOMB_TTL = 90 * 24 * 60 * 60 * 1000; // how long a deletion is remembered
  const TOMB = 'x';                           // hash value of "deleted"

  // ------------------------------------------------------------------ hashing

  // JSON with sorted keys, so the same data hashes the same wherever it was built.
  function canon(v) {
    if (v === undefined) return 'null';
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) {
      let s = '[';
      for (let i = 0; i < v.length; i++) s += (i ? ',' : '') + canon(v[i]);
      return s + ']';
    }
    const keys = Object.keys(v).sort();
    let s = '{';
    let first = true;
    for (const k of keys) {
      if (v[k] === undefined) continue;
      s += (first ? '' : ',') + JSON.stringify(k) + ':' + canon(v[k]);
      first = false;
    }
    return s + '}';
  }

  // cyrb53: a fast 53-bit string hash. Not cryptographic, and it doesn't need to
  // be: it only has to tell two versions of one note apart.
  function hash53(str) {
    let h1 = 0xdeadbeef;
    let h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 'h' + (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  function hashOf(payload) { return hash53(canon(payload)); }

  // --------------------------------------------------------------------- keys

  function keyOf(kind, scope, id) { return kind + SEP + scope + SEP + id; }

  function parseKey(key) {
    const a = String(key).split(SEP);
    return { kind: a[0], scope: a[1], id: a.slice(2).join(SEP) };
  }

  // Which Drive file a record lives in. Notes get a file each (they are the big
  // ones and the ones two devices might touch at once); the small kinds share a
  // file per profile; the Fast Save log has its own; the Prompt Lab and the
  // profile list are shared by every profile.
  function fileFor(key) {
    const { kind, scope, id } = parseKey(key);
    switch (kind) {
      case 'note': return 'pp.n.' + scope + '.' + id + '.json';
      case 'fast': return 'pp.f.' + scope + '.json';
      case 'lab':
      case 'prof': return 'pp.g.json';
      default: return 'pp.w.' + scope + '.json';
    }
  }

  const BLOB_PREFIX = { i: 'pp.bi.', f: 'pp.bf.' };
  function blobFileName(dir, name) { return BLOB_PREFIX[dir] + name; }
  function parseBlobFile(fileName) {
    for (const dir of ['i', 'f']) {
      if (fileName.startsWith(BLOB_PREFIX[dir])) return { dir, name: fileName.slice(BLOB_PREFIX[dir].length) };
    }
    return null;
  }

  // ---------------------------------------------------------------- payloads

  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

  // Deep copy that leaves out runtime-only fields (anything starting with "_")
  // and anything that can't be written as JSON.
  function plain(o) {
    if (Array.isArray(o)) return o.map(plain);
    if (isObj(o)) {
      const r = {};
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (k[0] === '_' || v === undefined || typeof v === 'function') continue;
        r[k] = plain(v);
      }
      return r;
    }
    return o;
  }

  // A note is the one kind that is whitelisted rather than copied: a tab object
  // carries undo stacks, history snapshots, timers and sharing state that are
  // all per device.
  function normNote(t) {
    return {
      id: t.id,
      name: String(t.name || ''),
      custom: !!t.custom,
      content: String(t.content || ''),
      dir: t.dir || 'auto',
      align: t.align || 'auto',
      md: !!t.md,
      pinned: !!t.pinned,
      color: t.color || null,
      groupId: t.groupId || null,
      files: Array.isArray(t.files) ? plain(t.files) : []
    };
  }

  const NOTE_FIELDS = ['name', 'custom', 'content', 'dir', 'align', 'md', 'pinned', 'color', 'groupId', 'files'];

  // Whether a tab takes part in sync at all. A locked note is ciphertext that only
  // this install's vault can open, and a shared note already has its own live
  // channel; sending either through Drive would do harm and no good.
  function noteExclusion(t) {
    if (t.locked) return 'locked';
    if (t.shareId) return 'shared';
    return null;
  }

  function normGroup(g) {
    // `collapsed` is how this device happens to be showing the group.
    return { id: g.id, name: String(g.name || '') };
  }

  const NORMALIZERS = {
    group: normGroup,
    tpl: plain,
    block: plain,
    preset: plain,
    fast: plain,
    lab: plain,
    prof: (p) => ({ id: p.id, name: String(p.name || ''), color: p.color || null, createdAt: p.createdAt || 0 })
  };

  // ------------------------------------------------------------- blob refs

  const SAFE_NAME = /^[a-z0-9._-]+$/i;
  function safeBlobName(n) { return typeof n === 'string' && SAFE_NAME.test(n) && !n.includes('..'); }

  const PPIMG_RE = /ppimg:\/\/([a-zA-Z0-9._-]+)/g;

  // The image / media / attachment files a record points at. Notes embed them as
  // ppimg:// tokens; attachments are listed by stored name.
  function blobRefs(kind, p) {
    const out = [];
    const add = (dir, name) => { if (safeBlobName(name)) out.push({ dir, name }); };
    const scan = (s) => {
      if (typeof s !== 'string' || s.indexOf('ppimg://') < 0) return;
      let m;
      PPIMG_RE.lastIndex = 0;
      while ((m = PPIMG_RE.exec(s))) add('i', m[1]);
    };
    if (kind === 'note') {
      scan(p.content);
      (p.files || []).forEach((f) => f && add('f', f.storedName));
    } else if (kind === 'fast') {
      ['image', 'audio', 'video'].forEach((k) => add('i', p[k]));
      if (p.file && p.file.storedName) add('f', p.file.storedName);
      scan(p.text);
    } else if (kind === 'lab') {
      ['image', 'audio', 'video'].forEach((k) => add('i', p[k]));
      scan(p.prompt);
    } else if (kind === 'tpl') {
      scan(p.content);
    } else if (kind === 'block') {
      scan(p.body);
    }
    return out;
  }

  // ----------------------------------------------------------------- collect

  // Flatten the saved data (the shape main.js keeps in promptpad-data.json) into
  // records. `excluded` lists notes that must be left alone, with the reason.
  function collect(data) {
    const recs = new Map();
    const excluded = new Map();
    const add = (kind, scope, id, p, extra) => {
      const key = keyOf(kind, scope, id);
      recs.set(key, Object.assign({ key, kind, scope, id, p, h: hashOf(p) }, extra || {}));
    };
    if (!data) return { recs, excluded };

    const profiles = Array.isArray(data.profiles) ? data.profiles : [];
    const wsOf = (pid) => (pid === data.activeProfileId ? data.notes : (data.profileData || {})[pid]);

    profiles.forEach((pr) => { if (pr && pr.id) add('prof', '*', pr.id, NORMALIZERS.prof(pr)); });

    profiles.forEach((pr) => {
      if (!pr || !pr.id) return;
      const ws = wsOf(pr.id);
      if (!ws) return;
      const pid = pr.id;
      const synced = [];
      (Array.isArray(ws.tabs) ? ws.tabs : []).forEach((t) => {
        if (!t || !t.id) return;
        const why = noteExclusion(t);
        if (why) { excluded.set(keyOf('note', pid, t.id), why); return; }
        const p = normNote(t);
        const blank = !p.content.trim() && !p.custom && !p.files.length;
        add('note', pid, t.id, p, { blank });
        synced.push(t.id);
      });
      if (synced.length > 1) add('order', pid, 'tabs', { ids: synced });
      (ws.groups || []).forEach((g) => g && g.id && add('group', pid, g.id, normGroup(g)));
      (ws.templates || []).forEach((x) => x && x.id && add('tpl', pid, x.id, plain(x)));
      (Array.isArray(ws.blocks) ? ws.blocks : []).forEach((x) => x && x.id && add('block', pid, x.id, plain(x)));
      (ws.phPresets || []).forEach((x) => x && x.id && add('preset', pid, x.id, plain(x)));
      ((ws.fastSave && ws.fastSave.messages) || []).forEach((x) => x && x.id && add('fast', pid, x.id, plain(x)));
    });

    ((data.shared && data.shared.promptLab) || []).forEach((x) => x && x.id && add('lab', '*', x.id, plain(x)));
    return { recs, excluded };
  }

  // One record, read straight from a live workspace. The renderer uses this to
  // check that the note it is about to overwrite is still the one main saw.
  // `shared` is where the Prompt Lab lives (data.shared in main, state itself in
  // the renderer).
  function recordNow(ws, shared, key) {
    const { kind, scope, id } = parseKey(key);
    let p = null;
    let blank = false;
    if (kind === 'note') {
      const t = ((ws && ws.tabs) || []).find((x) => x && x.id === id);
      if (!t) return null;
      if (noteExclusion(t)) return { excluded: noteExclusion(t) };
      p = normNote(t);
      blank = !p.content.trim() && !p.custom && !p.files.length;
    } else if (kind === 'order') {
      const ids = ((ws && ws.tabs) || []).filter((t) => t && !noteExclusion(t)).map((t) => t.id);
      if (ids.length < 2) return null;
      p = { ids };
    } else {
      const list = kind === 'lab' ? (shared && shared.promptLab)
        : kind === 'group' ? (ws && ws.groups)
        : kind === 'tpl' ? (ws && ws.templates)
        : kind === 'block' ? (ws && ws.blocks)
        : kind === 'preset' ? (ws && ws.phPresets)
        : kind === 'fast' ? (ws && ws.fastSave && ws.fastSave.messages)
        : null;
      const item = Array.isArray(list) ? list.find((x) => x && x.id === id) : null;
      if (!item) return null;
      p = NORMALIZERS[kind](item);
    }
    void scope;
    return { p, h: hashOf(p), blank };
  }

  // ------------------------------------------------------------- apply an op

  // Insert into a list that is kept sorted by `ts`, falling back to appending
  // when the list isn't sorted that way.
  function insertByTs(list, item, newestFirst) {
    const ts = item.ts || 0;
    if (!list.length) { list.push(item); return; }
    for (let i = 0; i < list.length; i++) {
      const o = (list[i] && list[i].ts) || 0;
      if (newestFirst ? ts >= o : ts < o) { list.splice(i, 0, item); return; }
    }
    list.push(item);
  }

  function replaceIn(list, id, item) {
    const i = list.findIndex((x) => x && x.id === id);
    if (i >= 0) { list[i] = item; return false; }
    return true; // it is new
  }

  // The order the tabs should be in. Tabs that sync are rearranged among the
  // slots that synced tabs already occupy; a locked or shared tab keeps its place.
  function applyOrder(tabs, ids) {
    const slots = [];
    const pool = new Map();
    tabs.forEach((t, i) => { if (t && !noteExclusion(t)) { slots.push(i); pool.set(t.id, t); } });
    const ordered = [];
    ids.forEach((id) => { if (pool.has(id)) { ordered.push(pool.get(id)); pool.delete(id); } });
    pool.forEach((t) => ordered.push(t));
    const out = tabs.slice();
    slots.forEach((slot, n) => { out[slot] = ordered[n]; });
    return out;
  }

  // Apply one pulled op to a workspace in place. Returns true when something was
  // done, false when the op had to be refused. Locked and shared notes are never
  // touched, whatever the cloud says.
  function applyOp(ws, shared, op) {
    const { kind, id } = parseKey(op.key);
    const del = op.op === 'del';
    const p = op.rec && op.rec.p;
    switch (kind) {
      case 'note': {
        ws.tabs = Array.isArray(ws.tabs) ? ws.tabs : [];
        const i = ws.tabs.findIndex((t) => t && t.id === id);
        if (i >= 0 && noteExclusion(ws.tabs[i])) return false;
        if (del) { if (i < 0) return false; ws.tabs.splice(i, 1); return true; }
        if (!p) return false;
        if (i >= 0) {
          NOTE_FIELDS.forEach((f) => { ws.tabs[i][f] = p[f]; });
        } else {
          const t = { id };
          NOTE_FIELDS.forEach((f) => { t[f] = p[f]; });
          t.snapshots = [];
          ws.tabs.push(t);
        }
        return true;
      }
      case 'order': {
        if (del || !p || !Array.isArray(p.ids)) return false;
        ws.tabs = applyOrder(Array.isArray(ws.tabs) ? ws.tabs : [], p.ids);
        return true;
      }
      case 'group': {
        ws.groups = Array.isArray(ws.groups) ? ws.groups : [];
        if (del) {
          const n = ws.groups.length;
          ws.groups = ws.groups.filter((g) => g.id !== id);
          // A note must not point at a group that is gone.
          (ws.tabs || []).forEach((t) => { if (t && t.groupId === id) t.groupId = null; });
          return ws.groups.length !== n;
        }
        const i = ws.groups.findIndex((g) => g.id === id);
        if (i >= 0) ws.groups[i] = Object.assign({}, ws.groups[i], p);
        else ws.groups.push(Object.assign({ collapsed: false }, p));
        return true;
      }
      case 'tpl': case 'block': case 'preset': {
        const field = kind === 'tpl' ? 'templates' : kind === 'block' ? 'blocks' : 'phPresets';
        if (!Array.isArray(ws[field])) ws[field] = [];
        if (del) {
          const n = ws[field].length;
          ws[field] = ws[field].filter((x) => x.id !== id);
          return ws[field].length !== n;
        }
        if (replaceIn(ws[field], id, plain(p))) ws[field].push(plain(p));
        return true;
      }
      case 'fast': {
        if (!ws.fastSave || !Array.isArray(ws.fastSave.messages)) ws.fastSave = { messages: [] };
        const list = ws.fastSave.messages;
        if (del) {
          const i = list.findIndex((x) => x.id === id);
          if (i < 0) return false;
          list.splice(i, 1);
          return true;
        }
        if (replaceIn(list, id, plain(p))) {
          const i = list.findIndex((x) => x.id === id);
          if (i >= 0) list.splice(i, 1);
          insertByTs(list, plain(p), false); // the log runs oldest first
        }
        return true;
      }
      case 'lab': {
        if (!shared) return false;
        if (!Array.isArray(shared.promptLab)) shared.promptLab = [];
        const list = shared.promptLab;
        if (del) {
          const i = list.findIndex((x) => x.id === id);
          if (i < 0) return false;
          list.splice(i, 1);
          return true;
        }
        if (replaceIn(list, id, plain(p))) {
          const i = list.findIndex((x) => x.id === id);
          if (i >= 0) list.splice(i, 1);
          insertByTs(list, plain(p), true); // the library shows newest first
        }
        return true;
      }
      default:
        return false;
    }
  }

  // --------------------------------------------------------------- the files

  function parseFile(text) {
    let j;
    try { j = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return null; }
    if (!isObj(j) || !isObj(j.recs)) return null;
    const out = new Map();
    // Written by a newer PromptPad. Reading it as damaged would end with this
    // older one overwriting it, so the caller is told to stop instead.
    if (typeof j.v === 'number' && j.v > FILE_V) { out.newer = true; return out; }
    Object.keys(j.recs).forEach((key) => {
      const r = j.recs[key];
      if (!isObj(r) || typeof r.m !== 'number') return;
      if (r.x) out.set(key, { m: r.m, x: true, det: !!r.det, h: TOMB });
      else if (isObj(r.p)) out.set(key, { m: r.m, x: false, p: r.p, h: hashOf(r.p) });
    });
    return out;
  }

  // Serialise a map of records back into a file. Old tombstones are dropped here:
  // by then every device has long since seen them.
  function buildFile(recs, now) {
    const o = {};
    Array.from(recs.keys()).sort().forEach((key) => {
      const r = recs.get(key);
      if (r.x) {
        if (now - r.m > TOMB_TTL) return;
        o[key] = r.det ? { m: r.m, x: 1, det: 1 } : { m: r.m, x: 1 };
      } else {
        o[key] = { m: r.m, p: r.p };
      }
    });
    return JSON.stringify({ v: FILE_V, recs: o });
  }

  // ----------------------------------------------------------------- tracking

  // Bring the journal up to date with what is on this device now. A record whose
  // hash moved has been edited (stamp it), one that vanished has been deleted
  // (stamp a tombstone). Called a couple of seconds after the last save and again
  // at the start of every sync, so `m` is within seconds of the real edit.
  function track(journal, scan, now, held) {
    const J = journal.recs;
    scan.recs.forEach((r, key) => {
      const j = J[key];
      // A blank note nobody has typed in is not worth a record until it is.
      if (!j) { if (!r.blank) J[key] = { h: r.h, m: now }; }
      else if (j.h !== r.h) { j.h = r.h; j.m = now; }
    });
    Object.keys(J).forEach((key) => {
      if (scan.recs.has(key) || scan.excluded.has(key)) return;
      if (journal.detached && journal.detached[key]) return;
      if (held && held.has(key)) return;
      const j = J[key];
      if (j.h !== TOMB) { j.h = TOMB; j.m = now; }
    });
  }

  // ----------------------------------------------------------------- the plan

  const DEFAULT_BLOCK_NAMES = ['persona', 'json', 'rules', 'steps'];

  // Decide, record by record, what has to move. Pure: it reads the three views
  // (this device, the remote, the journal of what was agreed last time) and
  // returns work for the caller to do and a `settle` description for each item.
  //
  //   scan     collect() of the local data
  //   journal  { recs: { key: { h, m, b, rm } }, detached: { key: 1 } }
  //   remote   Map key -> { m, x, det, p?, h }   (p is present when the file was read)
  //   now      ms
  function plan(scan, journal, remote, now) {
    const J = journal.recs;
    const detached = journal.detached || (journal.detached = {});
    const items = [];
    const seen = new Set();
    const add = (key, act, extra) => { items.push(Object.assign({ key, act }, extra || {})); };

    const keys = new Set();
    scan.recs.forEach((_r, k) => keys.add(k));
    scan.excluded.forEach((_r, k) => keys.add(k));
    Object.keys(J).forEach((k) => keys.add(k));
    remote.forEach((_r, k) => keys.add(k));

    keys.forEach((key) => {
      if (seen.has(key)) return;
      seen.add(key);
      const L = scan.recs.get(key);
      const J0 = J[key];
      const R = remote.get(key);
      const base = J0 ? J0.b : undefined;
      const { kind } = parseKey(key);

      // ---- records that vanished from this device in bulk: nothing happens to
      //      them, here or in the cloud, until the user has said what it means
      if (scan.held && scan.held.has(key)) return;

      // ---- notes this device keeps to itself (locked, shared, or detached)
      const why = scan.excluded.get(key) || (detached[key] ? 'detached' : null);
      if (why) {
        if (why === 'detached') {
          if (R && !R.x) { delete detached[key]; } // it came back to life elsewhere: treat it normally
          else return;
        } else {
          // A note that was synced and has since been locked/shared: take it out
          // of the cloud, but tell the other devices to keep their copies.
          if (J0 && base && base !== TOMB && R && !R.x) {
            add(key, 'pushTomb', { rec: { m: now, x: true, det: true }, detach: true });
          }
          return;
        }
      }

      if (L && L.blank && !J0 && !(R && !R.x)) return; // an untouched blank note is not a note

      const Ltomb = !L && J0 && J0.h === TOMB;
      const Lm = J0 ? J0.m : now;

      // ---- nothing remote
      if (!R) {
        if (L) add(key, 'push', { L, rec: { m: Lm, p: L.p } });
        else if (Ltomb && base !== undefined && base !== TOMB) add(key, 'pushTomb', { rec: { m: Lm, x: true } });
        else if (Ltomb) add(key, 'forget');
        return;
      }

      // ---- remote says deleted
      if (R.x) {
        if (L) {
          const localChanged = base === undefined || L.h !== base;
          if (R.det && base !== TOMB) {
            // Another device locked or shared this note. Keep ours, stop syncing it.
            // (When the tombstone is our own - we took the note out of the cloud
            // ourselves and have since put it back - it is an ordinary deletion
            // that our newer copy outranks, handled below.)
            add(key, 'detachLocal');
          } else if (!localChanged) {
            add(key, 'pullDel', { R, expect: L.h });
          } else {
            // We edited it after we last saw it. An edit outranks a deletion.
            add(key, 'push', { L, rec: { m: Math.max(Lm, R.m + 1), p: L.p } });
          }
        } else if (Ltomb) {
          add(key, 'agreeDeleted', { R });
        } else {
          add(key, 'forget');
        }
        return;
      }

      // ---- remote is alive
      if (!L && !Ltomb) {
        add(key, 'pull', { R, expect: null });
        return;
      }
      if (Ltomb) {
        const remoteChanged = base === undefined || R.h !== base;
        if (!remoteChanged) add(key, 'pushTomb', { rec: { m: Lm, x: true } });
        else add(key, 'pull', { R, expect: null, resurrect: true }); // never throw away an edit we haven't seen
        return;
      }
      if (L.h === R.h) { add(key, 'equal', { L, R }); return; }

      const localChanged = base === undefined || L.h !== base;
      const remoteChanged = base === undefined || R.h !== base;
      if (localChanged && !remoteChanged) {
        add(key, 'push', { L, rec: { m: Lm, p: L.p } });
      } else if (!localChanged && remoteChanged) {
        add(key, 'pull', { R, expect: L.h });
      } else {
        // Both sides moved. The newer edit wins; for a note the other text is kept
        // as a copy so nothing anyone typed can vanish. Equal times are settled by
        // comparing hashes, so every device picks the same winner.
        const localWins = Lm !== R.m ? Lm > R.m : L.h > R.h;
        const copyWorthKeeping = kind === 'note' && (L.p.content !== R.p.content || L.p.name !== R.p.name);
        const extra = localWins
          ? { L, rec: { m: Math.max(Lm, R.m + 1), p: L.p }, conflict: true }
          : { R, expect: L.h, conflict: true };
        if (copyWorthKeeping) extra.copyOf = localWins ? R.p : L.p;
        add(key, localWins ? 'push' : 'pull', extra);
      }
    });

    return items;
  }

  // What a settled item does to the journal. `status` is how the caller got on:
  //   'done'     the op was carried out (pulled and applied / pushed and uploaded)
  //   'skipped'  it could not be applied just now; leave the journal alone
  function settle(journal, item, status, now) {
    if (status !== 'done') return;
    const J = journal.recs;
    const key = item.key;
    const j = J[key] || (J[key] = { h: TOMB, m: now });
    switch (item.act) {
      case 'equal':
        j.h = j.b = item.L.h; j.rm = item.R.m; break;
      case 'push':
        j.h = j.b = item.L.h; j.m = item.rec.m; j.rm = item.rec.m; break;
      case 'pushTomb':
        if (item.detach) { j.h = j.b = TOMB; j.det = true; j.m = item.rec.m; }
        else { j.h = j.b = TOMB; j.m = j.rm = item.rec.m; }
        break;
      case 'pull':
        j.h = j.b = item.R.h; j.m = j.rm = item.R.m; delete j.det; break;
      case 'pullDel':
      case 'agreeDeleted':
        j.h = j.b = TOMB; j.m = j.rm = item.R.m; break;
      case 'detachLocal':
        journal.detached[key] = 1; delete J[key]; break;
      case 'forget':
        delete J[key]; break;
      default: break;
    }
  }

  // Drop journal entries that only describe long-agreed deletions.
  function gcJournal(journal, now) {
    const J = journal.recs;
    Object.keys(J).forEach((key) => {
      const j = J[key];
      if (j.h === TOMB && j.b === TOMB && now - j.m > TOMB_TTL) delete J[key];
    });
  }

  // Many notes vanishing from this device at once usually means the data file was
  // lost or reset, not that the user deleted them. Returns the keys to hold back
  // (every kind, so a profile and what was in it stay together), or null.
  function massMissing(journal, scan) {
    const J = journal.recs;
    const det = journal.detached || {};
    let tracked = 0;
    let gone = 0;
    const keys = [];
    Object.keys(J).forEach((key) => {
      const j = J[key];
      if (j.b === undefined || j.b === TOMB || j.h === TOMB) return;   // never synced, or already deleted
      const isNote = parseKey(key).kind === 'note';
      if (isNote) tracked++;
      if (scan.recs.has(key) || scan.excluded.has(key) || det[key]) return;
      keys.push(key);
      if (isNote) gone++;
    });
    if (gone >= 5 && gone * 2 >= tracked) return { keys, notes: gone };
    return null;
  }

  // ------------------------------------------------------------ first contact

  // A profile that has never been used: nothing in it, apart from the blank note
  // and starter blocks a fresh install makes. When a brand-new device signs in
  // and the account already has profiles, this one is replaced rather than left
  // sitting next to the real ones.
  function isPristine(data) {
    if (!data || !Array.isArray(data.profiles) || data.profiles.length !== 1) return false;
    const ws = data.notes || {};
    const tabs = Array.isArray(ws.tabs) ? ws.tabs : [];
    if (tabs.length > 1) return false;
    if (tabs.length && ((tabs[0].content || '').trim() || tabs[0].custom || (tabs[0].files || []).length || tabs[0].locked)) return false;
    if ((ws.groups || []).length || (ws.templates || []).length || (ws.phPresets || []).length) return false;
    if (((ws.fastSave && ws.fastSave.messages) || []).length) return false;
    const blocks = Array.isArray(ws.blocks) ? ws.blocks : [];
    if (blocks.length > DEFAULT_BLOCK_NAMES.length) return false;
    if (!blocks.every((b) => DEFAULT_BLOCK_NAMES.indexOf(String(b.name)) >= 0)) return false;
    return true;
  }

  return {
    FILE_V, TOMB_TTL, TOMB,
    canon, hash53, hashOf,
    keyOf, parseKey, fileFor, blobFileName, parseBlobFile, safeBlobName,
    plain, normNote, noteExclusion, NOTE_FIELDS,
    blobRefs, collect, recordNow, applyOp, applyOrder,
    parseFile, buildFile, track, plan, settle, gcJournal, isPristine, massMissing
  };
});
