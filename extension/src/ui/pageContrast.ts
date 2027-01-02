// The real-page half of the contrast check (ui/contrast.test.ts is the stylesheet half): the harness pages in a local headless browser, with the
// `--vscode-*` colours of a theme, and every visible piece of text measured against the background it is really painted on (the computed colours
// of the element and its ancestors, translucent fills and opacity composited). Text needs 4.5:1, large text (24px, or 18.66px bold) 3:1; text in a
// disabled control is exempt (WCAG 1.4.3). Dev/test tooling only: never bundled. One browser launch measures every page × theme in iframes.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { harnessPage, type HarnessView } from './harness.js';
import { findBrowser, removeOwnTempDir, withBrowserLock } from './measure.js';

export interface PageTheme {
  name: string;
  kind: 'dark' | 'light';
  /** `--vscode-*` declarations, as VS Code sets them on the webview's <html>. */
  vars: Record<string, string>;
}

/** VS Code's default Dark Modern and Light Modern (theme-defaults/themes/*.json), and One Dark Pro Darker (a lighter dark editor background). */
export const PAGE_THEMES: readonly PageTheme[] = [
  { name: 'Dark Modern', kind: 'dark', vars: { '--vscode-editor-background': '#1F1F1F', '--vscode-foreground': '#CCCCCC', '--vscode-sideBar-background': '#181818', '--vscode-editorWarning-foreground': '#CCA700', '--vscode-button-background': '#0078D4', '--vscode-button-foreground': '#FFFFFF', '--vscode-button-hoverBackground': '#026EC1' } },
  { name: 'Light Modern', kind: 'light', vars: { '--vscode-editor-background': '#FFFFFF', '--vscode-foreground': '#3B3B3B', '--vscode-sideBar-background': '#F8F8F8', '--vscode-editorWarning-foreground': '#BF8803', '--vscode-button-background': '#005FB8', '--vscode-button-foreground': '#FFFFFF', '--vscode-button-hoverBackground': '#0258A8' } },
  { name: 'One Dark Pro Darker', kind: 'dark', vars: { '--vscode-editor-background': '#23272E', '--vscode-foreground': '#CCCCCC', '--vscode-sideBar-background': '#1E2227', '--vscode-editorWarning-foreground': '#D19A66', '--vscode-button-background': '#404754', '--vscode-button-foreground': '#FFFFFF', '--vscode-button-hoverBackground': '#4E5666' } },
];

export interface TextContrast {
  view: string;
  theme: string;
  text: string;
  /** The element's class and tag, to find its rule. */
  where: string;
  ratio: number;
  min: number;
  fontSize: string;
}

/** Runs in each page: posts every visible text's ratio to the host page. */
const AUDIT = `(function () { try {
  function parse(c) {
    let m = /^rgba?\\(([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)(?:,\\s*([\\d.]+))?\\)/.exec(c);
    if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
    m = /^color\\(srgb ([\\d.e-]+) ([\\d.e-]+) ([\\d.e-]+)(?: \\/ ([\\d.e-]+))?\\)/.exec(c);
    return m ? [m[1] * 255, m[2] * 255, m[3] * 255, m[4] === undefined ? 1 : +m[4]] : null;
  }
  const over = (t, u) => [0, 1, 2].map((i) => t[i] * t[3] + u[i] * (1 - t[3])).concat(1);
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  const ratio = (a, b) => { const x = lum(a) + 0.05, y = lum(b) + 0.05; return Math.max(x, y) / Math.min(x, y); };
  function backdrop(el) {
    const fills = []; let op = 1;
    for (let e = el; e && e.nodeType === 1; e = e.parentElement) {
      const cs = getComputedStyle(e); op *= +cs.opacity;
      const b = parse(cs.backgroundColor); if (b && b[3] > 0) fills.push(b); if (b && b[3] >= 1) break;
    }
    let acc = parse(getComputedStyle(document.documentElement).backgroundColor) || [255, 255, 255, 1];
    if (acc[3] < 1) acc = over(acc, [255, 255, 255, 1]);
    for (let i = fills.length - 1; i >= 0; i--) acc = over(fills[i], acc);
    return { bg: acc, op };
  }
  const rows = []; const seen = new Set();
  function add(el, text, color, cs) {
    const { bg, op } = backdrop(el); const c = parse(color); if (!c) return;
    const fg = over([c[0], c[1], c[2], c[3] * op], bg);
    const px = parseFloat(cs.fontSize); const large = px >= 24 || (px >= 18.66 && +cs.fontWeight >= 700);
    const key = (el.className && el.className.baseVal === undefined ? el.className : '') + '|' + text; if (seen.has(key)) return; seen.add(key);
    rows.push({ text: text.slice(0, 60), where: (typeof el.className === 'string' ? el.className : '') + ' <' + el.tagName.toLowerCase() + '>', ratio: Math.round(ratio(fg, bg) * 100) / 100, min: large ? 3 : 4.5, fontSize: cs.fontSize });
  }
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const text = n.textContent.trim(); const el = n.parentElement;
    if (!text || !el || ['SCRIPT', 'STYLE', 'OPTION', 'TITLE'].includes(el.tagName) || !el.getClientRects().length) continue;
    if (el.closest('[disabled], [aria-disabled="true"]')) continue;
    const cs = getComputedStyle(el); if (cs.visibility !== 'visible') continue;
    add(el, text, cs.color, cs);
  }
  document.querySelectorAll('input[placeholder], textarea[placeholder]').forEach((i) => {
    if (!i.getClientRects().length || i.value || i.disabled) return;
    const cs = getComputedStyle(i, '::placeholder'); add(i, 'placeholder: ' + i.getAttribute('placeholder'), cs.color, cs);
  });
  // After the colours, the PO side panel at its narrowest (260px): no piece of a row reaches past the row
  // (a row that scrolls sideways, or a child whose box crosses its edge). Reported as "panel-overflow" rows (ratio 0, floor 0: never a contrast failure).
  document.querySelectorAll('.wb-body').forEach((b) => { b.style.gridTemplateColumns = '260px minmax(0, 1fr)'; });
  document.querySelectorAll('.cleft .phase, .cleft .bshared, .cleft .csum, .cleft .cleft-acts').forEach((row) => {
    const r = row.getBoundingClientRect();
    if (!r.width) return;
    const name = (el) => (el.getAttribute('class') || el.tagName.toLowerCase()) + ': ' + (el.textContent || el.getAttribute('placeholder') || '').trim().slice(0, 60);
    if (row.scrollWidth > row.clientWidth + 1) rows.push({ text: name(row), where: 'panel-overflow', ratio: 0, min: 0, fontSize: '' });
    row.querySelectorAll('*').forEach((el) => {
      if (el.closest('.menu') || !el.getClientRects().length) return;
      const e = el.getBoundingClientRect();
      if (e.width && (e.right > r.right + 0.5 || e.left < r.left - 0.5)) rows.push({ text: name(el), where: 'panel-overflow', ratio: 0, min: 0, fontSize: '' });
    });
  });
  parent.postMessage({ contrast: window.name, rows }, '*');
} catch (e) { parent.postMessage({ contrast: window.name, rows: [{ text: 'the check failed: ' + e, where: '', ratio: 0, min: 4.5, fontSize: '' }] }, '*'); } })();`;

const attr = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** The page's check, started once what it must show is there. A right-click menu is drawn on the next animation frame, and a busy machine gives a frame
 * that is off the screen none for a while (a CI run measured the page before its menu opened). After ten seconds it measures anyway, and the test says the menu is missing. */
const measureWhenReady = (view: HarnessView): string =>
  `const measure = (left) => { if (${JSON.stringify(view.messages.some((m) => (m as { type?: unknown }).type === 'row-menu'))} && left > 0 && !document.querySelector('.wmenu')) { setTimeout(() => measure(left - 1), 100); return; } ${AUDIT} }; setTimeout(() => measure(100), 300);`;

/** Every text of `views` in every theme, measured. `extraCss` is added to the page (a test-only wider font, 2.5.7). Returns all of them; the caller filters on `ratio < min`. */
export function measureTextContrast(views: readonly HarnessView[], themes: readonly PageTheme[] = PAGE_THEMES, size = { width: 1200, height: 900 }, extraCss = ''): TextContrast[] {
  const browser = findBrowser();
  if (!browser) throw new Error('no local Chrome/Edge found; set JOBS_BROWSER to its path');
  const frames = views.flatMap((view) =>
    themes.map((theme) => {
      const vars = Object.entries(theme.vars).map(([k, v]) => `${k}: ${v};`).join(' ');
      // No web fonts: a face fetched from file:// races the browser's virtual clock (measure.ts), and a font does not change a colour.
      const doc = harnessPage(view, theme.kind)
        .replace(/@font-face \{[^}]*\}/g, '')
        .replace('<head>', `<head><style>html { ${vars} }${extraCss}</style>`)
        .replace('</body>', `<script nonce="harness">${measureWhenReady(view)}</script></body>`);
      return { name: `${view.id}\n${theme.name}`, doc };
    }),
  );
  const host = [
    // The listener first: a frame that reports before it is in place would never be counted.
    // The encoding is said, not guessed: a browser that guesses from the first bytes it gets read the quotes wrong on a busy CI machine.
    '<!doctype html><html><head><meta charset="utf-8"></head><body>',
    '<pre id="out"></pre><pre id="prog"></pre>',
    '<script>',
    `const results = []; let got = 0; const want = ${frames.length};`,
    "window.addEventListener('message', (e) => { if (!e.data || e.data.contrast === undefined) return; const [view, theme] = e.data.contrast.split('\\n');",
    '  for (const r of e.data.rows) results.push({ view, theme, ...r });',
    "  document.getElementById('prog').textContent += e.data.contrast.replace('\\n', ' / ') + ';'; if (++got === want) document.getElementById('out').textContent = 'JOBS-CONTRAST:' + JSON.stringify(results) + ':END'; });",
    '</script>',
    ...frames.map((f) => `<iframe name="${attr(f.name)}" style="width:${size.width}px;height:${size.height}px" srcdoc="${attr(f.doc)}"></iframe>`),
    '</body></html>',
  ].join('\n');

  // Its own mkdtemp dir, so its own browser profile (as measure.ts).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-contrast-'));
  try {
    const file = path.join(dir, 'contrast.html');
    fs.writeFileSync(file, host);
    const run = withBrowserLock(() => spawnSync(
      browser,
      ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--allow-file-access-from-files', `--user-data-dir=${path.join(dir, 'profile')}`, '--virtual-time-budget=120000', '--dump-dom', pathToFileURL(file).toString()],
      { encoding: 'utf8', timeout: 120_000, maxBuffer: 256 * 1024 * 1024 },
    ));
    const m = /<pre id="out">JOBS-CONTRAST:([\s\S]*?):END<\/pre>/.exec(run.stdout ?? '');
    if (!m) {
      const done = (/<pre id="prog">([^<]*)<\/pre>/.exec(run.stdout ?? '')?.[1] ?? '').split(';');
      const missing = frames.map((f) => f.name.replace('\n', ' / ')).filter((n) => !done.includes(n));
      throw new Error(`the contrast check produced no result: no report from ${missing.join(', ')} (browser exit ${run.status}, signal ${run.signal})`);
    }
    return JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')) as TextContrast[];
  } finally {
    removeOwnTempDir(dir);
  }
}
