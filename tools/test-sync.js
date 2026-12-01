// Tests for the sync core and engine, run in plain Node:
//
//   node tools/test-sync.js
//
// Two "devices" share one pretend Google Drive. Each has its own data, journal
// and attachment folders, and a pretend renderer that applies patches the way
// the real one does (including refusing a note that changed under it). Every
// scenario ends by checking that both devices hold the same thing.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const core = require('../src/sync-core.js');
const { createEngine } = require('../cloud/engine.js');

let passed = 0;
let failed = 0;
const pending = [];
function test(name, fn) { pending.push({ name, fn }); }

// ------------------------------------------------------------ fake Drive
class FakeDrive {
  constructor() { this.files = new Map(); this.seq = 1; this.calls = 0; this.lag = false; this.hidden = new Set(); }
  _api() {
    const self = this;
    return {
      async list() {
        self.calls++;
        return Array.from(self.files.values())
          .filter((f) => !self.hidden.has(f.id))
          .map((f) => ({ id: f.id, name: f.name, version: String(f.version), modifiedTime: new Date(f.mt).toISOString(), size: String(f.data.length) }));
      },
      async meta(id) {
        self.calls++;
        const f = self.files.get(id);
        if (!f) { const e = new Error('nf'); e.status = 404; throw e; }
        return { id: f.id, name: f.name, version: String(f.version), size: String(f.data.length) };
      },
      async download(id) {
        self.calls++;
        const f = self.files.get(id);
        if (!f) { const e = new Error('nf'); e.status = 404; throw e; }
        return Buffer.from(f.data);
      },
      async create(name, data) {
        self.calls++;
        const f = { id: 'F' + self.seq++, name, version: 1, mt: Date.now(), data: Buffer.from(Buffer.isBuffer(data) ? data : String(data)) };
        self.files.set(f.id, f);
        if (self.lag) self.hidden.add(f.id);
        return { id: f.id, version: String(f.version) };
      },
      async update(id, data) {
        self.calls++;
        const f = self.files.get(id);
        if (!f) { const e = new Error('nf'); e.status = 404; throw e; }
        f.data = Buffer.from(Buffer.isBuffer(data) ? data : String(data));
        f.version += 1; f.mt = Date.now();
        return { id: f.id, version: String(f.version) };
      },
      async remove(id) { self.calls++; self.files.delete(id); }
    };
  }
  names() { return Array.from(this.files.values()).map((f) => f.name).sort(); }
  read(name) { const f = Array.from(this.files.values()).find((x) => x.name === name); return f ? JSON.parse(f.data.toString('utf8')) : null; }
}

// ------------------------------------------------------------ fake device
function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

function emptyWs() {
  return { tabs: [], activeId: null, seq: 1, templates: [], groups: [], phValues: {}, fastSave: { messages: [] }, aiChat: { messages: [] } };
}

let uidN = 0;
const uid = (p) => (p || 't') + (++uidN).toString(36) + Math.random().toString(36).slice(2, 5);

class Device {
  constructor(name, drive, opts = {}) {
    this.name = name;
    this.dir = tmp('pp-sync-' + name + '-');
    this.images = path.join(this.dir, 'images');
    this.files = path.join(this.dir, 'files');
    fs.mkdirSync(this.images); fs.mkdirSync(this.files);
    const pid = uid('p_');
    this.data = {
      profiles: [{ id: pid, name: 'Profile 1', color: '#5290e0', createdAt: 1 }],
      activeProfileId: pid, profileData: {},
      shared: { promptLab: [] },
      notes: Object.assign(emptyWs(), { promptLab: [], blocks: null }),
      settings: { language: 'en' }
    };
    this.rendererReady = true;
    this.rendererBusy = new Set();       // note ids the user is "typing in"
    this.events = [];
    this.backups = 0;
    const self = this;
    this.host = {
      getData: () => self.data,
      commit: () => true,
      emptyWorkspace: emptyWs,
      withShared: (data, ws) => Object.assign({}, ws || emptyWs(), { promptLab: (data.shared && data.shared.promptLab) || [] }),
      blobDir: (d) => (d === 'i' ? self.images : self.files),
      emit: (ev, payload) => { self.events.push([ev, payload]); },
      backup: () => { self.backups++; },
      reloadAll: async () => { self.events.push(['reload']); },
      // The renderer's job: check each op's `expect`, refuse what changed under
      // it, apply the rest with the shared applyOp.
      applyActive: async (patch) => {
        if (!self.rendererReady) return { applied: [], skipped: patch.ops.map((o) => o.key) };
        const applied = [];
        const skipped = [];
        // With deferSave the "renderer" works on its own copy and only writes it
        // back when flushRenderer() is called, like the real 350 ms debounced save.
        if (opts.deferSave && !self.rstate) self.rstate = JSON.parse(JSON.stringify({ notes: self.data.notes, shared: self.data.shared }));
        const ws = opts.deferSave ? self.rstate.notes : self.data.notes;
        const shared = opts.deferSave ? self.rstate.shared : self.data.shared;
        patch.ops.forEach((o) => {
          const { kind, id } = core.parseKey(o.key);
          if (kind === 'note' && self.rendererBusy.has(id)) { skipped.push(o.key); return; }
          const cur = core.recordNow(ws, shared, o.key);
          if (cur && cur.excluded) { skipped.push(o.key); return; }
          const have = cur && cur.p ? cur.h : null;
          if (o.op === 'del' && have === null) { applied.push(o.key); return; }
          if ((o.expect === undefined ? null : o.expect) !== have) { skipped.push(o.key); return; }
          if (core.applyOp(ws, shared, o)) applied.push(o.key); else skipped.push(o.key);
        });
        return { applied, skipped };
      }
    };
    this.drive = opts.drive || drive._api();
    this.engine = createEngine({ host: this.host, drive: this.drive, dir: this.dir, autoStart: false, log: () => {} });
    this.engine.start({ sub: 'user-1', email: 'u@example.com' });
  }
  // the renderer's debounced save finally landing in main
  flushRenderer() { if (this.rstate) { this.data.notes = this.rstate.notes; this.data.shared = this.rstate.shared; this.rstate = null; } }
  get ws() { return this.data.notes; }
  get pid() { return this.data.activeProfileId; }
  note(id) { return this.ws.tabs.find((t) => t.id === id); }
  addNote(content, extra) {
    const t = Object.assign({ id: uid('t'), name: '', custom: false, content, dir: 'auto', align: 'auto', color: null, md: false }, extra || {});
    this.ws.tabs.push(t);
    return t;
  }
  texts() { return this.ws.tabs.map((t) => t.content).sort(); }
  async sync() { const s = await this.engine.syncNow(); if (s.state !== 'idle') throw new Error('sync ended ' + s.state + ': ' + s.lastError); return s; }
  // run until both sides are quiet
  static async settle(devs, rounds = 4) { for (let i = 0; i < rounds; i++) for (const d of devs) await d.sync(); }
}

// Wait helper so edit timestamps differ between steps
const tick = () => new Promise((r) => setTimeout(r, 3));

// ============================================================ core
test('canon + hash are stable and key-order independent', () => {
  assert.strictEqual(core.hashOf({ a: 1, b: [1, 2] }), core.hashOf({ b: [1, 2], a: 1 }));
  assert.notStrictEqual(core.hashOf({ a: 1 }), core.hashOf({ a: 2 }));
  assert.notStrictEqual(core.hashOf({ a: 'x' }), core.hashOf({ a: 'y' }));
  assert.strictEqual(core.hashOf({ a: undefined, b: 1 }), core.hashOf({ b: 1 }));
});

test('normNote leaves out locked/undo/snapshot fields and is idempotent', () => {
  const t = { id: 'a', name: 'n', content: 'x', undoStack: ['q'], snapshots: [{}], shareId: undefined, _encOf: 'z', files: [{ storedName: 's.png' }] };
  const p = core.normNote(t);
  assert.deepStrictEqual(Object.keys(p).sort(), ['align', 'color', 'content', 'custom', 'dir', 'files', 'groupId', 'id', 'md', 'name', 'pinned']);
  assert.strictEqual(core.hashOf(core.normNote(p)), core.hashOf(p));
});

test('collect: excludes locked and shared notes, skips order for one tab', () => {
  const d = new Device('c', new FakeDrive());
  d.addNote('plain'); d.addNote('secret', { locked: true, enc: { iv: '', ct: '' } }); d.addNote('sh', { shareId: 'S' });
  const { recs, excluded } = core.collect(d.data);
  const kinds = Array.from(recs.values()).map((r) => r.kind);
  assert.strictEqual(kinds.filter((k) => k === 'note').length, 1);
  assert.strictEqual(excluded.size, 2);
  assert.ok(!kinds.includes('order'));
});

test('applyOrder keeps excluded tabs in their slots', () => {
  const a = { id: 'a' }, b = { id: 'b' }, l = { id: 'l', locked: true }, c = { id: 'c' };
  const out = core.applyOrder([a, l, b, c], ['c', 'a', 'b']);
  assert.deepStrictEqual(out.map((t) => t.id), ['c', 'l', 'a', 'b']);
});

test('blobRefs finds ppimg tokens and attachments', () => {
  const refs = core.blobRefs('note', { content: 'x ![img](ppimg://iabc.png|200) y ![video](ppimg://v1.mp4)', files: [{ storedName: 'f1.pdf' }] });
  assert.deepStrictEqual(refs.map((r) => r.dir + ':' + r.name).sort(), ['f:f1.pdf', 'i:iabc.png', 'i:v1.mp4']);
  assert.deepStrictEqual(core.blobRefs('note', { content: '![img](ppimg://../etc/passwd)' }).length, 0);
});

// ============================================================ engine
test('first sync uploads; second device pulls everything', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  const n1 = A.addNote('hello world', { name: 'Hello', custom: true });
  A.addNote('second note');
  A.ws.templates.push({ id: 'tp1', name: 'T', content: 'body' });
  A.ws.groups.push({ id: 'g1', name: 'Work', collapsed: true });
  n1.groupId = 'g1';
  A.data.shared.promptLab.push({ id: 'l1', ts: 5, title: 'Lab', prompt: 'p', category: 'image' });
  await A.sync();
  assert.ok(drive.names().some((n) => n.startsWith('pp.n.')));
  assert.ok(drive.names().includes('pp.g.json'));

  const B = new Device('B', drive);
  await B.sync();
  assert.deepStrictEqual(B.texts().filter(Boolean), ['hello world', 'second note']);
  assert.strictEqual(B.ws.templates.length, 1);
  assert.strictEqual(B.ws.groups[0].name, 'Work');
  assert.strictEqual(B.ws.groups[0].collapsed, false, 'collapsed is per device');
  assert.strictEqual(B.data.shared.promptLab.length, 1);
  assert.strictEqual(B.note(n1.id).groupId, 'g1');
});

test('a pristine new device adopts the account profiles instead of keeping an empty one', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.data.profiles[0].name = 'Work';
  A.addNote('work stuff');
  await A.sync();
  const B = new Device('B', drive);
  B.addNote('');                            // the blank note a fresh install has
  B.ws.blocks = [{ id: 'bx', name: 'persona', body: 'x' }];
  await B.sync();
  assert.strictEqual(B.data.profiles.length, 1);
  assert.strictEqual(B.data.profiles[0].name, 'Work');
  assert.strictEqual(B.data.activeProfileId, A.pid);
  assert.deepStrictEqual(B.texts().filter(Boolean), ['work stuff']);
  assert.ok(B.events.some((e) => e[0] === 'reload'));
});

test('edits flow both ways and converge', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('v1');
  await Device.settle([A, B]);
  assert.strictEqual(B.note(n.id).content, 'v1');
  await tick();
  B.note(n.id).content = 'v2 from B';
  await Device.settle([B, A]);
  assert.strictEqual(A.note(n.id).content, 'v2 from B');
  await tick();
  A.note(n.id).content = 'v3 from A'; A.note(n.id).color = '#e05252';
  await Device.settle([A, B]);
  assert.strictEqual(B.note(n.id).content, 'v3 from A');
  assert.strictEqual(B.note(n.id).color, '#e05252');
});

test('deleting a note on one device deletes it on the other, and it stays deleted', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('doomed'); A.addNote('keeper');
  await Device.settle([A, B]);
  assert.ok(B.note(n.id));
  A.ws.tabs = A.ws.tabs.filter((t) => t.id !== n.id);
  await Device.settle([A, B]);
  assert.strictEqual(B.note(n.id), undefined);
  await Device.settle([A, B]);
  assert.strictEqual(A.note(n.id), undefined);
  assert.strictEqual(B.note(n.id), undefined);
  assert.strictEqual(B.ws.tabs.length, 1);
  const rec = drive.read('pp.n.' + A.pid + '.' + n.id + '.json').recs['note|' + A.pid + '|' + n.id];
  assert.ok(rec.x, 'a tombstone is kept so the note cannot come back');
});

test('both edit the same note: newer wins, older text is kept as a conflict copy', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('base text', { name: 'Doc', custom: true });
  await Device.settle([A, B]);
  A.note(n.id).content = 'edit made on A';
  A.engine.flushTrack();
  await tick(); await tick();
  B.note(n.id).content = 'edit made on B (later)';
  await A.sync();              // A uploads first
  await Device.settle([B, A, B, A]);
  assert.strictEqual(A.note(n.id).content, 'edit made on B (later)');
  assert.strictEqual(B.note(n.id).content, 'edit made on B (later)');
  const copies = A.ws.tabs.filter((t) => /conflict copy/.test(t.name));
  assert.strictEqual(copies.length, 1, 'one conflict copy on A');
  assert.strictEqual(copies[0].content, 'edit made on A');
  assert.strictEqual(B.ws.tabs.filter((t) => /conflict copy/.test(t.name)).length, 1, 'and B receives that same copy');
  assert.deepStrictEqual(A.texts(), B.texts());
});

test('a pull into a note that changed under the renderer is skipped, then applied later', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('one');
  await Device.settle([A, B]);
  await tick();
  A.note(n.id).content = 'from A';
  await A.sync();
  B.rendererBusy.add(n.id);                  // B's user is typing in that note
  await B.sync();
  assert.strictEqual(B.note(n.id).content, 'one', 'not overwritten while it is being typed in');
  B.rendererBusy.delete(n.id);
  await B.sync();
  assert.strictEqual(B.note(n.id).content, 'from A', 'picked up once it is quiet');
});

test('a note deleted remotely but edited here is kept (edit beats delete)', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('shared');
  await Device.settle([A, B]);
  A.ws.tabs = A.ws.tabs.filter((t) => t.id !== n.id);
  await A.sync();                            // tombstone is in the cloud
  B.note(n.id).content = 'B kept working on it';
  await Device.settle([B, A]);
  assert.strictEqual(B.note(n.id).content, 'B kept working on it');
  assert.strictEqual(A.note(n.id).content, 'B kept working on it', 'and it comes back on A');
});

test('a note deleted here but edited remotely comes back instead of losing the edit', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('shared');
  await Device.settle([A, B]);
  await tick();
  B.note(n.id).content = 'B edit';
  await B.sync();
  A.ws.tabs = A.ws.tabs.filter((t) => t.id !== n.id);   // A deletes without having seen B's edit
  await Device.settle([A, B]);
  assert.strictEqual(A.note(n.id) && A.note(n.id).content, 'B edit');
  assert.strictEqual(B.note(n.id).content, 'B edit');
});

test('locked and shared notes are never uploaded, and a remote copy never overwrites them', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const lockedId = uid('t');
  A.addNote('visible');
  A.ws.tabs.push({ id: lockedId, name: 'Vault', custom: true, content: '', locked: true, enc: { iv: 'i', ct: 'c' }, dir: 'auto', align: 'auto' });
  await A.sync();
  assert.ok(!JSON.stringify(drive.names()).includes(lockedId));
  // B has a *different* note that happens to carry the same id and is locked there
  B.ws.tabs.push({ id: lockedId, name: 'B vault', custom: true, content: '', locked: true, enc: { iv: 'z', ct: 'z' } });
  await Device.settle([B, A]);
  assert.strictEqual(B.note(lockedId).enc.ct, 'z');
});

test('locking a note that was synced pulls it out of the cloud but keeps other devices copies', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('sensitive thing');
  await Device.settle([A, B]);
  assert.ok(B.note(n.id));
  A.note(n.id).locked = true; A.note(n.id).enc = { iv: 'i', ct: 'c' }; A.note(n.id).content = '';
  await Device.settle([A, B, A, B]);
  const rec = drive.read('pp.n.' + A.pid + '.' + n.id + '.json').recs['note|' + A.pid + '|' + n.id];
  assert.ok(rec.x && rec.det, 'the cloud copy is withdrawn');
  assert.strictEqual(B.note(n.id).content, 'sensitive thing', 'B keeps its copy');
  B.note(n.id).content = 'B edits it afterwards';
  await Device.settle([B, A, B]);
  const rec2 = drive.read('pp.n.' + A.pid + '.' + n.id + '.json').recs['note|' + A.pid + '|' + n.id];
  assert.ok(rec2.x, 'a detached note does not go back up');
});

test('unlocking it again brings it back', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('was synced');
  await Device.settle([A, B]);
  A.note(n.id).locked = true; A.note(n.id).enc = { iv: 'i', ct: 'c' }; A.note(n.id).content = '';
  await Device.settle([A, B]);
  await tick();
  A.note(n.id).locked = false; delete A.note(n.id).enc; A.note(n.id).content = 'was synced, edited after unlocking';
  await Device.settle([A, B, A, B]);
  const rec = drive.read('pp.n.' + A.pid + '.' + n.id + '.json').recs['note|' + A.pid + '|' + n.id];
  assert.ok(!rec.x);
  assert.strictEqual(B.note(n.id).content, 'was synced, edited after unlocking');
});

test('an untouched blank note is not synced; a typed one is', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  const blank = A.addNote('');
  await A.sync();
  assert.ok(!drive.names().some((n) => n.includes(blank.id)));
  blank.content = 'now typed';
  await A.sync();
  assert.ok(drive.names().some((n) => n.includes(blank.id)));
});

test('profiles: a new profile and its notes reach a device with parked profiles', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  A.addNote('main note');
  await Device.settle([A, B]);
  // A makes a second profile and puts a note in it (parked on B, active on A)
  const p2 = 'p_second';
  A.data.profiles.push({ id: p2, name: 'Personal', color: '#52b05a', createdAt: 99 });
  A.data.profileData[p2] = Object.assign(emptyWs(), { tabs: [{ id: 'tp2', name: 'x', custom: true, content: 'personal note', dir: 'auto', align: 'auto' }] });
  await Device.settle([A, B]);
  assert.strictEqual(B.data.profiles.length, 2);
  assert.strictEqual(B.data.profileData[p2].tabs[0].content, 'personal note');
  // edit it on B (still parked there)
  await tick();
  B.data.profileData[p2].tabs[0].content = 'edited on B';
  await Device.settle([B, A]);
  assert.strictEqual(A.data.profileData[p2].tabs[0].content, 'edited on B');
});

test('tab order and groups follow the other device', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const a = A.addNote('a'), b = A.addNote('b'), c = A.addNote('c');
  await Device.settle([A, B]);
  assert.deepStrictEqual(B.ws.tabs.map((t) => t.content), ['a', 'b', 'c']);
  await tick();
  A.ws.tabs = [c, a, b];
  await Device.settle([A, B]);
  assert.deepStrictEqual(B.ws.tabs.map((t) => t.content), ['c', 'a', 'b']);
});

test('Fast Save messages merge from both devices in time order', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  A.ws.fastSave.messages.push({ id: 'm1', ts: 100, text: 'first' });
  await Device.settle([A, B]);
  B.ws.fastSave.messages.push({ id: 'm3', ts: 300, text: 'third' });
  A.ws.fastSave.messages.push({ id: 'm2', ts: 200, text: 'second' });
  await Device.settle([A, B, A]);
  assert.deepStrictEqual(A.ws.fastSave.messages.map((m) => m.text), ['first', 'second', 'third']);
  assert.deepStrictEqual(B.ws.fastSave.messages.map((m) => m.text), ['first', 'second', 'third']);
});

test('images referenced by a note travel with it, only when the other device lacks them', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  fs.writeFileSync(path.join(A.images, 'iabc.png'), Buffer.from([1, 2, 3, 4, 5]));
  fs.writeFileSync(path.join(A.files, 'f1.pdf'), Buffer.from('%PDF-fake'));
  A.addNote('look ![img](ppimg://iabc.png|300)', { files: [{ name: 'doc.pdf', storedName: 'f1.pdf', size: 9, ext: 'pdf' }] });
  await Device.settle([A, B]);
  assert.deepStrictEqual(fs.readFileSync(path.join(B.images, 'iabc.png')), Buffer.from([1, 2, 3, 4, 5]));
  assert.strictEqual(fs.readFileSync(path.join(B.files, 'f1.pdf'), 'utf8'), '%PDF-fake');
  assert.ok(B.events.some((e) => e[0] === 'blobs'));
  const before = drive.calls;
  await Device.settle([A, B]);
  const blobs = Array.from(drive.files.values()).filter((f) => f.name.startsWith('pp.b')).length;
  assert.strictEqual(blobs, 2, 'uploaded once, not twice');
  assert.ok(drive.calls - before < 30);
});

test('a huge attachment stays put and is counted', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  fs.writeFileSync(path.join(A.images, 'ibig.mp4'), Buffer.alloc(26 * 1024 * 1024, 1));
  A.addNote('video ![video](ppimg://ibig.mp4)');
  const s = await A.sync();
  assert.ok(!drive.names().some((n) => n.includes('ibig')));
  assert.strictEqual(s.tooLarge, 1);
});

test('syncMedia off: no attachments move', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.data.settings.syncMedia = false;
  fs.writeFileSync(path.join(A.images, 'ix.png'), Buffer.from([9]));
  A.addNote('![img](ppimg://ix.png)');
  await A.sync();
  assert.ok(!drive.names().some((n) => n.startsWith('pp.b')));
});

test('a file Drive forgot to list yet is not recreated (listing lag)', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('lagging');
  drive.lag = true;                      // new files are invisible in list() for now
  await A.sync();
  const n1 = drive.files.size;
  await A.sync(); await A.sync();
  assert.strictEqual(drive.files.size, n1, 'no duplicate files were made');
});

test('wiped cloud: the next sync puts everything back from the device', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('precious'); A.addNote('also precious');
  await A.sync();
  drive.files.clear();
  await A.sync(); await A.sync();
  assert.ok(drive.names().length >= 2);
  const B = new Device('B', drive);
  await B.sync();
  assert.deepStrictEqual(B.texts().filter(Boolean), ['also precious', 'precious']);
});

test('an unreadable remote file is repaired, not trusted', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  const n = A.addNote('survives corruption');
  await A.sync();
  const f = Array.from(drive.files.values()).find((x) => x.name.includes(n.id));
  f.data = Buffer.from('{ not json'); f.version++;
  await A.sync(); await A.sync();
  assert.strictEqual(drive.read(f.name).recs['note|' + A.pid + '|' + n.id].p.content, 'survives corruption');
});

test('duplicate files with the same name are merged into one', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('one');
  await A.sync();
  const g = Array.from(drive.files.values()).find((x) => x.name === 'pp.g.json');
  // a second pp.g.json, as if two devices had created it at once
  const extra = { id: 'DUP', name: 'pp.g.json', version: 9, mt: Date.now() + 5, data: Buffer.from(JSON.stringify({ v: 1, recs: { ['lab|*|lx']: { m: 5, p: { id: 'lx', ts: 1, title: 'from the twin' } } } })) };
  drive.files.set(extra.id, extra);
  void g;
  await A.sync(); await A.sync();
  const all = Array.from(drive.files.values()).filter((x) => x.name === 'pp.g.json');
  assert.strictEqual(all.length, 1);
  assert.ok(A.data.shared.promptLab.some((l) => l.id === 'lx'));
});

test('signing in as someone else starts a fresh journal', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('mine');
  await A.sync();
  await A.engine.stop();
  await A.engine.start({ sub: 'user-2' });
  await A.sync();
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(A.dir, 'promptpad-sync.json'), 'utf8')).sub, 'user-2');
});

test('offline: the cycle fails cleanly, local data untouched, next cycle succeeds', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('offline edit');
  const real = A.drive.list;
  A.drive.list = async () => { const e = new Error('down'); e.code = 'network'; throw e; };
  const s = await A.engine.syncNow();
  assert.strictEqual(s.state, 'offline');
  assert.strictEqual(A.ws.tabs.length, 1);
  A.drive.list = real;
  await A.sync();
  assert.ok(drive.names().some((n) => n.startsWith('pp.n.')));
});

test('auth failure stops syncing until the user signs in again', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('x');
  A.drive.list = async () => { const e = new Error('revoked'); e.code = 'auth'; throw e; };
  const s = await A.engine.syncNow();
  assert.strictEqual(s.state, 'auth');
  const again = await A.engine.syncNow();
  assert.strictEqual(again.state, 'auth');
});

test('importing a backup does not delete the rest of the cloud', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  A.addNote('one'); A.addNote('two'); A.addNote('three');
  await Device.settle([A, B]);
  // the user imports an older backup on A that only has "one"
  A.ws.tabs = A.ws.tabs.filter((t) => t.content === 'one');
  A.engine.resetBase();
  await Device.settle([A, B, A]);
  assert.deepStrictEqual(B.texts().filter(Boolean), ['one', 'three', 'two']);
  assert.deepStrictEqual(A.texts().filter(Boolean), ['one', 'three', 'two'], 'the missing notes come back instead of being deleted everywhere');
});

test('a safety copy of the data is made before the first merge that overwrites', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  const n = A.addNote('x');
  await Device.settle([A, B]);
  assert.ok(B.backups >= 1);
  void n;
});

test('delete cloud copy removes everything and a later sync restores it', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('keep me'); fs.writeFileSync(path.join(A.images, 'iz.png'), Buffer.from([1])); A.addNote('![img](ppimg://iz.png)');
  await A.sync();
  const r = await A.engine.deleteCloud();
  assert.ok(r.ok && r.removed >= 2);
  assert.strictEqual(drive.files.size, 0);
  await A.sync();
  assert.ok(drive.files.size >= 2);
});

test('records a pull just applied are not mistaken for deletions before the renderer has saved them', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive, { deferSave: true });
  const n1 = A.addNote('one'); const n2 = A.addNote('two');
  await A.sync();
  await B.sync();                               // B pulls; its renderer has not saved yet
  assert.ok(B.note(n1.id) && B.note(n2.id), 'main already holds what was applied');
  await B.sync(); await B.sync();                // more cycles inside that window
  const rec = (n) => drive.read('pp.n.' + A.pid + '.' + n.id + '.json').recs['note|' + A.pid + '|' + n.id];
  assert.ok(!rec(n1).x && !rec(n2).x, 'nothing was tombstoned');
  B.flushRenderer();
  await Device.settle([B, A]);
  assert.deepStrictEqual(A.texts().filter(Boolean), ['one', 'two']);
});

test('notes vanishing from a device in bulk are held, not deleted everywhere; restore brings them back', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  for (let i = 0; i < 10; i++) A.addNote('precious ' + i);
  await Device.settle([A, B]);
  assert.strictEqual(B.ws.tabs.length, 10);
  // A's data file is lost: the app starts over with a new profile and nothing in it
  const fresh = uid('p_');
  A.data.profiles = [{ id: fresh, name: 'Profile 1', color: '#5290e0', createdAt: 5 }];
  A.data.activeProfileId = fresh; A.data.profileData = {};
  A.data.notes = Object.assign(emptyWs(), { promptLab: [], blocks: null });
  A.addNote('');
  const s = await A.sync();
  assert.ok(s.hold && s.hold.notes === 10, 'the engine noticed');
  await Device.settle([B, A]);
  assert.strictEqual(B.ws.tabs.length, 10, 'B still has everything');
  const live = drive.names().filter((n) => n.startsWith('pp.n.'));
  assert.ok(live.every((n) => !Object.values(drive.read(n).recs).some((r) => r.x)), 'no tombstones in the cloud');
  A.engine.resolveHold('restore');
  await Device.settle([A, B, A]);
  const old = A.data.profiles.find((p) => p.id === B.pid);
  assert.ok(old, 'the old profile is back on A');
  assert.strictEqual(A.data.activeProfileId === B.pid ? A.ws.tabs.length : (A.data.profileData[B.pid] || {}).tabs.length, 10);
  assert.strictEqual(B.ws.tabs.length, 10);
});

test('bulk disappearance the user confirms is sent on as deletions', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive); const B = new Device('B', drive);
  for (let i = 0; i < 8; i++) A.addNote('temp ' + i);
  A.addNote('keep');
  await Device.settle([A, B]);
  A.ws.tabs = A.ws.tabs.filter((t) => t.content === 'keep');
  const s = await A.sync();
  assert.ok(s.hold, 'asked first');
  A.engine.resolveHold('delete');
  await Device.settle([A, B, A]);
  assert.deepStrictEqual(B.texts(), ['keep']);
  assert.strictEqual(A.engine.status().hold, null);
});

test('a file written by a newer PromptPad stops sync and is never overwritten', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('mine');
  await A.sync();
  const f = Array.from(drive.files.values()).find((x) => x.name.startsWith('pp.n.'));
  const future = JSON.stringify({ v: 99, recs: { x: { m: 1, p: { newField: true } } }, extra: 'from the future' });
  f.data = Buffer.from(future); f.version++;
  A.ws.tabs[0].content = 'edited after the future file appeared';
  const s = await A.engine.syncNow();
  assert.strictEqual(s.state, 'error');
  assert.ok(/newer PromptPad/.test(s.lastError));
  assert.strictEqual(f.data.toString(), future, 'the newer file was left exactly as it was');
});

test('stopping in the middle of a cycle ends quietly', async () => {
  const drive = new FakeDrive();
  const A = new Device('A', drive);
  A.addNote('a note');
  const realList = A.drive.list;
  A.drive.list = async () => { await new Promise((r) => setTimeout(r, 80)); return realList(); };
  const running = A.engine.syncNow();
  await new Promise((r) => setTimeout(r, 20));
  await A.engine.stop(false);
  await running;
  assert.strictEqual(A.engine.status().state, 'off');
  assert.strictEqual(A.engine.status().lastError, '');
});

test('hammering: many devices, random edits, everything converges', async () => {
  const drive = new FakeDrive();
  const devs = [new Device('H1', drive), new Device('H2', drive), new Device('H3', drive)];
  devs[0].addNote('seed one'); devs[0].addNote('seed two');
  await Device.settle(devs, 3);
  let seed = 12345;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let step = 0; step < 40; step++) {
    const d = devs[rnd(devs.length)];
    const op = rnd(5);
    if (op === 0 || d.ws.tabs.length === 0) d.addNote('note ' + step + ' by ' + d.name);
    else if (op === 1) d.ws.tabs[rnd(d.ws.tabs.length)].content += ' +' + step;
    else if (op === 2 && d.ws.tabs.length > 2) d.ws.tabs.splice(rnd(d.ws.tabs.length), 1);
    else if (op === 3) d.ws.tabs[rnd(d.ws.tabs.length)].color = ['#e05252', null, '#52b05a'][rnd(3)];
    else d.ws.fastSave.messages.push({ id: uid('m'), ts: step * 10, text: 'm' + step });
    await tick();
    if (rnd(3) === 0) await d.sync();
  }
  await Device.settle(devs, 8);
  const sig = (d) => JSON.stringify(d.ws.tabs.map((t) => [t.id, t.content, t.color || null]).sort());
  assert.strictEqual(sig(devs[0]), sig(devs[1]), 'device 1 and 2 agree');
  assert.strictEqual(sig(devs[1]), sig(devs[2]), 'device 2 and 3 agree');
  const fs2 = (d) => JSON.stringify(d.ws.fastSave.messages.map((m) => m.id).sort());
  assert.strictEqual(fs2(devs[0]), fs2(devs[2]));
});

// ============================================================ run
(async () => {
  for (const { name, fn } of pending) {
    try { await fn(); passed++; console.log('  ok   ' + name); }
    catch (e) { failed++; console.log('  FAIL ' + name + '\n       ' + (e && e.stack || e).toString().split('\n').slice(0, 6).join('\n       ')); }
  }
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})();
