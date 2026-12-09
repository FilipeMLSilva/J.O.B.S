// Visual conformance, extended in renders each changed screen as the REAL webview HTML (ui/harness.ts, the same builders the extension uses) and the
// matching design artboard (design/2.1/*.dc.html, design/2.2/Notifications.dc.html), dark and light, wide (1100) and narrow (680; 600 for the 2.2 narrow frames),
// with the lab's pinned headless Chrome, and writes the pairs to test-output\v220-conformance\ (<screen>-<theme>-<size>.app.png /
// .design.png) for a person (or Claude) to LOOK at. The 2.2 pairs are the notification frames (tray, whole view, empty states, narrow tray, narrow whole view)
// and the Settings toast policy; the app page is shot at the HEIGHT of its design frame, since the cockpit fills its window.
// Dev tooling only: never bundled. Run: `node --import tsx scripts/conformance.ts [filter ...]`  (a filter is a substring of the pair name).
//
// The app pages get the colours VS Code Dark Modern / Light Modern give a webview (editor / side bar / foreground), because the harness has no
// editor to take them from; the artboards were drawn with exactly those values, so a pair differs only where the implementation does.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { findBrowser } from '../src/ui/measure.js';
import { harnessPage, harnessViews, type HarnessTheme } from '../src/ui/harness.js';

const ROOT = path.resolve(__dirname, '..', '..');
const OUT = process.env.JOBS_CONFORMANCE_OUT ?? 'test-output\\v220-conformance';
const WORK = path.join(OUT, 'html');
const PROFILE = path.join(process.env.JOBS_CONFORMANCE_PROFILE ?? 'tmp\\v220', 'chrome-profile');

const VSCODE_COLOURS = `<style>
body.vscode-dark { --vscode-widget-shadow: #0000005c; --vscode-editor-background: #1f1f1f; --vscode-sideBar-background: #181818; --vscode-foreground: #cccccc; --vscode-button-background: #0078d4; --vscode-button-foreground: #ffffff; --vscode-button-hoverBackground: #026ec1; }
body.vscode-light { --vscode-widget-shadow: #00000029; --vscode-editor-background: #ffffff; --vscode-sideBar-background: #f3f3f3; --vscode-foreground: #3b3b3b; --vscode-button-background: #005fb8; --vscode-button-foreground: #ffffff; --vscode-button-hoverBackground: #0258a8; }
</style>`;

interface Pair {
  name: string;
  /** The harness view id of the app page. */
  view: string;
  /** The design file (under design/) and the artboard id inside it. */
  design: { file: string; id: string };
  theme: HarnessTheme;
  width: number;
  /** How the app page is made: a harness view (default), the Settings page cut to its Notifications section, or two views side by side (the empty frames). */
  kind?: 'view' | 'settings-notifications' | 'pair';
  /** For `pair`: the two harness views (left, right), each half the width. */
  views?: [string, string];
}

const CHUNK = Number(process.env.JOBS_CONFORMANCE_CHUNK ?? 1300);
const SIZES = { wide: 1100, narrow: 680 } as const;
const settingsDesign = (theme: HarnessTheme, size: keyof typeof SIZES): { file: string; id: string } => ({ file: `2.1/canvas/v21-Settings-${theme}-${size}.dc.html`, id: `${theme}-${size}` });

export const PAIRS: Pair[] = [];
const WIZARD_EXTRA: { name: string; view: string; id: string; theme: HarnessTheme; width: number }[] = [
  { name: 'wizard-step1-dark-wide', view: 'wizard-g-scan', id: 'step1-dark-wide', theme: 'dark', width: 1100 },
  { name: 'wizard-step2-dark-wide', view: 'wizard-g-probe', id: 'step2-dark-wide', theme: 'dark', width: 1100 },
  { name: 'wizard-step4-dark-wide', view: 'wizard-g-verify', id: 'step4-dark-wide', theme: 'dark', width: 1100 },
  { name: 'wizard-step4-light-wide', view: 'wizard-g-verify', id: 'step4-light-wide', theme: 'light', width: 1100 },
  { name: 'wizard-step4-light-narrow', view: 'wizard-g-verify', id: 'step4-light-narrow', theme: 'light', width: 680 },
  { name: 'wizard-hand-dark-wide', view: 'wizard-g-hand', id: 'hand-dark-wide', theme: 'dark', width: 1100 },
  { name: 'wizard-step1-light-narrow', view: 'wizard-g-scan', id: 'step1-light-narrow', theme: 'light', width: 680 },
  { name: 'wizard-step2-dark-narrow', view: 'wizard-g-probe', id: 'step2-dark-narrow', theme: 'dark', width: 680 },
];
for (const w of WIZARD_EXTRA) PAIRS.push({ name: w.name, view: w.view, design: { file: '2.1/SetupWizard.dc.html', id: w.id }, theme: w.theme, width: w.width });
for (const theme of ['dark', 'light'] as const) {
  for (const size of ['wide', 'narrow'] as const) {
    PAIRS.push({ name: `settings-${theme}-${size}`, view: 'settings', design: settingsDesign(theme, size), theme, width: SIZES[size] });
    PAIRS.push({ name: `wizard-${theme}-${size}`, view: 'wizard-g-handover', design: { file: '2.1/SetupWizard.dc.html', id: `${theme}-${size}` }, theme, width: SIZES[size] });
    PAIRS.push({ name: `config-${theme}-${size}`, view: 'cockpit-config', design: { file: '2.1/ConfigMenu.dc.html', id: `${theme}-${size}` }, theme, width: SIZES[size] });
    // The `agents-adaptive` roster page is gone; the Agents screen has its own views in ui/harness.ts.
    PAIRS.push({ name: `mechanism-${theme}-${size}`, view: 'mechanism-exposed', design: { file: '2.1/ConfigMenu.dc.html', id: `mech-${theme}-${size}` }, theme, width: SIZES[size] });
  }
}

// ---- the notification pairs (design/2.2/Notifications.dc.html) --------------------------------------------------------------------------------
const NOTIFY_DESIGN = '2.2/Notifications.dc.html';
for (const theme of ['dark', 'light'] as const) {
  PAIRS.push({ name: `tray-${theme}-wide`, view: 'cockpit-tray', design: { file: NOTIFY_DESIGN, id: `tray-${theme}-wide` }, theme, width: 1100 });
  PAIRS.push({ name: `whole-${theme}-wide`, view: 'cockpit-whole', design: { file: NOTIFY_DESIGN, id: `whole-${theme}-wide` }, theme, width: 1100 });
  PAIRS.push({ name: `empty-${theme}-wide`, view: 'cockpit-tray-empty', kind: 'pair', views: ['cockpit-tray-empty', 'cockpit-whole-empty'], design: { file: NOTIFY_DESIGN, id: `empty-${theme}-wide` }, theme, width: 1100 });
  PAIRS.push({ name: `narrow-tray-${theme}-narrow`, view: 'cockpit-tray-narrow', design: { file: NOTIFY_DESIGN, id: `narrow-tray-${theme}-narrow` }, theme, width: 600 });
  PAIRS.push({ name: `narrow-whole-${theme}-narrow`, view: 'cockpit-whole-narrow', design: { file: NOTIFY_DESIGN, id: `narrow-whole-${theme}-narrow` }, theme, width: 600 });
  PAIRS.push({ name: `toasts-${theme}-wide`, view: 'settings', kind: 'settings-notifications', design: { file: NOTIFY_DESIGN, id: `toasts-${theme}-wide` }, theme, width: 1100 });
  // No design frame for the Settings page at 680 in 2.2 (the 2.1 narrow Settings design is the reference): the app alone, to look at.
  PAIRS.push({ name: `toasts-${theme}-680`, view: 'settings', kind: 'settings-notifications', design: { file: NOTIFY_DESIGN, id: `toasts-${theme}-wide` }, theme, width: 680 });
}

function chrome(browser: string, args: string[]): { status: number | null; stdout: string } {
  const r = spawnSync(browser, ['--hide-scrollbars', '--no-sandbox', '--no-first-run', '--disable-extensions', `--user-data-dir=${PROFILE}`, ...args], { encoding: 'utf8', timeout: 90_000, windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '' };
}

/** Loads `file`, reads the height the page reports in its title (`H<px>`), then shoots it at exactly that height. */
function shoot(browser: string, htmlPath: string, png: string, width: number, forceHeight?: number): number {
  const url = pathToFileURL(htmlPath).toString();
  let height = forceHeight ?? 0;
  if (!forceHeight) {
    const dom = chrome(browser, [`--window-size=${width},600`, '--virtual-time-budget=4000', '--dump-dom', url]).stdout;
    const h = /<title>H(\d+)<\/title>/.exec(dom);
    height = Math.min(16000, Math.max(300, h ? Number(h[1]) : 1400));
  }
  fs.rmSync(png, { force: true });
  chrome(browser, [`--window-size=${width},${height}`, '--virtual-time-budget=4000', `--screenshot=${png}`, url]);
  if (!fs.existsSync(png)) throw new Error(`no screenshot for ${png}`);
  // A tall page is also cut into CHUNK-high pieces (<name>.1.png, .2.png ...) so each can be read at full size.
  if (height > CHUNK) {
    const text = fs.readFileSync(htmlPath, 'utf8');
    for (let n = 0, y = 0; y < height; n++, y += CHUNK) {
      const part = path.join(path.dirname(htmlPath), `${path.basename(htmlPath, '.html')}.y${y}.html`);
      fs.writeFileSync(part, text.replace('</head>', `<style>html{overflow:hidden!important;height:${CHUNK}px!important}body{margin-top:-${y}px!important;position:relative}</style></head>`));
      const out = png.replace(/\.png$/, `.${n + 1}.png`);
      fs.rmSync(out, { force: true });
      chrome(browser, [`--window-size=${width},${CHUNK}`, '--virtual-time-budget=4000', `--screenshot=${out}`, pathToFileURL(part).toString()]);
    }
  }
  return height;
}

const MEASURE = (target: string): string => `<script nonce="harness">window.addEventListener('load',function(){setTimeout(function(){var e=${target};document.title='H'+Math.ceil(e.getBoundingClientRect().height+e.getBoundingClientRect().top+window.scrollY);},300);});</script>`;

/** The design artboard alone, to look at (`--design <file under design/> <artboard id> <width> <out name>`). */
function designOnly(browser: string, file: string, id: string, width: number, name: string): void {
  const src = fs.readFileSync(path.join(ROOT, 'design', file), 'utf8');
  const only = `<style>.gal{display:block!important;padding:0!important}.cap{display:none!important}.fr{display:none!important}#${id}{display:block!important}body{margin:0!important}</style>`;
  const html = src.replace('<head>', `<head><base href="${pathToFileURL(path.dirname(path.join(ROOT, 'design', file))).toString()}/">`).replace('</head>', `${only}</head>`).replace('</body>', `${MEASURE(`document.getElementById('${id}')`)}</body>`);
  const f = path.join(WORK, `${name}.design.html`);
  fs.writeFileSync(f, html);
  console.log(`${name}: design ${width}x${shoot(browser, f, path.join(OUT, `${name}.design.png`), width)}`);
}

function main(): void {
  const browser = findBrowser();
  if (!browser) throw new Error('no headless Chrome found (extension/.cache/browsers)');
  fs.mkdirSync(WORK, { recursive: true });
  fs.mkdirSync(PROFILE, { recursive: true });
  if (process.argv[2] === '--design') {
    const [file, id, width, name] = process.argv.slice(3);
    designOnly(browser, file!, id!, Number(width), name!);
    return;
  }
  const filters = process.argv.slice(2);
  const views = new Map(harnessViews().map((v) => [v.id, v]));
  const done: string[] = [];
  for (const pair of PAIRS.filter((p) => filters.length === 0 || filters.some((f) => p.name.includes(f)))) {
    // The design artboard, alone (first: the 2.2 frames fix the height the app page is shot at).
    const src = fs.readFileSync(path.join(ROOT, 'design', pair.design.file), 'utf8');
    const only = `<style>.gal{display:block!important;padding:0!important}.cap{display:none!important}.fr{display:none!important}#${pair.design.id}{display:block!important}body{margin:0!important}</style>`;
    // Resolve the page's own relative references (support.js is not needed: the artboards are plain markup).
    const designHtml = src.replace('<head>', `<head><base href="${pathToFileURL(path.dirname(path.join(ROOT, 'design', pair.design.file))).toString()}/">`).replace('</head>', `${only}</head>`).replace('</body>', `${MEASURE(`document.getElementById('${pair.design.id}')`)}</body>`);
    const dHtml = path.join(WORK, `${pair.name}.design.html`);
    fs.writeFileSync(dHtml, designHtml);
    const dH = shoot(browser, dHtml, path.join(OUT, `${pair.name}.design.png`), pair.width);
    // The app page.
    const is22 = pair.design.file === NOTIFY_DESIGN;
    let html: string;
    if (pair.kind === 'pair') {
      const half = Math.floor(pair.width / 2);
      const frames = pair.views!.map((id) => {
        const v = views.get(id);
        if (!v) throw new Error(`no harness view ${id}`);
        const page = harnessPage(v, pair.theme).replace('</head>', `${VSCODE_COLOURS}</head>`);
        return `<iframe style="width:${half - 18}px;height:${dH - 24}px;border:0" srcdoc="${page.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></iframe>`;
      });
      const bg = pair.theme === 'dark' ? '#181818' : '#f3f3f3';
      html = `<!doctype html><html><body style="margin:0;background:${bg};display:flex;gap:12px;padding:12px;width:${pair.width}px;box-sizing:border-box">${frames.join('')}</body></html>`;
    } else {
      const view = views.get(pair.view);
      if (!view) throw new Error(`no harness view ${pair.view}`);
      html = harnessPage(view, pair.theme).replace('</head>', `${VSCODE_COLOURS}<style>html { width: ${pair.width}px; }</style>\n</head>`);
      if (pair.kind === 'settings-notifications') {
        // The design draws the Notifications section alone, with Advanced open.
        html = html.replace('</head>', '<style>.pg-sec:not(#g-notifications) { display: none !important; } .pg-warnc { display: none !important; }</style></head>').replace('<details class="pg-adv" id="notify-advanced">', '<details class="pg-adv" id="notify-advanced" open>');
      }
      html = html.replace('</body>', `${MEASURE('document.documentElement')}</body>`);
    }
    const appHtml = path.join(WORK, `${pair.name}.app.html`);
    fs.writeFileSync(appHtml, html);
    const appH = shoot(browser, appHtml, path.join(OUT, `${pair.name}.app.png`), pair.width, is22 && pair.kind !== 'settings-notifications' ? dH : undefined);
    done.push(`${pair.name}: app ${pair.width}x${appH}, design ${pair.width}x${dH}`);
    console.log(done[done.length - 1]);
  }
  console.log(`${done.length} pair(s) in ${OUT}`);
}

main();
