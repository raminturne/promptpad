// The sync engine: one cycle = look at this device, look at Drive, merge, and
// move whatever has to move in either direction.
//
// It owns no network code and no UI. `drive` is the Drive client, `host` is the
// app (data access, the renderer, the filesystem locations), so the whole thing
// runs unchanged against a pretend Drive in the tests.
//
// What keeps it safe:
//   * Local-first. The app never waits on this, and every failure is just "try
//     again later": the notes on this device are always complete on their own.
//   * Nothing is deleted on a guess. A deletion travels as an explicit tombstone;
//     a file that is missing or unreadable only ever causes a re-upload.
//   * Nothing is overwritten that was edited here since the last sync without a
//     copy being kept (see core.plan).
//   * Remote changes reach the open window through the renderer, which checks
//     each note is still exactly what main saw before it replaces it. A note you
//     are typing in is skipped and retried a few seconds later, so a keystroke is
//     never lost to a sync.
'use strict';

const fs = require('fs');
const path = require('path');
const core = require('../src/sync-core.js');

const JOURNAL_FILE = 'promptpad-sync.json';
const MAX_BLOB = 25 * 1024 * 1024;       // a single attachment bigger than this stays on its device
const BACKUP_EVERY = 6 * 60 * 60 * 1000; // keep a safety copy of the data before big merges, at most this often
const SAVE_DEBOUNCE = 6000;              // after the last save, wait this long before syncing
const SAVE_MAXWAIT = 45000;
const POLL_EVERY = 3 * 60 * 1000;
const PATCH_TIMEOUT = 20000;

const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', m4v: 'video/x-m4v',
  pdf: 'application/pdf', txt: 'text/plain', json: 'application/json'
};
const mimeOf = (name) => MIME[String(name).split('.').pop().toLowerCase()] || 'application/octet-stream';

async function pool(items, n, fn) {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const item = items[i++]; await fn(item); }
  });
  await Promise.all(workers);
}

function createEngine({ host, drive, dir, now = Date.now, log = () => {}, autoStart = true }) {
  const journalFile = path.join(dir, JOURNAL_FILE);
  let J = null;                 // the journal for the signed-in account
  let account = null;           // { sub, email }
  let running = false;
  let rerun = false;
  let saveTimer = null;
  let saveFirst = 0;
  let pollTimer = null;
  let retryTimer = null;
  let failures = 0;
  let reruns = 0;
  let aborted = false;          // stop() was called: let the cycle in flight wind down
  let journalDirty = false;
  const st = {
    state: 'off',               // off | idle | syncing | offline | error | auth
    lastSync: 0,
    lastError: '',
    last: { pulled: 0, pushed: 0, conflicts: 0, blobsUp: 0, blobsDown: 0 },
    tooLarge: 0
  };

  const emitStatus = () => host.emit('status', status());
  function status() {
    return Object.assign({}, st, {
      enabled: enabled(), media: mediaOn(),
      hold: J && J.hold ? { notes: J.hold.notes } : null
    });
  }
  const settings = () => (host.getData().settings || {});
  const enabled = () => settings().syncEnabled !== false;
  const mediaOn = () => settings().syncMedia !== false;

  // -------------------------------------------------------------- journal
  function fresh(sub) {
    return {
      v: 1, sub, deviceId: 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
      recs: {}, detached: {}, files: {}, blobHint: {}, blobFail: {}, blobSkip: {},
      lastSync: 0, lastBackup: 0, firstDone: false
    };
  }
  function loadJournal(sub) {
    let j = null;
    try { j = JSON.parse(fs.readFileSync(journalFile, 'utf8')); } catch (e) { j = null; }
    if (!j || j.v !== 1 || j.sub !== sub) {
      // A different account (or none yet): the old agreements mean nothing here.
      const keepDevice = j && j.deviceId;
      j = fresh(sub);
      if (keepDevice) j.deviceId = keepDevice;
    }
    ['recs', 'detached', 'files', 'blobHint', 'blobFail', 'blobSkip'].forEach((k) => { j[k] = j[k] || {}; });
    return j;
  }
  function saveJournal() {
    if (!J) return;
    journalDirty = false;
    const tmp = journalFile + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(J), 'utf8');
      fs.renameSync(tmp, journalFile);
    } catch (e) { log('could not save the sync journal', e); }
  }
  function dropJournal() {
    try { fs.unlinkSync(journalFile); } catch (e) { /* none */ }
  }

  // ------------------------------------------------------------- lifecycle
  async function start(acct) {
    while (running) await current;
    aborted = false;
    stopTimers();
    account = acct;
    J = loadJournal(acct.sub);
    failures = 0;
    st.state = 'idle';
    st.lastSync = J.lastSync || 0;
    st.lastError = '';
    emitStatus();
    if (autoStart) {
      schedule(2500);
      pollTimer = setInterval(() => { if (enabled()) request('poll'); }, POLL_EVERY);
    }
  }

  function stopTimers() {
    clearTimeout(saveTimer); saveTimer = null; saveFirst = 0;
    clearInterval(pollTimer); pollTimer = null;
    clearTimeout(retryTimer); retryTimer = null;
  }

  async function stop(wipe) {
    aborted = true;
    stopTimers();
    // The cycle in flight notices `aborted` at its next checkpoint; give it a moment.
    await Promise.race([current, new Promise((r) => setTimeout(r, 5000))]);
    if (J && !wipe) saveJournal();
    if (wipe) dropJournal();
    J = null;
    account = null;
    st.state = 'off';
    st.lastError = '';
    emitStatus();
  }

  function schedule(ms) {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => request('timer'), ms);
  }

  // A save landed. Wait for typing to pause, then sync; never wait forever.
  function noteSaved() {
    if (!J || !enabled()) return;
    const t = now();
    if (!saveFirst) saveFirst = t;
    clearTimeout(saveTimer);
    const wait = Math.min(SAVE_DEBOUNCE, Math.max(500, SAVE_MAXWAIT - (t - saveFirst)));
    saveTimer = setTimeout(() => { saveFirst = 0; request('save'); }, wait);
  }

  function request(reason) {
    if (!J || !enabled() || st.state === 'auth') return Promise.resolve(status());
    if (running) { rerun = true; return current; }
    return runCycle(reason);
  }

  // Manual: runs now and resolves with the result, ignoring the failure back-off.
  // If a cycle is already in flight it is let finish first, so the answer
  // reflects everything up to this click.
  async function syncNow() {
    if (!J) return status();
    if (st.state === 'auth') return status();
    clearTimeout(retryTimer);
    while (running) await current;
    return runCycle('manual');
  }

  // ----------------------------------------------------------------- cycle
  let current = Promise.resolve();
  function runCycle(reason) {
    current = doCycle(reason);
    return current;
  }

  async function doCycle(reason) {
    running = true;
    rerun = false;
    st.state = 'syncing';
    lastReason = reason;
    emitStatus();
    const summary = { pulled: 0, pushed: 0, conflicts: 0, blobsUp: 0, blobsDown: 0 };
    try {
      await cycle(summary);
      failures = 0;
      st.state = 'idle';
      st.lastError = '';
      st.lastSync = now();
      st.last = summary;
      J.lastSync = st.lastSync;
      J.firstDone = true;
    } catch (e) {
      const code = e && e.code;
      if (code === 'aborted') {
        // Signed out (or stopped) in the middle of a cycle: nothing went wrong.
        running = false;
        return status();
      }
      log('sync cycle failed', reason, e && e.message);
      if (code === 'auth') {
        st.state = 'auth';
        st.lastError = 'Sign in again to keep syncing';
      } else if (code === 'network') {
        st.state = 'offline';
        st.lastError = 'No connection to Google';
      } else {
        st.state = 'error';
        st.lastError = String((e && e.message) || e);
      }
      if (st.state !== 'auth') {
        failures++;
        const wait = Math.min(10 * 60 * 1000, 30 * 1000 * Math.pow(2, Math.min(failures - 1, 5)));
        schedule(wait);
      }
    } finally {
      running = false;
      if (J) saveJournal();
      emitStatus();
    }
    // Something could not be applied just now (usually: you are typing in that
    // very note). Try again shortly, backing off if it keeps happening so a long
    // typing session doesn't turn into a stream of requests.
    if (rerun && st.state === 'idle') {
      rerun = false;
      reruns++;
      setTimeout(() => request('rerun'), Math.min(40000, 3000 * Math.pow(2, Math.min(reruns - 1, 4))));
    } else if (st.state === 'idle') {
      reruns = 0;
    }
    return status();
  }

  let lastReason = '';
  const reason0 = () => lastReason;
  function checkpoint() {
    if (aborted || !J) { const e = new Error('stopped'); e.code = 'aborted'; throw e; }
  }
  async function cycle(summary) {
    const t = now();
    let data = host.getData();

    // 1. what changed on this device since last time
    let scan = core.collect(data);
    const held = holdSet(scan);
    scan.held = held;
    core.track(J, scan, t, held);

    // 2. what is on Drive
    const listed = await drive.list();
    checkpoint();
    const files = new Map();      // name -> [file...] for the JSON files
    const blobFiles = new Map();  // blob file name -> file
    listed.forEach((f) => {
      if (core.parseBlobFile(f.name)) { blobFiles.set(f.name, f); return; }
      if (!/^pp\..+\.json$/.test(f.name)) return;
      if (!files.has(f.name)) files.set(f.name, []);
      files.get(f.name).push(f);
    });

    const fstate = new Map();     // name -> { id, version, recs|null, dups, changed }
    files.forEach((arr, name) => {
      arr.sort((a, b) => (Number(b.version) - Number(a.version)) || String(b.modifiedTime).localeCompare(String(a.modifiedTime)));
      const f = arr[0];
      const k = J.files[name];
      const same = k && k.id === f.id && String(k.version) === String(f.version) && arr.length === 1;
      fstate.set(name, { id: f.id, version: String(f.version), recs: null, dups: arr.slice(1).map((x) => x.id), changed: !same });
    });
    // A file we know about that the listing lacks: Drive's listing can lag behind
    // a write by a few seconds, so ask for it by id before deciding it is gone.
    for (const name of Object.keys(J.files)) {
      if (fstate.has(name)) continue;
      const k = J.files[name];
      let m = null;
      try { m = await drive.meta(k.id); } catch (e) { if (e && e.status !== 404) throw e; }
      if (m) fstate.set(name, { id: k.id, version: String(m.version), recs: null, dups: [], changed: String(m.version) !== String(k.version) });
      else delete J.files[name];
    }

    const mergeUnion = (a, b) => b.forEach((r, key) => {
      const o = a.get(key);
      if (!o || r.m > o.m || (r.m === o.m && o.x && !r.x)) a.set(key, r);
    });
    const toRead = Array.from(fstate.entries()).filter(([, s]) => s.changed);
    await pool(toRead, 4, async ([name, s]) => {
      let recs = core.parseFile((await drive.download(s.id)).toString('utf8'));
      if (!recs) { log('remote file is unreadable, it will be rewritten', name); recs = new Map(); }
      for (const dupId of s.dups) {
        const extra = core.parseFile((await drive.download(dupId)).toString('utf8'));
        if (extra) mergeUnion(recs, extra);
      }
      s.recs = recs;
    });
    checkpoint();
    toRead.forEach(([name, s]) => {
      if (s.recs && s.recs.newer) {
        const e = new Error('A newer PromptPad wrote your synced files. Update PromptPad to keep syncing.');
        e.code = 'version';
        throw e;
      }
    });

    // 3. a brand-new device joins an account that already has profiles
    const remoteProfiles = [];
    fstate.forEach((s) => s.recs && s.recs.forEach((r, key) => {
      if (!r.x && core.parseKey(key).kind === 'prof') remoteProfiles.push(r.p);
    }));
    if (!J.firstDone && remoteProfiles.length && core.isPristine(data)) {
      await adoptProfiles(data, remoteProfiles);
      data = host.getData();
      scan = core.collect(data);
      Object.keys(J.recs).forEach((k) => delete J.recs[k]);
      core.track(J, scan, t);
      scan.held = null;
    }

    // 4. the remote picture: what was just read, plus what the journal says an
    //    unchanged file still holds
    const remote = new Map();
    fstate.forEach((s) => { if (s.recs) s.recs.forEach((r, key) => remote.set(key, r)); });
    Object.keys(J.recs).forEach((key) => {
      const j = J.recs[key];
      if (j.b === undefined) return;
      const s = fstate.get(core.fileFor(key));
      if (!s || s.recs) return;
      remote.set(key, { m: j.rm || 0, x: j.b === core.TOMB, det: !!j.det && j.b === core.TOMB, h: j.b });
    });

    // 5. decide
    const items = core.plan(scan, J, remote, t);
    if (process.env.PP_SYNC_DEBUG) {
      log('plan', reason0(), items.filter((i) => i.act !== 'equal').map((i) => i.act + ':' + i.key.slice(-6)).join(',') || '(nothing)',
        'local', scan.recs.size, 'remote', remote.size);
    }
    const settled = new Map();            // key -> 'done' | 'skipped'
    const unsettledFiles = new Set();
    const mark = (item, status) => {
      settled.set(item.key, status);
      core.settle(J, item, status, t);
      if (status !== 'done') unsettledFiles.add(core.fileFor(item.key));
    };

    items.filter((i) => ['equal', 'detachLocal', 'forget', 'agreeDeleted'].indexOf(i.act) >= 0)
      .forEach((i) => mark(i, 'done'));

    // 6. bring remote changes in
    checkpoint();
    const pulls = items.filter((i) => ['pull', 'pullDel'].indexOf(i.act) >= 0);
    const copies = [];                    // conflict copies to create locally
    if (pulls.length) {
      await maybeBackup(pulls);
      const results = await applyPulls(pulls);
      pulls.forEach((i) => {
        const r = results.get(i.key) || 'skipped';
        mark(i, r);
        if (r === 'done') {
          if (i.act === 'pull') summary.pulled++;
          if (i.copyOf) copies.push(i);
        }
      });
    }

    // 7. send local changes up
    checkpoint();
    const wrote = new Set();
    const pushes = items.filter((i) => i.act === 'push' || i.act === 'pushTomb');
    if (pushes.length) {
      const byFile = new Map();
      pushes.forEach((i) => {
        const name = core.fileFor(i.key);
        if (!byFile.has(name)) byFile.set(name, []);
        byFile.get(name).push(i);
      });
      await pool(Array.from(byFile.entries()), 4, async ([name, its]) => {
        const s = fstate.get(name);
        const res = await pushFile(name, its, s, t);
        its.forEach((i) => {
          mark(i, res.ok ? 'done' : 'skipped');
          if (res.ok) {
            if (i.act === 'push') summary.pushed++;
            if (i.copyOf) copies.push(i);
          }
        });
        if (res.ok) { J.files[name] = { id: res.id, version: String(res.version) }; wrote.add(name); }
      });
    }

    // 8. conflicts: keep the text that lost, as a note of its own
    if (copies.length) {
      const made = await makeCopies(copies, t);
      summary.conflicts = made;
      if (made) rerun = true;
    }

    // 8b. two files with one name (two devices made it at the same moment): keep
    //     the newest, rewritten with everything both held, and remove the rest
    for (const [name, s] of fstate) {
      if (!s.dups.length || !s.recs || unsettledFiles.has(name) || wrote.has(name)) continue;
      try {
        const res = await drive.update(s.id, core.buildFile(s.recs, t));
        for (const dupId of s.dups) { try { await drive.remove(dupId); } catch (e) { /* next time */ } }
        J.files[name] = { id: s.id, version: String(res.version) };
        wrote.add(name);
      } catch (e) {
        if (e && (e.code === 'auth' || e.code === 'network')) throw e;
        log('could not merge duplicate files', name, e && e.message);
      }
    }

    // 9. remember what version of each file we have seen. A file with anything
    //    unsettled in it is forgotten instead, so the next cycle reads it again.
    fstate.forEach((s, name) => {
      if (unsettledFiles.has(name)) { delete J.files[name]; return; }
      if (!wrote.has(name)) J.files[name] = { id: s.id, version: s.version };
    });
    if (unsettledFiles.size) rerun = true;

    // 10. attachments
    checkpoint();
    if (mediaOn()) await syncBlobs(blobFiles, summary);

    core.gcJournal(J, t);
  }

  // -------------------------------------------------- bulk disappearances
  // A pile of notes vanishing from this device in one go looks like a lost or
  // reset data file at least as often as it looks like a deliberate clean-up, and
  // sending that to the cloud as "delete them everywhere" cannot be taken back.
  // So the engine stops, tells the user, and acts on their answer.
  function holdSet(scan) {
    if (J.allowDelete) { J.allowDelete = false; J.hold = null; return null; }
    if (J.hold) {
      // Keep holding whatever is still missing; anything that came back is fine.
      const still = J.hold.keys.filter((k) => !scan.recs.has(k) && !scan.excluded.has(k));
      if (still.length) { J.hold.keys = still; J.hold.notes = Math.min(J.hold.notes, still.length); return new Set(still); }
      J.hold = null;
    }
    const m = core.massMissing(J, scan);
    if (!m) return null;
    J.hold = { keys: m.keys, notes: m.notes, at: now() };
    log('holding', m.notes, 'notes that vanished from this device');
    return new Set(m.keys);
  }

  // 'restore': fetch them again from the cloud. 'delete': they really were
  // deleted here; let that reach the cloud and the other devices.
  function resolveHold(choice) {
    if (!J || !J.hold) return status();
    if (choice === 'delete') J.allowDelete = true;
    else J.hold.keys.forEach((k) => { delete J.recs[k]; delete J.files[core.fileFor(k)]; }); // forgotten, and their files read afresh
    J.hold = null;
    saveJournal();
    emitStatus();
    request('hold');
    return status();
  }

  // ------------------------------------------------------------- applying
  async function adoptProfiles(data, profs) {
    profs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    data.profiles = profs.map((p) => ({ id: p.id, name: p.name, color: p.color, createdAt: p.createdAt }));
    data.profileData = {};
    profs.forEach((p) => { data.profileData[p.id] = host.emptyWorkspace(); });
    const first = profs[0].id;
    data.activeProfileId = first;
    data.notes = host.withShared(data, data.profileData[first]);
    delete data.profileData[first];
    host.commit(data);
    // The open window still shows the profile that was just replaced.
    try { await host.reloadAll(); } catch (e) { log('reload after adopting profiles failed', e); }
  }

  async function maybeBackup(pulls) {
    const destructive = pulls.some((i) => i.act !== 'pull' || i.expect);
    if (!destructive && J.firstDone) return;
    const many = pulls.filter((i) => i.act === 'pullDel').length >= 10;
    if (J.firstDone && !many && now() - (J.lastBackup || 0) < BACKUP_EVERY) return;
    try { host.backup('presync'); J.lastBackup = now(); } catch (e) { log('safety copy failed', e); }
  }

  const opOf = (i) => i.act === 'pull'
    ? { key: i.key, op: 'put', rec: { m: i.R.m, p: i.R.p }, expect: i.expect === undefined ? null : i.expect }
    : { key: i.key, op: 'del', expect: i.expect };

  // Apply pulled changes. Profiles and parked workspaces are in main's own hands;
  // the open workspace and the Prompt Lab are owned by the renderer, so those go
  // to it, and it answers which ones it could take.
  async function applyPulls(pulls) {
    const data = host.getData();
    const results = new Map();
    const ops = pulls.map(opOf);
    const active = data.activeProfileId;
    const kindOf = (o) => core.parseKey(o.key).kind;
    const scopeOf = (o) => core.parseKey(o.key).scope;

    const profPuts = ops.filter((o) => kindOf(o) === 'prof' && o.op === 'put');
    const profDels = ops.filter((o) => kindOf(o) === 'prof' && o.op === 'del');
    const viaRenderer = ops.filter((o) => kindOf(o) !== 'prof' && (kindOf(o) === 'lab' || scopeOf(o) === active));
    const direct = ops.filter((o) => kindOf(o) !== 'prof' && kindOf(o) !== 'lab' && scopeOf(o) !== active);

    let profilesChanged = false;
    let dirty = false;
    profPuts.forEach((o) => { const r = applyProfile(data, o); results.set(o.key, r); if (r === 'done') { profilesChanged = true; dirty = true; } });
    direct.forEach((o) => { const r = applyDirect(data, o); results.set(o.key, r); if (r === 'done') dirty = true; });
    if (dirty) host.commit(data);

    if (viaRenderer.length) {
      const order = (o) => (kindOf(o) === 'order' ? 1 : 0);          // order last, so it sees every note
      viaRenderer.sort((a, b) => order(a) - order(b));
      let res;
      try { res = await host.applyActive({ scope: active, ops: viaRenderer }); } catch (e) { res = null; }
      const applied = new Set((res && res.applied) || []);
      viaRenderer.forEach((o) => results.set(o.key, applied.has(o.key) ? 'done' : 'skipped'));
      mirror(data, viaRenderer.filter((o) => applied.has(o.key)));
    }

    // Deleting a profile is the last thing done, once its notes are gone.
    profDels.forEach((o) => {
      const r = applyProfile(data, o);
      results.set(o.key, r);
      if (r === 'done') { profilesChanged = true; dirty = true; }
    });
    if (profDels.length && dirty) host.commit(data);
    if (profilesChanged) host.emit('profiles', null);
    return results;
  }

  // The renderer saves what it applied a moment later (a 350 ms debounce). Until
  // that save lands, main's copy of the data would not have these records, and a
  // sync starting in that window would read them as deleted. So main applies the
  // very same ops to its own copy right away; the renderer's save then arrives
  // with identical content.
  function mirror(data, ops) {
    if (!ops.length) return;
    ops.forEach((o) => { try { core.applyOp(data.notes, data.shared, o); } catch (e) { log('mirror failed', o.key, e && e.message); } });
    host.commit(data);
  }

  function applyProfile(data, op) {
    const { id } = core.parseKey(op.key);
    const idx = data.profiles.findIndex((p) => p.id === id);
    if (op.op === 'put') {
      const p = op.rec.p;
      if (idx < 0) {
        data.profiles.push({ id, name: p.name, color: p.color, createdAt: p.createdAt });
        data.profileData[id] = host.emptyWorkspace();
      } else {
        data.profiles[idx].name = p.name;
        data.profiles[idx].color = p.color;
      }
      return 'done';
    }
    if (idx < 0) return 'done';
    if (id === data.activeProfileId || data.profiles.length <= 1) return 'skipped';
    const ws = data.profileData[id] || {};
    const hasContent = (ws.tabs || []).some((t) => t.content || t.custom || t.locked || (t.files || []).length) ||
      (ws.groups || []).length || (ws.templates || []).length;
    if (hasContent) return 'skipped';
    data.profiles.splice(idx, 1);
    delete data.profileData[id];
    return 'done';
  }

  function applyDirect(data, op) {
    const { scope } = core.parseKey(op.key);
    const ws = data.profileData && data.profileData[scope];
    if (!ws) return 'skipped';
    const cur = core.recordNow(ws, data.shared, op.key);
    if (cur && cur.excluded) return 'skipped';
    const have = cur && cur.p ? cur.h : null;
    if (op.op === 'del' && have === null) return 'done';
    if ((op.expect === undefined ? null : op.expect) !== have) return 'skipped';
    return core.applyOp(ws, data.shared, op) ? 'done' : 'skipped';
  }

  // The text that lost a conflict becomes a note of its own, next to the winner.
  async function makeCopies(items, t) {
    const data = host.getData();
    const suffix = settings().language === 'fa' ? ' (نسخه‌ی تداخل)' : ' (conflict copy)';
    const ops = [];
    items.forEach((i) => {
      const { scope } = core.parseKey(i.key);
      const id = 't' + (t + ops.length).toString(36) + Math.random().toString(36).slice(2, 6);
      const src = i.copyOf;
      const label = (src.name || String(src.content || '').split('\n')[0] || 'Note').slice(0, 40);
      const p = core.normNote(Object.assign({}, src, { id, name: label + suffix, custom: true, pinned: false }));
      ops.push({ key: core.keyOf('note', scope, id), op: 'put', rec: { m: t, p }, expect: null });
    });
    const active = data.activeProfileId;
    const mine = ops.filter((o) => core.parseKey(o.key).scope === active);
    const others = ops.filter((o) => core.parseKey(o.key).scope !== active);
    let made = 0;
    others.forEach((o) => { if (applyDirect(data, o) === 'done') made++; });
    if (others.length) host.commit(data);
    if (mine.length) {
      let res = null;
      try { res = await host.applyActive({ scope: active, ops: mine }); } catch (e) { /* the text that lost is still in the cloud file's history */ }
      const applied = new Set((res && res.applied) || []);
      mirror(data, mine.filter((o) => applied.has(o.key)));
      made += applied.size;
    }
    if (made) host.emit('conflict', { count: made });
    return made;
  }

  // -------------------------------------------------------------- pushing
  async function pushFile(name, its, s, t) {
    try {
      // A note has a file to itself, so there is nothing else in it to preserve.
      let base;
      if (s && s.recs) base = new Map(s.recs);
      else if (s && name.indexOf('pp.n.') !== 0) base = core.parseFile((await drive.download(s.id)).toString('utf8')) || new Map();
      else base = new Map();
      its.forEach((i) => {
        base.set(i.key, i.rec.x
          ? (i.rec.det ? { m: i.rec.m, x: true, det: true } : { m: i.rec.m, x: true })
          : { m: i.rec.m, x: false, p: i.rec.p });
      });
      const text = core.buildFile(base, t);
      let res;
      if (s) {
        // Drive has no compare-and-swap; asking right before the write is the next best
        // thing. A write that still slips through is repaired by the next cycle.
        const m = await drive.meta(s.id);
        if (String(m.version) !== String(s.version)) return { ok: false, stale: true };
        try { res = await drive.update(s.id, text); }
        catch (e) { if (e && e.status === 404) res = await drive.create(name, text); else throw e; }
      } else {
        res = await drive.create(name, text);
      }
      if (s) for (const dupId of s.dups) { try { await drive.remove(dupId); } catch (e) { /* later */ } }
      return { ok: true, id: res.id, version: res.version };
    } catch (e) {
      if (e && (e.code === 'auth' || e.code === 'network')) throw e;
      log('could not write', name, e && e.message);
      return { ok: false, error: e };
    }
  }

  // ---------------------------------------------------------- attachments
  async function syncBlobs(blobFiles, summary) {
    const data = host.getData();
    const scan = core.collect(data);
    const refs = new Map();
    scan.recs.forEach((r) => core.blobRefs(r.kind, r.p).forEach((b) => refs.set(core.blobFileName(b.dir, b.name), b)));

    const ups = [];
    const downs = [];
    let tooLarge = 0;
    const t = now();
    refs.forEach((b, fname) => {
      const dirPath = host.blobDir(b.dir);
      if (!dirPath) return;
      const local = path.join(dirPath, b.name);
      let size = -1;
      try { size = fs.statSync(local).size; } catch (e) { size = -1; }
      const remote = blobFiles.get(fname);
      const failed = J.blobFail[fname];
      if (failed && failed.n >= 3 && t - failed.at < 60 * 60 * 1000) return;
      const hint = J.blobHint[fname];
      if (size >= 0 && !remote) {
        if (size > MAX_BLOB) { tooLarge++; return; }
        if (hint && t - hint.at < 10 * 60 * 1000) return; // uploaded a moment ago; the listing hasn't caught up
        ups.push({ fname, local, size });
      } else if (size < 0 && remote) {
        downs.push({ fname, id: remote.id, local, size: Number(remote.size || 0) });
      }
    });
    st.tooLarge = tooLarge;

    const fail = (fname, e) => {
      const f = J.blobFail[fname] || { n: 0, at: 0 };
      J.blobFail[fname] = { n: f.n + 1, at: now() };
      log('attachment failed', fname, e && e.message);
      if (e && (e.code === 'auth' || e.code === 'network')) throw e;
    };
    await pool(ups, 3, async (u) => {
      try {
        const res = await drive.create(u.fname, fs.readFileSync(u.local), mimeOf(u.fname));
        J.blobHint[u.fname] = { id: res.id, at: now() };
        delete J.blobFail[u.fname];
        summary.blobsUp++;
      } catch (e) { fail(u.fname, e); }
    });
    const got = [];
    await pool(downs, 3, async (d) => {
      try {
        const buf = await drive.download(d.id);
        fs.mkdirSync(path.dirname(d.local), { recursive: true });
        const tmp = d.local + '.part';
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, d.local);
        delete J.blobFail[d.fname];
        summary.blobsDown++;
        got.push(core.parseBlobFile(d.fname).name);
      } catch (e) { fail(d.fname, e); }
    });
    if (got.length) host.emit('blobs', got);
  }

  // --------------------------------------------------------- housekeeping
  async function deleteCloud() {
    if (!J) return { ok: false };
    while (running) await current;
    const listed = await drive.list();
    let n = 0;
    await pool(listed.filter((f) => /^pp\./.test(f.name)), 4, async (f) => {
      try { await drive.remove(f.id); n++; } catch (e) { if (e && e.status !== 404) throw e; }
    });
    // Forget everything agreed with the cloud: the next sync starts clean and
    // uploads what is on this device.
    J.recs = {}; J.detached = {}; J.files = {}; J.blobHint = {}; J.blobFail = {}; J.blobSkip = {};
    J.firstDone = false;
    saveJournal();
    return { ok: true, removed: n };
  }

  // After "Import backup" replaced everything: do not read what is missing as
  // deleted. Forget the agreements and let the next sync be a plain merge.
  function resetBase() {
    if (!J) return;
    J.recs = {}; J.detached = {}; J.files = {}; J.firstDone = false;
    saveJournal();
  }

  // The renderer writes the app's data on its own schedule; stamp edit times soon.
  function flushTrack() {
    if (!J) return;
    try { core.track(J, core.collect(host.getData()), now()); journalDirty = true; } catch (e) { log('track failed', e); }
    if (journalDirty) saveJournal();
  }

  return { start, stop, status, syncNow, request, noteSaved, deleteCloud, resetBase, resolveHold, flushTrack, signedIn: () => !!J };
}

module.exports = { createEngine, MAX_BLOB, JOURNAL_FILE };
