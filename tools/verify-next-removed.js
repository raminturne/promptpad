// The Next and Next Light themes were withdrawn after 4.3. This checks, in the
// real app, that nothing of them is left and that people who were on them land
// somewhere sensible:
//
//   node tools/verify-next-removed.js
//
//   - the theme table has no Next / Next Light, and no title-bar day/night switch
//   - a saved theme of `next` becomes Mono, `nextlight` becomes Paper
//   - starred / recent / seen lists lose them
//   - a brand-new install opens on Mono
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch } = require('./lib-cdp');

const results = [];
const check = (name, ok, extra) => {
  results.push((ok ? 'PASS  ' : 'FAIL  ') + name + (ok || !extra ? '' : '  -- ' + extra));
  console.log(results[results.length - 1]);
};

async function boot(settings, port) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-nx-'));
  if (settings) fs.writeFileSync(path.join(dir, 'promptpad-data.json'), JSON.stringify({ settings }));
  const app = await launch({ dataDir: dir, port });
  await app.waitFor('typeof activeTab === "function" && !!activeTab() && !!settings && typeof settings.theme === "string"', 40000);
  return app;
}

(async () => {
  let app = null;
  try {
    app = await boot({ theme: 'next', favThemes: ['next', 'mono'], recentThemes: ['nextlight', 'forest'], seenThemes: ['next', 'nextlight'] }, 9351);
    const a = await app.run('return { theme: settings.theme, fav: settings.favThemes, recent: settings.recentThemes, seen: settings.seenThemes, keys: Object.keys(PP_THEMES), sw: !!document.getElementById("themeSwitchBtn"), cls: document.querySelector(".app").className };');
    check('the theme table has neither Next nor Next Light', !a.keys.includes('next') && !a.keys.includes('nextlight'), a.keys.slice(0, 20).join(','));
    check('no day/night switch in the title bar', a.sw === false);
    check('a saved theme of Next becomes Mono', a.theme === 'mono', a.theme);
    check('and Next disappears from starred, recent and seen lists',
      !JSON.stringify([a.fav, a.recent, a.seen]).includes('next'), JSON.stringify([a.fav, a.recent, a.seen]));
    check('no fx-next class on the app', !/fx-next/.test(a.cls), a.cls);
    const browser = await app.run('openSettings(); setSettingsPane("theme"); await new Promise(r => setTimeout(r, 600)); return Array.from(document.querySelectorAll(".tb-card")).map(c => c.dataset.theme);');
    check('the theme browser lists no Next card', !browser.includes('next') && !browser.includes('nextlight') && browser.length > 40, browser.length + ' cards');
    check('no renderer errors', app.consoleErrors.length === 0, app.consoleErrors.join(' | '));
    await app.close(); app = null;

    app = await boot({ theme: 'nextlight' }, 9352);
    const b = await app.run('return settings.theme + "|" + document.querySelector(".app").className;');
    check('a saved theme of Next Light becomes Paper', b.startsWith('paper|') && /theme-light/.test(b), b);
    await app.close(); app = null;

    app = await boot(null, 9353);
    const c = await app.run('return settings.theme;');
    check('a brand-new install opens on Mono', c === 'mono', c);
  } catch (e) {
    check('driver ran to the end', false, e && e.stack || String(e));
  } finally {
    if (app) await app.close();
  }
  const bad = results.filter((r) => r.startsWith('FAIL')).length;
  console.log('\n' + (results.length - bad) + ' passed, ' + bad + ' failed');
  process.exit(bad ? 1 : 0);
})();
