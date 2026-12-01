// End-to-end check of Google sign-in and sync in the REAL app.
//
//   node tools/verify-account.js [--shots <dir>]
//
// Starts tools/mock-google.js, launches PromptPad twice (two separate data
// folders, the same Google account) with the sign-in pointed at the mock, and
// drives both through the renderer: signs in, writes notes, syncs, edits on one
// side and watches it arrive on the other, including the case where the note is
// being typed in. Nothing here touches real notes or a real Google account.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMock } = require('./mock-google');
const { launch, nap } = require('./lib-cdp');

const shotsDir = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : null;
const results = [];
const check = (name, ok, extra) => {
  results.push((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || !extra ? '' : '  -- ' + extra));
  console.log(results[results.length - 1]);
};

async function main() {
  const mock = await startMock();
  const cfg = Object.assign({}, mock.config, { noBrowser: false });
  const mk = (n) => fs.mkdtempSync(path.join(os.tmpdir(), 'pp-e2e-' + n + '-'));
  const dirA = mk('A');
  const dirB = mk('B');
  const urlA = path.join(dirA, 'consent-url.txt');
  const urlB = path.join(dirB, 'consent-url.txt');

  const boot = async (dir, urlFile, port) => {
    const app = await launch({
      dataDir: dir, port, show: process.argv.includes('--visible'),
      env: { PP_GOOGLE_TEST: JSON.stringify(cfg), PP_OPEN_URL_FILE: urlFile, PP_SYNC_DEBUG: '1' }
    });
    await app.waitFor('typeof activeTab === "function" && !!activeTab() && document.querySelectorAll(".tab").length > 0', 40000);
    await app.waitFor('typeof window.ppAccountInit === "function"', 5000);
    await nap(1500);
    return app;
  };

  const signIn = async (app, urlFile) => {
    try { fs.unlinkSync(urlFile); } catch (e) { /* none */ }
    await app.run('openSettings(); setSettingsPane("account"); return true;');
    const pending = app.run('document.getElementById("googleSignInBtn").click(); return true;');
    for (let i = 0; i < 60 && !fs.existsSync(urlFile); i++) await nap(150);
    if (!fs.existsSync(urlFile)) throw new Error('the app never produced a consent URL');
    const consent = fs.readFileSync(urlFile, 'utf8');
    const page = await fetch(consent, { redirect: 'follow' });   // the "browser"
    await pending;
    await app.waitFor('!document.getElementById("acctIn").classList.contains("hidden")', 20000);
    return (await page.text()).includes('signed in');
  };

  const syncNow = (app) => app.run('const s = await window.api.syncNow(); return s.sync.state + "|" + (s.sync.lastError || "");', 120000);
  const tabsOf = (app) => app.run('return state.tabs.map(t => ({id: t.id, name: t.name, content: t.content}));');

  let A = null;
  let B = null;
  try {
    // ------------------------------------------------------------ device A
    A = await boot(dirA, urlA, 9341);
    check('A boots with no console errors', A.consoleErrors.length === 0, A.consoleErrors.join(' | '));
    const initial = await A.run('return { out: !document.getElementById("acctOut").classList.contains("hidden"), btn: !document.getElementById("googleSignInBtn").classList.contains("hidden"), tab: !!document.querySelector(\'.set-tab[data-pane="account"]\') };');
    check('Account tab exists and offers "Sign in with Google" when signed out', initial.out && initial.btn && initial.tab, JSON.stringify(initial));
    if (shotsDir) { fs.mkdirSync(shotsDir, { recursive: true }); await A.run('openSettings(); setSettingsPane("account"); return 1'); await nap(500); await A.screenshot(path.join(shotsDir, 'account-signedout.png')); }

    if (shotsDir) {
      await A.run('window.resizeTo(700, 640); setLanguage("fa"); openSettings(); setSettingsPane("account"); return 1');
      await nap(900);
      await A.screenshot(path.join(shotsDir, 'account-signedout-fa.png'));
      await A.run('setLanguage("en"); return 1');
    }
    const pageOk = await signIn(A, urlA);
    check('sign-in completes and the browser page says so', pageOk);
    const who = await A.run('return { name: document.getElementById("acctName").textContent, email: document.getElementById("acctEmail").textContent };');
    check('the pane shows the account', who.email === 'tester@example.com' && who.name === 'Test User', JSON.stringify(who));
    const saved = fs.existsSync(path.join(dirA, 'promptpad-google.json'));
    const exported = JSON.stringify(JSON.parse(fs.readFileSync(path.join(dirA, 'promptpad-data.json'), 'utf8')));
    check('credentials are in their own file, never in the data file', saved && !/1\/\/|refresh/.test(exported));

    // notes on A
    await A.run('addTabWithContent("Alpha", "first note from A"); addTabWithContent("Beta", "second note from A"); addTabWithContent("Gamma", "third note from A"); state.groups.push({id:"g1", name:"Work", collapsed:false}); state.tabs[state.tabs.length-1].groupId = "g1"; scheduleSave(); return 1;');
    await nap(900);
    const sA = await syncNow(A);
    check('A syncs cleanly', sA.startsWith('idle'), sA);
    const files = mock.files().map((f) => f.name);
    check('Drive (the mock) holds one file per note plus the small ones', files.filter((n) => n.startsWith('pp.n.')).length === 3 && files.includes('pp.g.json'), files.join(', '));
    check('only PromptPad files exist in the app folder', files.every((n) => n.startsWith('pp.')));
    if (shotsDir) { await A.run('openSettings(); setSettingsPane("account"); return 1'); await nap(700); await A.screenshot(path.join(shotsDir, 'account-signedin.png')); }

    // ------------------------------------------------------------ device B
    B = await boot(dirB, urlB, 9342);
    await signIn(B, urlB);
    let sB = await syncNow(B);
    check('B syncs cleanly after signing in', sB.startsWith('idle'), sB);
    await nap(600);
    let tB = await tabsOf(B);
    const names = tB.map((t) => t.content).filter(Boolean).sort();
    check('B received A\'s three notes', names.join('|') === 'first note from A|second note from A|third note from A', JSON.stringify(names));
    const profB = await B.run('return { n: profiles.length, name: activeProfile() && activeProfile().name, active: activeProfileId };');
    const profA = await A.run('return { n: profiles.length, active: activeProfileId };');
    check('B adopted A\'s profile instead of keeping its own empty one', profB.n === 1 && profB.active === profA.active, JSON.stringify([profA, profB]));
    const rail = await B.run('return document.querySelectorAll("#tabList .tab").length;');
    check('and they are on screen in the rail', rail >= 3, String(rail));
    if (shotsDir) { await B.run('window.resizeTo(900, 700); closeSettings(); return 1'); await nap(900); await B.screenshot(path.join(shotsDir, 'device-b-after-sync.png')); }

    // ------------------------------------------- an edit travels B -> A
    await B.run('const t = state.tabs.find(x => x.content === "first note from A"); t.content = "first note, edited on B"; t.name = "Alpha"; t.custom = true; if (activeTab() && activeTab().id === t.id) setEditorText(t.content); scheduleSave(); return 1;');
    await nap(900);
    await syncNow(B);
    await syncNow(A);
    await nap(500);
    const tA = await tabsOf(A);
    check('the edit made on B shows up on A', tA.some((t) => t.content === 'first note, edited on B'), JSON.stringify(tA.map((t) => t.content)));

    // --------------------- a note being typed in is not overwritten by a sync
    const target = await A.run('const t = state.tabs.find(x => x.content === "second note from A"); state.activeId = t.id; renderTabs(); setEditorText(t.content); editorEl.focus(); placeCaretEnd(); return t.id;');
    await B.run('const t = state.tabs.find(x => x.content === "second note from A"); t.content = "second note, B changed it"; scheduleSave(); return 1;');
    await nap(900);
    await syncNow(B);
    // A types into that very note, and the keystroke has not been saved yet
    await A.run('const t = state.tabs.find(x => x.id === ' + JSON.stringify(target) + '); t.content = "second note from A, plus typing"; setEditorText(t.content); scheduleSave(); return 1;');
    const typing = syncNow(A);                         // the sync lands in the middle of it
    await typing;
    const mid = await A.run('return state.tabs.find(x => x.id === ' + JSON.stringify(target) + ').content;');
    check('text typed on A survives a sync that arrives mid-typing', mid.includes('plus typing'), mid);
    await nap(900); await syncNow(A); await syncNow(B); await syncNow(A); await nap(400);
    const after = await tabsOf(A);
    const everyText = after.map((t) => t.content).join('\n');
    let dbg = JSON.stringify(after.map((t) => t.name + ': ' + t.content));
    if (!(everyText.includes('plus typing') && everyText.includes('B changed it'))) {
      const jr = JSON.parse(fs.readFileSync(path.join(dirA, 'promptpad-sync.json'), 'utf8'));
      const k = Object.keys(jr.recs).find((x) => x.indexOf(target) >= 0);
      const nf = mock.files().find((f) => f.name.indexOf(target) >= 0);
      const disk = JSON.parse(fs.readFileSync(path.join(dirA, 'promptpad-data.json'), 'utf8'));
      const dt = (disk.notes.tabs || []).find((x) => x.id === target);
      dbg += ' || disk-note=' + JSON.stringify(dt && dt.content) + ' || renderer=' + JSON.stringify(await A.run('const t = state.tabs.find(x => x.id === ' + JSON.stringify(target) + '); return { c: t && t.content, active: state.activeId === ' + JSON.stringify(target) + ', ed: editorEl.textContent };')) +
        ' || journal[' + k + ']=' + JSON.stringify(jr.recs[k]) +
        ' || cloud=' + (nf ? nf.data.toString().slice(0, 300) : 'none') +
        ' || logs=' + A.logs().split('\n').filter((l) => /\[sync\]/.test(l)).slice(-14).join(' ## ');
    }
    check('and after it settles, both versions are still there (as the note and a conflict copy)',
      everyText.includes('plus typing') && everyText.includes('B changed it'), dbg);
    if (shotsDir) { await A.run('closeSettings(); return 1'); await nap(500); await A.screenshot(path.join(shotsDir, 'device-a-conflict.png')); }

    // ------------------------------------------------ a deletion travels
    await B.run('const t = state.tabs.find(x => x.content === "third note from A"); closeTab(t.id); return 1;');
    await nap(900);
    const dB = await syncNow(B); const dA = await syncNow(A); await nap(400);
    const gone = (await tabsOf(A)).some((t) => t.content === 'third note from A');
    let why = '';
    if (gone) {
      const tombs = mock.files().filter((f) => f.name.startsWith('pp.n.')).map((f) => f.name.slice(-14) + ':' + (/"x":1/.test(f.data.toString()) ? 'tomb' : 'live'));
      why = 'B:' + dB + ' A:' + dA + ' files:' + tombs.join(',') + ' B-left:' + (await tabsOf(B)).map((t) => t.content).join('/');
    }
    check('a note closed on B is gone from A', !gone, why);

    if (shotsDir) {
      await A.run('window.resizeTo(700, 640); setLanguage("fa"); openSettings(); setSettingsPane("account"); return 1');
      await nap(900);
      await A.screenshot(path.join(shotsDir, 'account-fa.png'));
      await A.run('setLanguage("en"); closeSettings(); return 1');
    }

    // ------------------------------------- Google stops honouring the sign-in
    mock.revokeAll(); mock.expireAccessTokens();
    const lost = await syncNow(A);
    check('a sign-in Google no longer honours is reported, not retried forever', lost.startsWith('auth'), lost);
    const reauth = await A.run('openSettings(); setSettingsPane("account"); await new Promise(r => setTimeout(r, 400)); const b = document.getElementById("googleReauthBtn"); return { shown: !b.classList.contains("hidden"), status: document.getElementById("acctStatusText").textContent, dot: document.getElementById("settingsBtn").classList.contains("has-alert") };');
    check('the pane offers "Sign in again" and the settings button gets a dot', reauth.shown && reauth.dot && /signed this device out/.test(reauth.status), JSON.stringify(reauth));
    try { fs.unlinkSync(urlA); } catch (e) { /* none */ }
    const again = A.run('document.getElementById("googleReauthBtn").click(); return true;');
    for (let i = 0; i < 60 && !fs.existsSync(urlA); i++) await nap(150);
    await fetch(fs.readFileSync(urlA, 'utf8'), { redirect: 'follow' });
    await again;
    await A.waitFor('document.getElementById("googleReauthBtn").classList.contains("hidden")', 20000);
    const back = await syncNow(A);
    check('signing in again brings sync back with nothing lost', back.startsWith('idle') && (await tabsOf(A)).length >= 3, back);

    // ----------------------------------------------------------- sign out
    await A.run('openSettings(); setSettingsPane("account"); return 1');
    const out = await A.run('const s = await window.api.googleSignOut(); return { signedIn: s.signedIn };');
    check('sign-out signs out and revokes', out.signedIn === false && mock.S.revoked.size >= 1);
    check('and removes the saved credentials', !fs.existsSync(path.join(dirA, 'promptpad-google.json')));
    const leftover = (await tabsOf(A)).length;
    check('the notes stay on the device after signing out', leftover >= 3, String(leftover));

    const errsA = A.consoleErrors.filter((e) => !/Autofill|favicon/i.test(e));
    const errsB = B.consoleErrors.filter((e) => !/Autofill|favicon/i.test(e));
    check('no renderer errors on either side', errsA.length + errsB.length === 0, errsA.concat(errsB).join(' | '));

    // ------------- a build with no Google client id shows no Account tab at all
    const C = await launch({ dataDir: mk('C'), port: 9343, show: false, env: { PP_GOOGLE_TEST: JSON.stringify({ clientId: '' }) } });
    try {
      await C.waitFor('typeof activeTab === "function" && !!activeTab() && typeof window.ppAccountInit === "function"', 40000);
      await nap(1500);
      const bare = await C.run('const t = document.querySelector(\'.set-tab[data-pane="account"]\'); const st = await window.api.googleStatus(); return { hidden: t.classList.contains("hidden"), configured: st.configured, signedIn: st.signedIn };');
      check('with no Google client id the Account tab is not shown', bare.hidden && bare.configured === false && !bare.signedIn, JSON.stringify(bare));
      check('and that build starts cleanly', C.consoleErrors.length === 0, C.consoleErrors.join(' | '));
    } finally { await C.close(); }
  } catch (e) {
    check('driver ran to the end', false, e && e.stack || String(e));
    if (A) console.log('--- A log tail ---\n' + A.logs().slice(-2500));
    if (B) console.log('--- B log tail ---\n' + B.logs().slice(-2500));
  } finally {
    if (A) await A.close();
    if (B) await B.close();
    await mock.stop();
  }
  const bad = results.filter((r) => r.startsWith('FAIL')).length;
  console.log('\n' + (results.length - bad) + ' passed, ' + bad + ' failed');
  process.exit(bad ? 1 : 0);
}

main();
