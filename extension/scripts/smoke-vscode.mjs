#!/usr/bin/env node
// Real-window smoke for the setup wizard: `npm run smoke:vscode`.
//
// Needs a desktop and a local VS Code, so it is NOT part of `./jobs verify`.
// Installs the distribution VSIX into a throwaway profile, opens the wizard in
// a real VS Code window, attaches over CDP, and checks what a fake
// `acquireVsCodeApi` cannot: the script runs under the real CSP, clicks reach
// the extension host, the rail navigates, Continue works, and the Scan step
// shows plain rows (never JSON).
//
// Usage: node scripts/smoke-vscode.mjs [--vsix <path>] [--out <dir>] [--keep]
// Env:   JOBS_VSCODE=<path to Code.exe / code>   (default: found on PATH / usual spots)
//
// Safety: it only deletes the temp dirs it created (mkdtemp, under os.tmpdir()),
// and only stops the process tree it spawned (identified by pid, and by its own
// --user-data-dir). Another VS Code window is never touched.

import '../../scripts/use-data-tmp.mjs'; // JOBS_DATA_DIR (opt-in): the temp root moves to $JOBS_DATA_DIR/tmp before anything reads os.tmpdir()
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const labRoot = path.resolve(here, '..', '..');
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);

const pkgVersion = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8')).version;
const vsix = path.resolve(opt('--vsix', path.join(labRoot, 'dist', `jobs-${pkgVersion}.vsix`)));
const outDir = path.resolve(opt('--out', path.join(labRoot, 'extension', 'test-output', 'smoke-vscode')));
const keep = args.includes('--keep');

const failures = [];
const log = (m) => console.log(`[smoke] ${m}`);
const check = (ok, what, extra = '') => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${what}${extra ? ` - ${extra}` : ''}`);
  if (!ok) failures.push(what);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findCode() {
  const candidates = [];
  if (process.env.JOBS_VSCODE) candidates.push(process.env.JOBS_VSCODE);
  if (process.platform === 'win32') {
    for (const base of [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code'), 'C:\\Program Files\\Microsoft VS Code']) {
      if (base) candidates.push(path.join(base, 'Code.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Visual Studio Code.app/Contents/MacOS/Electron');
  } else {
    candidates.push('/usr/share/code/code', '/usr/bin/code');
  }
  return candidates.find((c) => fs.existsSync(c));
}

/** The CLI that installs extensions: `bin/code(.cmd)` next to the executable. */
function cliFor(exe) {
  const dir = path.dirname(exe);
  if (process.platform === 'win32') return { cmd: path.join(dir, 'bin', 'code.cmd'), shell: true };
  if (process.platform === 'darwin') return { cmd: path.join(dir, '..', 'Resources', 'app', 'bin', 'code'), shell: false };
  return { cmd: exe, shell: false };
}

// ---- minimal CDP over the browser websocket (Node's global WebSocket) -------

class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.id = 0;
    this.pending = new Map();
    this.listeners = [];
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error('CDP websocket error'));
    });
    this.ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? rej(new Error(`${msg.error.message}`)) : res(msg.result);
      } else if (msg.method) {
        for (const l of this.listeners) l(msg);
      }
    };
  }
  send(method, params = {}, sessionId) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  on(fn) {
    this.listeners.push(fn);
  }
  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function getJson(port, p) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`);
  return r.json();
}

async function waitFor(fn, what, ms = 60000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}${last ? ` (${last.message})` : ''}`);
}

async function main() {
  const exe = findCode();
  if (!exe) throw new Error('VS Code not found; set JOBS_VSCODE to Code.exe');
  if (!fs.existsSync(vsix)) throw new Error(`VSIX not found: ${vsix}`);
  fs.mkdirSync(outDir, { recursive: true });

  const made = [];
  const mk = (p) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), p));
    made.push(d);
    return d;
  };
  const extDir = mk('jobs-smoke-ext-');
  const dataDir = mk('jobs-smoke-data-');
  const wsDir = mk('jobs-smoke-ws-');
  // A fake `gh` on the launched VS Code's PATH only (never installed anywhere): signed in as "smoke-user".
  const fakeBin = mk('jobs-smoke-bin-');
  if (process.platform === 'win32') {
    // A small native gh.exe (a .exe is what winget installs), compiled with the lab's rustc.
    const built = spawnSync('rustc', [path.join(here, 'fake-gh.rs'), '-o', path.join(fakeBin, 'gh.exe')], { encoding: 'utf8' });
    check(built.status === 0, 'fake gh.exe is built', (built.stderr || '').slice(0, 200));
  } else {
    const sh = path.join(fakeBin, 'gh');
    fs.copyFileSync(path.join(here, 'fake-gh.sh'), sh);
    fs.chmodSync(sh, 0o755);
  }
  fs.writeFileSync(path.join(wsDir, 'README.md'), '# smoke workspace\n');
  fs.mkdirSync(path.join(dataDir, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'User', 'settings.json'),
    JSON.stringify({
      'workbench.startupEditor': 'none',
      'security.workspace.trust.enabled': false,
      'update.mode': 'none',
      'telemetry.telemetryLevel': 'off',
      'workbench.tips.enabled': false,
      'extensions.autoUpdate': false,
    }),
  );

  let child;
  let cdp;
  try {
    log(`VS Code: ${exe}`);
    log(`VSIX: ${vsix}`);
    const cli = cliFor(exe);
    const q = (s) => (cli.shell ? `"${s}"` : s);
    const inst = spawnSync(
      q(cli.cmd),
      ['--install-extension', q(vsix), '--extensions-dir', q(extDir), '--user-data-dir', q(dataDir), '--force'],
      { encoding: 'utf8', shell: cli.shell, timeout: 180000, env: (() => { const e = { ...process.env }; delete e.ELECTRON_RUN_AS_NODE; return e; })() },
    );
    log(`install: ${(inst.stdout || '').trim().split('\n').pop()} ${(inst.stderr || '').trim().split('\n').pop()}`);
    check(inst.status === 0, 'VSIX installs into the throwaway profile');

    // The page under test must be the page the VSIX ships, not the lab source.
    const installed = fs.readdirSync(extDir).find((d) => /(^|\.)jobs-\d/.test(d));
    const shipped = installed ? fs.readFileSync(path.join(extDir, installed, 'dist', 'extension.js'), 'utf8') : '';
    check(shipped.includes('acquireVsCodeApi') && shipped.includes('jobs.openWizard'), 'installed extension.js contains the wizard');

    // A parent that is itself an Electron/Node host leaks this and turns Code.exe into plain node.
    const cleanEnv = { ...process.env };
    delete cleanEnv.ELECTRON_RUN_AS_NODE;
    cleanEnv.PATH = fakeBin + path.delimiter + (process.env.PATH ?? '');
    if (process.platform === 'win32') cleanEnv.Path = cleanEnv.PATH;
    const port = 9300 + Math.floor(Math.random() * 500);
    child = spawn(
      exe,
      [wsDir, '--extensions-dir', extDir, '--user-data-dir', dataDir, `--remote-debugging-port=${port}`, '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--new-window', '--disable-gpu-sandbox'],
      { stdio: ['ignore', 'pipe', 'pipe'], detached: false, env: cleanEnv },
    );
    let childLog = '';
    child.stdout.on('data', (d) => (childLog += String(d)));
    child.stderr.on('data', (d) => (childLog += String(d)));
    child.on('exit', (code) => log(`VS Code process exited (${code})`));
    log(`launched pid ${child.pid} (user-data-dir ${dataDir})`);

    const version = await waitFor(() => getJson(port, '/json/version'), 'CDP endpoint').catch((e) => {
      throw new Error(`${e.message}
${childLog.slice(-800)}`);
    });
    cdp = new Cdp(version.webSocketDebuggerUrl);
    await cdp.ready;

    const events = [];
    cdp.on((m) => {
      if (m.method === 'Runtime.consoleAPICalled') events.push({ kind: `console.${m.params.type}`, text: m.params.args.map((a) => a.value ?? a.description ?? '').join(' '), session: m.sessionId });
      if (m.method === 'Runtime.exceptionThrown') events.push({ kind: 'exception', text: m.params.exceptionDetails?.exception?.description ?? m.params.exceptionDetails?.text, session: m.sessionId });
      if (m.method === 'Log.entryAdded') events.push({ kind: `log.${m.params.entry.level}`, text: m.params.entry.text, url: m.params.entry.url, session: m.sessionId });
    });

    // Attach to every target, flattened, so webview frames show up as sessions.
    const sessions = new Map(); // sessionId -> targetInfo
    cdp.on((m) => {
      if (m.method === 'Target.targetInfoChanged') {
        for (const [k, v] of sessions) if (v.targetId === m.params.targetInfo.targetId) sessions.set(k, m.params.targetInfo);
      }
      if (m.method === 'Target.attachedToTarget') {
        const sid = m.params.sessionId;
        sessions.set(sid, m.params.targetInfo);
        for (const d of ['Runtime.enable', 'Log.enable', 'Page.enable']) cdp.send(d, {}, sid).catch(() => {});
        cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sid).catch(() => {});
        cdp.send('Runtime.runIfWaitingForDebugger', {}, sid).catch(() => {});
      }
    });
    await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    for (const t of (await cdp.send('Target.getTargets')).targetInfos) {
      if (t.type === 'page') cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true }).catch(() => {});
    }

    const workbench = await waitFor(() => [...sessions.entries()].find(([, t]) => t.type === 'page' && /workbench/.test(t.url)), 'workbench target', 90000);
    const wbSid = workbench[0];
    const shot = async (name) => {
      const r = await cdp.send('Page.captureScreenshot', { format: 'png' }, wbSid);
      const file = path.join(outDir, `${name}.png`);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      log(`screenshot ${file}`);
      return file;
    };
    await cdp.send('Page.bringToFront', {}, wbSid).catch(() => {});

    // The wizard opens by itself on first run; fall back to the palette.
    const evalIn = async (sid, expression) => {
      // Inside a webview the page is the nested #active-frame document; `document` is rebound to it.
      const wrapped = `(function (document) { return ${expression}; })((document.getElementById('active-frame') || {}).contentDocument || document)`;
      const r = await cdp.send('Runtime.evaluate', { expression: sessions.get(sid)?.type === 'iframe' ? wrapped : expression, returnByValue: true, awaitPromise: true }, sid);
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value;
    };
    const findFrame = () => {
      for (const [sid, t] of sessions) {
        if (t.type === 'iframe' && /vscode-webview|fake\.html|index\.html\?/.test(t.url)) {
          return sid;
        }
      }
      return undefined;
    };
    // The content frame is the iframe that holds #app.
    const contentSession = async () => {
      for (const [sid, t] of sessions) {
        if (t.type !== 'iframe') continue;
        try {
          if (await evalIn(sid, "!!document.getElementById('app') && !!document.querySelector('.wz-rail-item, .wz')")) return sid;
        } catch {}
      }
      return undefined;
    };

    // First run opens the wizard by itself; give it time before falling back to the palette.
    let sid = await waitFor(contentSession, 'auto-opened wizard', 25000).catch(() => undefined);
    if (!sid) {
      log('wizard did not auto-open; using the command palette');
      const key = (type, k, code, mods = 0, vk) => cdp.send('Input.dispatchKeyEvent', { type, key: k, code, modifiers: mods, windowsVirtualKeyCode: vk }, wbSid);
      await key('rawKeyDown', 'F1', 'F1', 0, 112);
      await key('keyUp', 'F1', 'F1', 0, 112);
      await sleep(800);
      await cdp.send('Input.insertText', { text: 'J.O.B.S: Open Setup Wizard' }, wbSid);
      await sleep(800);
      await key('rawKeyDown', 'Enter', 'Enter', 0, 13);
      await key('keyUp', 'Enter', 'Enter', 0, 13);
    }
    sid = await waitFor(contentSession, 'wizard webview content frame', 60000).catch(async (e) => {
      await shot('00-no-wizard');
      log(`targets: ${JSON.stringify([...sessions.values()].map((t) => [t.type, t.url.slice(0, 90)]))}`);
      throw e;
    });
    check(true, 'wizard webview opened in a real VS Code window');
    await sleep(1500);
    await shot('01-wizard-opened');

    // Is the page script alive? It is only if the extension host answered `ready`
    // with a rendered view, and the rail exists.
    const rail = () => evalIn(sid, "[...document.querySelectorAll('.wz-rail-item')].map(b => ({t: b.textContent.trim().replace(/\\s+/g,' '), c: b.dataset.control, a: b.dataset.arg}))");
    const items = await waitFor(async () => {
      const r = await rail();
      return r.length ? r : undefined;
    }, 'rail items');
    check(items.length >= 8, 'rail lists the setup steps', `${items.length} items`);
    const now = () => evalIn(sid, "document.querySelector('.wz') && document.querySelector('.wz').dataset.now");
    const h2 = () => evalIn(sid, "(document.querySelector('.wz-step:not([hidden]) h2')||{}).textContent");

    const startNow = await now();
    const startTitle = await h2();
    log(`opens on step ${startNow}: ${startTitle}`);

    // Real mouse click on a later rail item (CDP input, not element.click()).
    const clickEl = async (selector) => {
      // Poll for the element (bounded) instead of trusting a fixed wait: under load the step can render late.
      const box = await waitFor(
        () => evalIn(sid, `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({block:'center'}); const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.x + r.width/2, y: r.y + r.height/2 } : null; })()`),
        `element ${selector}`,
        20000,
      );
      // Coordinates are frame-local; map to the workbench through the iframe's own offset.
      const off = await frameOffset(sid);
      const x = box.x + off.x;
      const y = box.y + off.y;
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 }, wbSid);
      }
    };
    const frameOffset = async (frameSid) => {
      // Webview content is nested iframes; sum each ancestor frame's rect via window.frameElement where reachable,
      // otherwise fall back to locating the outer <iframe> in the workbench by its src id.
      const info = sessions.get(frameSid);
      const m = /vscode-webview:\/\/([^/]+)/.exec(info.url) ?? [];
      const r = await evalIn(wbSid, `(() => { const f = [...document.querySelectorAll('iframe.webview, iframe')].find(i => i.src.includes(${JSON.stringify(m[1] ?? 'vscode-webview')})) ; if (!f) return {x:0,y:0}; const b = f.getBoundingClientRect(); return {x:b.x,y:b.y}; })()`);
      return r;
    };

    // Rail: click step 3 (index 2).
    const target = items[2];
    const before = await now();
    await clickEl(`.wz-rail-item[data-arg="${target.a}"]`);
    await sleep(1500);
    const after = await now();
    await shot('02-after-rail-click');
    check(after !== before, 'clicking a rail item navigates', `${before} -> ${after} (${target.t})`);

    // Go to Scan (first step) and read the rows.
    await clickEl(`.wz-rail-item[data-arg="${items[0].a}"]`);
    await sleep(1500);
    const scanText = await evalIn(sid, "(document.querySelector('.wz-step:not([hidden])')||document.body).innerText");
    await shot('03-scan-step');
    const rows = await evalIn(sid, "document.querySelectorAll('.wz-step:not([hidden]) .wz-result, .wz-step:not([hidden]) .wz-list li').length");
    check(rows > 0, 'Scan step shows rows', `${rows} rows`);
    check(!/[{}\[\]]|\[object|":\s|undefined|NaN/.test(scanText), 'Scan step has no JSON/object text', JSON.stringify(scanText.slice(0, 160)));

    // Continue moves forward.
    const beforeC = await now();
    const hasContinue = await evalIn(sid, "!![...document.querySelectorAll('button')].find(b => /continue|next/i.test(b.textContent))");
    if (hasContinue) {
      await clickEl('.wz-step:not([hidden]) button[data-control="next"]');
      await sleep(1500);
      const afterC = await now();
      await shot('04-after-continue');
      check(afterC !== beforeC, 'Continue advances to the next step', `${beforeC} -> ${afterC}`);
    } else {
      check(false, 'a Continue button exists on the Scan step');
    }

    // GitHub step with a fake gh on PATH: the check reads the signed-in account and host from gh's own words.
    const ghItem = items.find((i) => /github/i.test(i.t));
    if (ghItem) {
      await clickEl(`.wz-rail-item[data-arg="${ghItem.a}"]`);
      await sleep(1200);
      await clickEl('.wz-step:not([hidden]) button[data-control="githubCheck"]');
      const ghText = await waitFor(async () => {
        const t = await evalIn(sid, "(document.querySelector('.wz-step:not([hidden])')||document.body).innerText");
        return /smoke-user/.test(t) ? t : undefined;
      }, 'GitHub check result', 30000).catch(() => '');
      await shot('05-github-fake-gh');
      check(/signed in to github.com as smoke-user/i.test(ghText), 'GitHub step shows the signed-in account and host from the fake gh', JSON.stringify(ghText.slice(-200)));
    } else {
      check(false, 'the rail has a GitHub step');
    }

    await sleep(500);
    const bad = events.filter((e) => /^(exception|log\.error)$/.test(e.kind) || /Content Security Policy|Refused to/i.test(e.text || ''));
    check(bad.length === 0, 'no webview exceptions or CSP violations', bad.map((b) => `${b.kind}: ${b.text}`).join(' | ').slice(0, 400));
    fs.writeFileSync(path.join(outDir, 'console.json'), JSON.stringify(events, null, 2));
    log(`console events: ${path.join(outDir, 'console.json')} (${events.length})`);
  } finally {
    if (cdp) cdp.close();
    if (child?.pid) {
      // Only the tree this script spawned; nothing is matched by name.
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else {
        try {
          process.kill(child.pid, 'SIGTERM');
        } catch {}
      }
      await sleep(2000);
    }
    if (!keep) {
      for (const d of made) {
        // Guard: only a mkdtemp dir this run created, directly under the OS temp dir.
        if (path.dirname(d) === os.tmpdir() && /jobs-smoke-(ext|data|ws|bin)-/.test(path.basename(d))) {
          try {
            fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
          } catch (e) {
            log(`could not remove ${d}: ${e.message}`);
          }
        }
      }
    }
  }
}

main()
  .then(() => {
    console.log(failures.length ? `\nSMOKE FAILED: ${failures.join('; ')}` : '\nSMOKE OK');
    process.exit(failures.length ? 1 : 0);
  })
  .catch((e) => {
    console.error(`\nSMOKE ERROR: ${e.stack || e.message}`);
    process.exit(2);
  });
