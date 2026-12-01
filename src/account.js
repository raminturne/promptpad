// Google account & sync - the renderer's half.
//
// Main owns the sign-in, the Drive traffic and the merge decisions. This file does
// two things: it draws the Account pane in Settings, and it is where remote
// changes actually reach the open workspace, because the live notes are here.
//
// Applying them is the delicate part. A change is only written into a note if that
// note is still exactly what main last saw (its hash matches the `expect` main sent).
// A note you are typing in has moved on, so it is skipped and main asks again a few
// seconds later; nothing you are typing is ever overwritten by a sync.
//
// Loaded after renderer.js and shares its top-level bindings (`state`, `settings`,
// `tr`, `showToast`, ...), as the other classic scripts here do.
(function () {
  'use strict';

  const api = window.api;
  const Core = window.PPSyncCore;
  const $ = (id) => document.getElementById(id);

  let gs = null;           // last status main sent
  let signInError = '';
  let holdAsked = false;   // the "notes vanished" question is on screen / was answered for this hold

  // -------------------------------------------------------------- the pane
  const el = {
    out: $('acctOut'), in: $('acctIn'), options: $('acctOptions'), danger: $('acctDanger'),
    signIn: $('googleSignInBtn'), reauth: $('googleReauthBtn'), waiting: $('acctWaiting'), cancel: $('googleCancelBtn'),
    error: $('acctError'), notReady: $('acctNotReady'),
    avatar: $('acctAvatar'), name: $('acctName'), email: $('acctEmail'),
    status: $('acctStatus'), statusText: $('acctStatusText'),
    syncNow: $('syncNowBtn'), signOut: $('googleSignOutBtn'),
    auto: $('toggleSyncAuto'), media: $('toggleSyncMedia'), tooLarge: $('acctTooLarge'),
    del: $('deleteCloudBtn')
  };
  const fa = () => (settings.language === 'fa');

  function ago(ts) {
    if (!ts) return '';
    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 45) return tr('acct.now', 'just now');
    const m = Math.round(s / 60);
    if (m < 60) return fa() ? m + ' دقیقه پیش' : m + ' min ago';
    const h = Math.round(m / 60);
    if (h < 24) return fa() ? h + ' ساعت پیش' : h + ' h ago';
    const d = Math.round(h / 24);
    return fa() ? d + ' روز پیش' : d + ' d ago';
  }

  function statusLine(sy) {
    if (!sy) return { state: 'idle', text: '' };
    if (gs && gs.needsAuth) return { state: 'error', text: tr('acct.reauth', 'Google signed this device out. Sign in again to keep syncing.') };
    if (sy.state === 'auth') return { state: 'error', text: tr('acct.reauth', 'Google signed this device out. Sign in again to keep syncing.') };
    if (sy.enabled === false) return { state: 'paused', text: tr('acct.paused', 'Sync is paused') };
    if (sy.state === 'syncing') return { state: 'syncing', text: tr('acct.syncing', 'Syncing…') };
    if (sy.state === 'offline') return { state: 'warn', text: tr('acct.offline', "Can't reach Google right now — will keep trying") };
    if (sy.state === 'error') return { state: 'error', text: tr('acct.error', 'Sync problem') + (sy.lastError ? ': ' + sy.lastError : '') };
    if (!sy.lastSync) return { state: 'idle', text: tr('acct.waitFirst', 'Getting ready to sync…') };
    const l = sy.last || {};
    let more = '';
    if (l.pulled) more += '  ↓' + l.pulled;
    if (l.pushed) more += '  ↑' + l.pushed;
    return { state: 'ok', text: tr('acct.synced', 'Synced') + ' · ' + ago(sy.lastSync) + more };
  }

  function signInMessage(r) {
    const code = r && r.code;
    if (code === 'cancelled') return '';
    if (code === 'scope') return tr('acct.errScope', 'PromptPad needs permission to keep its data in your Google Drive. Try again and leave that box ticked.');
    if (code === 'network') return tr('acct.errNet', "Couldn't reach Google. Check your connection (or VPN) and try again.");
    if (code === 'timeout') return tr('acct.errTimeout', 'Sign-in took too long. Try again.');
    if (code === 'config') return tr('acct.errConfig', "Google sign-in isn't switched on in this build.");
    return (r && r.message) || tr('acct.errGeneric', 'Sign-in did not finish.');
  }

  function render() {
    if (!el.out) return;
    const s = gs || {};
    const signedIn = !!s.signedIn;
    el.out.classList.toggle('hidden', signedIn);
    el.in.classList.toggle('hidden', !signedIn);
    el.options.classList.toggle('hidden', !signedIn);
    el.danger.classList.toggle('hidden', !signedIn);

    // Until the build has a Google client id there is nothing to offer, so the
    // whole tab stays out of sight rather than apologising for itself.
    const tab = document.querySelector('.set-tab[data-pane="account"]');
    if (tab) tab.classList.toggle('hidden', s.configured === false);
    // Signed in, but Google no longer honours the saved sign-in: one click to redo it.
    const needsAgain = !!(signedIn && (s.needsAuth || (s.sync && s.sync.state === 'auth')));
    el.reauth.classList.toggle('hidden', !needsAgain);
    el.reauth.disabled = !!s.signingIn;

    el.signIn.classList.toggle('hidden', s.configured === false);
    el.notReady.classList.toggle('hidden', s.configured !== false);
    el.signIn.disabled = !!s.signingIn;
    el.waiting.classList.toggle('hidden', !s.signingIn);
    el.error.textContent = signInError;
    el.error.classList.toggle('hidden', !signInError);

    if (signedIn) {
      const a = s.account || {};
      el.name.textContent = a.name || a.email || '';
      el.email.textContent = a.email || '';
      el.avatar.textContent = '';
      el.avatar.style.backgroundImage = '';
      if (s.avatar) el.avatar.style.backgroundImage = 'url("ppimg://' + s.avatar + '")';
      else el.avatar.textContent = ((a.name || a.email || '?').trim().charAt(0) || '?').toUpperCase();
      const line = statusLine(s.sync);
      el.status.dataset.state = line.state;
      el.statusText.textContent = line.text;
      el.syncNow.disabled = !!(s.sync && s.sync.state === 'syncing');
      el.auto.checked = settings.syncEnabled !== false;
      el.media.checked = settings.syncMedia !== false;
      const big = s.sync && s.sync.tooLarge;
      el.tooLarge.classList.toggle('hidden', !big);
      if (big) {
        el.tooLarge.textContent = fa()
          ? big + ' فایل بزرگ‌تر از ۲۵ مگابایت روی همین دستگاه می‌ماند.'
          : big + (big === 1 ? ' file is' : ' files are') + ' over 25 MB and stay on this device.';
      }
    }

    // A small dot on the Settings button when sync needs the user.
    const alert = !!(s.signedIn && (s.needsAuth || (s.sync && (s.sync.state === 'auth' || s.sync.state === 'error'))));
    const gear = $('settingsBtn');
    if (gear) gear.classList.toggle('has-alert', alert);

    if (s.signedIn && s.sync && s.sync.hold) askAboutHold(s.sync.hold);
    else holdAsked = false;
  }

  // Two steps on purpose. The first answer that Enter or Escape gives is the safe
  // one; deleting from every device needs a second, deliberate click.
  async function askAboutHold(hold) {
    if (holdAsked) return;
    holdAsked = true;
    const n = hold.notes;
    const msg1 = fa()
      ? n + ' یادداشت از روی این دستگاه ناپدید شده‌اند. اگر فایل داده‌ی برنامه خراب یا ریست شده، می‌توانم همه را از گوگل برگردانم.'
      : n + " notes have disappeared from this device. If the app's data file was damaged or reset, I can bring all of them back from Google.";
    const restore = await appConfirm(msg1, {
      confirmLabel: tr('acct.holdRestore', 'Bring them back'),
      cancelLabel: tr('acct.holdDeleted', 'I deleted them')
    });
    let choice = 'restore';
    if (!restore) {
      const msg2 = fa()
        ? 'این ' + n + ' یادداشت از همه‌ی دستگاه‌های دیگرت و از گوگل‌درایو هم پاک شوند؟ برگشتی ندارد.'
        : 'Delete these ' + n + " notes from your other devices and Google Drive too? This can't be undone.";
      const sure = await appConfirm(msg2, {
        confirmLabel: tr('acct.holdDelete', 'Delete them everywhere'),
        cancelLabel: tr('dialog.cancel', 'Cancel'),
        danger: true
      });
      if (sure) choice = 'delete';
    }
    try { gs = await api.syncResolveHold(choice); } catch (e) { /* main will ask again */ }
    render();
  }

  async function refresh() {
    try { gs = await api.googleStatus(); } catch (e) { gs = null; }
    render();
  }

  // -------------------------------------------------------------- actions
  async function signIn() {
    signInError = '';
    el.signIn.disabled = true;
    el.reauth.disabled = true;
    try {
      const r = await api.googleSignIn();
      gs = r.status || gs;
      if (!r.ok) signInError = signInMessage(r);
      else showToast('Signed in with Google');
    } catch (e) {
      signInError = signInMessage({ message: String((e && e.message) || e) });
    }
    render();
  }

  if (el.signIn) {
    el.signIn.addEventListener('click', signIn);
    el.reauth.addEventListener('click', signIn);
    el.cancel.addEventListener('click', async () => { try { await api.googleCancel(); } catch (e) { /* ignore */ } });
    el.syncNow.addEventListener('click', async () => {
      el.syncNow.disabled = true;
      try { gs = await api.syncNow(); } catch (e) { /* the status says what happened */ }
      render();
    });
    el.signOut.addEventListener('click', async () => {
      const ok = await appConfirm(
        tr('acct.signOutAsk', 'Sign out of Google on this device? Your notes stay here and in your Drive; they just stop syncing.'),
        { confirmLabel: tr('acct.signOut', 'Sign out') });
      if (!ok) return;
      try { gs = await api.googleSignOut(); } catch (e) { /* ignore */ }
      signInError = '';
      render();
    });
    el.auto.addEventListener('change', () => {
      settings.syncEnabled = el.auto.checked;
      saveSettingsNow().then(() => api.syncPoke()).then((s) => { gs = s; render(); }).catch(() => {});
    });
    el.media.addEventListener('change', () => {
      settings.syncMedia = el.media.checked;
      saveSettingsNow().then(() => api.syncPoke()).then((s) => { gs = s; render(); }).catch(() => {});
    });
    el.del.addEventListener('click', async () => {
      const ok = await appConfirm(
        tr('acct.deleteAsk', 'Delete everything PromptPad stored in your Google Drive? Notes on your devices are not touched, and the next sync uploads them again.'),
        { confirmLabel: tr('acct.deleteGo', 'Delete the cloud copy'), danger: true });
      if (!ok) return;
      el.del.disabled = true;
      try {
        const r = await api.syncDeleteCloud();
        showToast(r && r.ok ? 'Cloud copy deleted' : "Couldn't delete the cloud copy");
      } finally { el.del.disabled = false; }
      refresh();
    });
  }

  // ----------------------------------------------- applying remote changes
  // Which part of the screen a changed record lives in.
  const KIND_REFRESH = {
    note: 'tabs', order: 'tabs', group: 'tabs', fast: 'fast', lab: 'lab', tpl: 'templates', block: '', preset: 'presets'
  };

  // Where the caret is, as (line, offset), so it can be put back after the text
  // of the open note is replaced.
  function saveCaret() {
    if (document.activeElement !== editorEl) return null;
    try {
      const s = currentLineSelection();
      if (!s) return null;
      return { idx: editorLines().indexOf(s.line), start: s.start, end: s.end };
    } catch (e) { return null; }
  }
  function restoreCaret(c) {
    if (!c) return;
    try {
      const lines = editorLines();
      const line = lines[Math.min(Math.max(c.idx, 0), lines.length - 1)];
      if (!line) return;
      editorEl.focus();
      placeCaretInLine(line, Math.min(c.start, line.textContent.length));
    } catch (e) { /* the caret is a nicety */ }
  }

  async function applyPatch(patch) {
    const keys = patch.ops.map((o) => o.key);
    const none = { applied: [], skipped: keys };
    if (!Core) return none;
    if (profileSwitching || patch.scope !== activeProfileId) return none;
    // A markdown block being edited in the preview is not in `state` yet.
    if (typeof mdEditEl !== 'undefined' && mdEditEl) return none;

    syncEditorToState();
    const applied = [];
    const skipped = [];
    const touched = new Set();
    const before = state.tabs.map((t) => t.id);
    const activeIdx = state.tabs.findIndex((t) => t.id === state.activeId);
    const wasActive = activeTab();
    const activeBefore = wasActive ? wasActive.content : null;
    const caret = saveCaret();

    for (const op of patch.ops) {
      const { kind, id } = Core.parseKey(op.key);
      const cur = Core.recordNow(state, state, op.key);
      if (cur && cur.excluded) { skipped.push(op.key); continue; }
      const have = cur && cur.p ? cur.h : null;
      if (op.op === 'del' && have === null) { applied.push(op.key); continue; }
      if ((op.expect === undefined ? null : op.expect) !== have) { skipped.push(op.key); continue; }

      // Keep the old text reachable: a snapshot for History, a step for Undo.
      let prev = null;
      if (kind === 'note' && op.op === 'put') {
        const t = state.tabs.find((x) => x.id === id);
        if (t && t.content && t.content !== op.rec.p.content) {
          prev = t.content;
          try { takeSnapshot(t, true); } catch (e) { /* history is a nicety */ }
        }
      }
      if (!Core.applyOp(state, state, op)) { skipped.push(op.key); continue; }
      if (prev !== null) {
        const t = state.tabs.find((x) => x.id === id);
        if (t) { t.undoStack = t.undoStack || []; t.undoStack.push(prev); t.redoStack = []; }
      }
      applied.push(op.key);
      touched.add(KIND_REFRESH[kind] || '');
    }
    if (!applied.length) return { applied, skipped };

    // A workspace always has a note to stand on.
    if (!state.tabs.length) {
      state.tabs.push({ id: uid(), name: '', custom: false, content: '', dir: 'auto', align: 'auto', color: null, md: false });
    }
    // The open note was deleted elsewhere: move to its neighbour.
    const isView = fsActive() || aiChatActive() || discoverActive() || labActive();
    if (!isView && !state.tabs.some((t) => t.id === state.activeId)) {
      const next = state.tabs[Math.min(Math.max(activeIdx, 0), state.tabs.length - 1)];
      state.activeId = next ? next.id : null;
      touched.add('active');
    }
    const now = activeTab();
    const textChanged = !isView && now && (now.id !== (wasActive && wasActive.id) || now.content !== activeBefore);
    if (textChanged) {
      setEditorText(now.content);
      applyEditorAlign();
      applyMdView();
      if (mdOn()) renderMdPreview();
      if (now.id === (wasActive && wasActive.id)) restoreCaret(caret);
    }

    if (touched.has('tabs') || touched.has('active') || before.length !== state.tabs.length) renderTabs();
    if (touched.has('fast') && fsActive()) renderFsMessages();
    if (touched.has('lab') && labActive()) labRender();
    if (touched.has('templates') && !templatesOverlay.classList.contains('hidden')) renderTemplatesList();
    updateCounts();
    updatePlaceholderPanel();
    scheduleSave();
    return { applied, skipped };
  }

  // Profile list changed under us, or the active profile was swapped for the
  // account's own: take it all from main again, without saving what is on screen
  // first (that would overwrite the very thing main just changed).
  async function reloadFromMain() {
    profileSwitching = true;
    try {
      clearTimeout(saveTimer);
      closeAllProfileScopedUI();
      resetProfileScopedState();
      profileEpoch++;
      const reg = await api.listProfiles();
      if (reg) { profiles = reg.profiles || []; activeProfileId = reg.activeProfileId || null; }
      await loadState();
      applyActiveView();
      renderProfileChip();
      updateFilesButton();
      updateEmptyState();
    } finally {
      profileSwitching = false;
    }
  }

  async function refreshProfiles() {
    try {
      const reg = await api.listProfiles();
      if (!reg) return;
      profiles = reg.profiles || [];
      if (!profiles.some((p) => p.id === activeProfileId)) return; // active one is main's to change via reload
      renderProfileChip();
      if (typeof profileMenuOpen === 'function' && profileMenuOpen()) renderProfileMenu();
    } catch (e) { /* ignore */ }
  }

  // Attachments arrived after the note that points at them: reload the pictures
  // that were showing as broken.
  function refreshMedia(names) {
    const set = new Set(names);
    document.querySelectorAll('img, video, audio').forEach((m) => {
      const src = m.getAttribute('src') || '';
      if (!src.startsWith('ppimg://')) return;
      const name = decodeURIComponent(src.slice('ppimg://'.length)).split('|')[0];
      if (!set.has(name)) return;
      m.removeAttribute('src');
      m.setAttribute('src', src);
      if (m.load) { try { m.load(); } catch (e) { /* ignore */ } }
    });
  }

  // ------------------------------------------------------------ announcement
  function maybeAnnounceGoogle(hadSaved) {
    if (!hadSaved) { markFeatureSeen('googleSync'); return; }
    const seen = settings.seenFeatures || {};
    if (seen.googleSync || !seen.proThemes || !seen.myTokens) return;
    if (!gs || gs.configured === false || gs.signedIn) return;
    setTimeout(() => {
      bannerFeature = 'googleSync';
      showUpdaterBanner(
        tr('acct.announce', 'New: sign in with Google to keep your notes in sync across your devices.'),
        tr('acct.announceCta', 'Sign in'),
        () => {
          markFeatureSeen('googleSync');
          bannerFeature = null;
          updateBannerEl.classList.add('hidden');
          openSettings();
          setTimeout(() => setSettingsPane('account'), 80);
        }
      );
    }, 1200);
  }

  // ------------------------------------------------------------------- init
  let started = false;
  window.ppAccountInit = async function (hadSaved) {
    if (started) return;
    started = true;
    api.onGoogleStatus((s) => { gs = s; render(); });
    api.onSyncPatch(async (patch) => {
      let res;
      try { res = await applyPatch(patch); }
      catch (e) { console.error('applying remote changes failed', e); res = { applied: [], skipped: patch.ops.map((o) => o.key) }; }
      try { await api.syncPatchResult(patch.id, res); } catch (e) { /* main times out and retries */ }
    });
    api.onSyncReload(async (msg) => {
      try { await reloadFromMain(); } catch (e) { console.error('reload failed', e); }
      try { await api.syncReloadDone(msg.id); } catch (e) { /* ignore */ }
    });
    api.onSyncEvent((m) => {
      if (!m) return;
      if (m.ev === 'conflict') showToast('Two versions of a note were edited at once — both are kept');
      else if (m.ev === 'profiles') refreshProfiles();
      else if (m.ev === 'blobs') refreshMedia(m.payload || []);
    });
    try { gs = await api.syncReady(); } catch (e) { gs = null; }
    render();
    maybeAnnounceGoogle(hadSaved);
    // The "synced 3 min ago" line should not go stale while Settings is open.
    setInterval(() => { if (gs && gs.signedIn && !$('settingsOverlay').classList.contains('hidden')) render(); }, 30000);
  };

  // opening the pane shows fresh state
  const tabs = $('settingsTabs');
  if (tabs) tabs.addEventListener('click', (e) => {
    const b = e.target.closest('.set-tab');
    if (b && b.dataset.pane === 'account') refresh();
  });
})();
