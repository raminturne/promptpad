// Just enough Chrome DevTools Protocol to drive a running PromptPad from a test:
// attach to the renderer page, evaluate JavaScript in it, take a screenshot.
//
//   const app = await launch({ dataDir, port: 9333, env: { ... } });
//   await app.eval('1 + 1');
//   await app.close();
//
// Uses Node's built-in WebSocket and fetch; no packages.
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const nap = (ms) => new Promise((r) => setTimeout(r, ms));

async function launch({ dataDir, port, env = {}, args = [], show = true }) {
  const electron = require(path.join(ROOT, 'node_modules', 'electron'));
  const childEnv = Object.assign({}, process.env, env);
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const logs = [];
  // A window that is hidden or covered by another is throttled by Chromium: timers
  // stretch from 350 ms to a second or more, which makes debounced saves land
  // late and a test flaky. Turn all of that off for a driven run.
  const quiet = ['--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows'];
  const child = spawn(electron, [ROOT, '--pp-data-dir=' + dataDir, '--remote-debugging-port=' + port,
    '--enable-logging=stderr'].concat(quiet, show ? [] : ['--pp-test-hidden'], args),
  { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => logs.push(String(d)));
  child.stderr.on('data', (d) => logs.push(String(d)));
  let exited = false;
  child.on('exit', () => { exited = true; });

  // wait for the DevTools endpoint and the page
  let target = null;
  for (let i = 0; i < 150 && !target; i++) {
    if (exited) throw new Error('PromptPad exited early:\n' + logs.join('').slice(-1500));
    try {
      const list = await (await fetch('http://127.0.0.1:' + port + '/json')).json();
      target = list.find((t) => t.type === 'page' && /index\.html/.test(t.url));
    } catch (e) { /* not up yet */ }
    if (!target) await nap(200);
  }
  if (!target) throw new Error('no renderer page appeared');

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const waiting = new Map();
  const consoleErrors = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) { waiting.get(msg.id)(msg); waiting.delete(msg.id); }
    else if (msg.method === 'Runtime.exceptionThrown') consoleErrors.push(msg.params.exceptionDetails.text + ' ' + ((msg.params.exceptionDetails.exception || {}).description || ''));
    else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      consoleErrors.push(msg.params.args.map((a) => a.value || a.description || '').join(' '));
    }
  };
  const send = (method, params = {}, timeout = 30000) => new Promise((resolve, reject) => {
    const myId = ++id;
    const t = setTimeout(() => { waiting.delete(myId); reject(new Error('CDP timeout: ' + method)); }, timeout);
    waiting.set(myId, (msg) => { clearTimeout(t); msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result); });
    ws.send(JSON.stringify({ id: myId, method, params }));
  });
  await send('Runtime.enable');

  const evaluate = async (expression, timeout) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeout);
    if (r.exceptionDetails) {
      throw new Error('page error: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
    }
    return r.result.value;
  };

  return {
    eval: evaluate,
    // run a statement block and return its value
    run: (src, timeout) => evaluate('(async () => {\n' + src + '\n})()', timeout),
    send,
    logs: () => logs.join(''),
    consoleErrors,
    async screenshot(file, clip) {
      const r = await send('Page.captureScreenshot', Object.assign({ format: 'png' }, clip ? { clip: Object.assign({ scale: 1 }, clip) } : {}), 20000);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      return file;
    },
    async waitFor(expr, ms = 15000) {
      const t0 = Date.now();
      let last;
      while (Date.now() - t0 < ms) {
        try { last = await evaluate(expr); if (last) return last; } catch (e) { last = e; }
        await nap(150);
      }
      throw new Error('timed out waiting for: ' + expr + (last instanceof Error ? ' (' + last.message + ')' : ''));
    },
    async close() {
      try { ws.close(); } catch (e) { /* ignore */ }
      try { child.kill(); } catch (e) { /* ignore */ }
      await nap(600);
      if (process.platform === 'win32') { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F']); } catch (e) { /* ignore */ } }
    }
  };
}

module.exports = { launch, nap };
