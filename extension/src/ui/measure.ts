// Layout measurement in a real (headless) browser: text/orb non-overlap for the
// pipeline view. The layout rules are CSS, so the only honest check is the
// computed boxes. One browser launch measures every state x theme x width by
// loading each page in an iframe of the simulated width (iframes, unlike a
// headless window, can be narrower than ~500px). Dev/test tooling only.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HARNESS_THEMES, harnessPage, type HarnessView } from './harness.js';

/** The lab's pinned chrome-headless-shell (extension/.cache/browsers, installed by scripts/install-browser.mjs). */
function pinnedBrowser(): string | undefined {
  const root = path.resolve(__dirname, '..', '..', '.cache', 'browsers', 'chrome-headless-shell');
  const exe = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
  try {
    for (const build of fs.readdirSync(root).sort().reverse()) {
      for (const sub of fs.readdirSync(path.join(root, build))) {
        const p = path.join(root, build, sub, exe);
        if (fs.existsSync(p)) return p;
      }
    }
  } catch {
    /* not installed */
  }
  return undefined;
}

/** Pinned shell first (immune to the user's open desktop browsers), then JOBS_BROWSER, then desktop browsers as a last resort. */
export function findBrowser(): string | undefined {
  const pinned = pinnedBrowser();
  if (pinned) return pinned;
  const candidates = [
    process.env.JOBS_BROWSER,
    // Chrome before Edge: on Windows a headless Edge hands off to an already-open Edge and exits 0 with no
    // output even with its own profile, while a headless Chrome with its own profile does not.
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  return candidates.find((c) => c && fs.existsSync(c));
}

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Deletes a directory this process created with mkdtemp, retrying on the EPERM/EBUSY a just-exited
 * browser leaves behind on Windows (it still holds profile files for a moment). Refuses anything that
 * is not a `jobs-*` mkdtemp dir directly under the OS temp dir, so it can never delete anything else.
 * Never throws: a leftover temp dir must not fail a measurement.
 */
export function removeOwnTempDir(dir: string, attempts = 25, delayMs = 200): boolean {
  if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir()) || !path.basename(dir).startsWith('jobs-')) throw new Error(`refusing to delete ${dir}: not a jobs-* mkdtemp dir`);
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch (e) {
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '')) return false;
      sleepSync(delayMs);
    }
  }
  return false;
}

/**
 * One headless browser at a time, across test files (node --test runs files in parallel processes).
 * A lock directory under the OS temp dir (mkdir is atomic); a lock older than the longest run is stale.
 */
export function withBrowserLock<T>(fn: () => T, timeoutMs = 300_000): T {
  const lock = path.join(os.tmpdir(), 'jobs-browser-lock');
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 180_000) fs.rmdirSync(lock);
      } catch {
        /* released or taken by someone else in the meantime */
      }
      if (Date.now() > end) throw new Error('timed out waiting for the browser lock');
      sleepSync(150);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(lock);
    } catch {
      /* already gone */
    }
  }
}

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Measurement {
  id: string;
  /** The orb's box (its whole SVG, halo included). */
  orb: Box | null;
  /** Every line box of the headline and detail, and every action button. */
  text: Box[];
  /** The page's own horizontal overflow, in px (scrollWidth - clientWidth). */
  overflowX: number;
  /** Heights of the top pane and of the whole pane stack (null on pages without panes). */
  panes: { now: number; total: number } | null;
  /** Declared @font-face rules, and how many of them had actually loaded when the page was measured. */
  fonts: { declared: number; loaded: number };
  /** Left edge (x) of every Mechanism row's prompt cell and model cell, in document order (empty on other pages). */
  columns: { file: number[]; model: number[] };
}

export function overlaps(a: Box, b: Box, eps = 0.5): boolean {
  return a.x < b.x + b.w - eps && b.x < a.x + a.w - eps && a.y < b.y + b.h - eps && b.y < a.y + a.h - eps;
}

/** Text boxes that intersect the orb's box. Empty means text and halo are clear. */
export function collisions(m: Measurement): Box[] {
  return m.orb ? m.text.filter((t) => overlaps(t, m.orb as Box)) : [];
}

const MEASURE_SCRIPT = `
(function () {
  const box = (r) => ({ x: r.left, y: r.top, w: r.width, h: r.height });
  function run() {
    const orbEl = document.querySelector('.orb');
    const text = [];
    for (const sel of ['#headline', '#detail']) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const range = document.createRange();
      range.selectNodeContents(el);
      for (const q of range.getClientRects()) if (q.width > 0) text.push(box(q));
    }
    document.querySelectorAll('#actions button').forEach((b) => text.push(box(b.getBoundingClientRect())));
    const now = document.getElementById('pane-now'); const all = document.getElementById('panes');
    const panes = now && all ? { now: now.getBoundingClientRect().height, total: all.getBoundingClientRect().height } : null;
    const de = document.documentElement;
    const faces = document.fonts ? Array.from(document.fonts) : [];
    const fonts = { declared: faces.length, loaded: faces.filter((f) => f.status === 'loaded').length };
    const xs = (sel) => Array.from(document.querySelectorAll(sel)).map((e) => e.getBoundingClientRect().left);
    const columns = { file: xs('.stage[data-role] .file'), model: xs('.stage[data-role] .model') };
    parent.postMessage({ measure: window.name, columns, orb: orbEl ? box(orbEl.getBoundingClientRect()) : null, text, overflowX: de.scrollWidth - de.clientWidth, panes, fonts }, '*');
  }
  // Web fonts load lazily (font-display: swap), and document.fonts.ready can resolve before
  // a face has even been requested, so a measurement could be taken in the fallback font.
  // Request every declared face explicitly, wait for all of them, then measure after a short settle. A face that fails to load is reported (fonts.loaded < fonts.declared), never hidden.
  const go = () => setTimeout(run, 150);
  if (document.fonts) {
    Promise.allSettled(Array.from(document.fonts).map((f) => f.load())).then(() => document.fonts.ready).then(go, go);
  } else go();
})();`;

/**
 * Measurement pages carry their fonts as data: URIs. Fetching 3 faces per frame from file:// across 49
 * frames races the browser's virtual-time clock under CPU load (it dumped the DOM while the last few
 * frames were still waiting on a font fetch); a data: font needs no fetch, so the clock cannot outrun it.
 * Same bytes, so the same metrics.
 */
function inlineFonts(doc: string): string {
  return doc
    .replace(/font-src file:/, 'font-src file: data:') // the page's CSP allows only its own origin; this copy also allows its inline fonts
    .replace(/url\('(file:[^']+\.woff2)'\)/g, (whole, url: string) => {
      try {
        return `url('data:font/woff2;base64,${fs.readFileSync(fileURLToPath(url)).toString('base64')}')`;
      } catch {
        return whole;
      }
    });
}

const attr = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** A page whose text deliberately sits on its orb: proves the measurement can fail. */
export const CANARY_VIEW_ID = 'canary-overlap';
const CANARY_HTML =
  '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"><div class="orb" style="position:absolute;left:0;top:0;width:60px;height:60px"></div><h1 id="headline" style="position:absolute;left:10px;top:10px;margin:0">overlap</h1></body></html>';

export function measurePipeline(views: HarnessView[], widths: number[], height = 560): Measurement[] {
  return measureOnce(views, widths, height);
}

function measureOnce(views: HarnessView[], widths: number[], height: number): Measurement[] {
  const browser = findBrowser();
  if (!browser) throw new Error('no local Chrome/Edge found; set JOBS_BROWSER to its path');
  const frames: { name: string; width: number; doc: string }[] = [];
  for (const view of views) {
    for (const theme of HARNESS_THEMES) {
      for (const width of widths) {
        frames.push({ name: `${view.id}/${theme}/${width}`, width, doc: inlineFonts(harnessPage(view, theme)).replace('</body>', `<script nonce="harness">${MEASURE_SCRIPT}</script></body>`) });
      }
    }
  }
  frames.push({ name: CANARY_VIEW_ID, width: 320, doc: CANARY_HTML.replace('</body>', `<script>${MEASURE_SCRIPT}</script></body>`) });

  const host = [
    '<!doctype html><html><head><meta charset="utf-8"></head><body>',
    ...frames.map((f) => `<iframe name="${attr(f.name)}" style="width:${f.width}px;height:${height}px" srcdoc="${attr(f.doc)}"></iframe>`),
    '<pre id="out"></pre><pre id="prog">0</pre>',
    '<script>',
    `const results = []; const want = ${frames.length};`,
    "window.addEventListener('message', (e) => { if (e.data && e.data.measure) { results.push({ id: e.data.measure, orb: e.data.orb, text: e.data.text, overflowX: e.data.overflowX, panes: e.data.panes, fonts: e.data.fonts, columns: e.data.columns });",
    "  document.getElementById('prog').textContent = String(results.length);",
    "  if (results.length === want) document.getElementById('out').textContent = 'JOBS-MEASURE:' + JSON.stringify(results) + ':END'; } });",
    '</script></body></html>',
  ].join('\n');

  // Its own mkdtemp dir, so its own browser profile: no two measurements ever share one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-measure-'));
  try {
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(profile);
    const file = path.join(dir, 'measure.html');
    fs.writeFileSync(file, host);
    const run = withBrowserLock(() => spawnSync(
      browser,
      ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--allow-file-access-from-files', `--user-data-dir=${profile}`, '--virtual-time-budget=120000', '--dump-dom', pathToFileURL(file).toString()],
      { encoding: 'utf8', timeout: 90_000, maxBuffer: 64 * 1024 * 1024 },
    ));
    // Match the result element only: the host page's own script also contains the marker text,
    // and matching it (when the frames did not all report) would be a misleading parse error.
    const m = /<pre id="out">JOBS-MEASURE:([\s\S]*?):END<\/pre>/.exec(run.stdout ?? '');
    if (!m) throw new Error(`measurement produced no result: not all ${frames.length} frames reported (${/<pre id="prog">(\d+)<\/pre>/.exec(run.stdout ?? '')?.[1] ?? '?'} did; browser exit ${run.status}, signal ${run.signal}; ${path.basename(browser)} may have handed off to an already-open instance, set JOBS_BROWSER to another browser)`);
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')) as Measurement[];
  } finally {
    removeOwnTempDir(dir);
  }
}
