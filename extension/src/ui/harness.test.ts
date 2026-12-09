// C7's machine checks. Renders every view for every state and theme (harness.ts)
// and asserts the design system's rules on the result.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { TABS } from '../cockpit/focus.js';
import { PO_ACTS, PO_PAGE_ACTS } from '../po/cockpit/surface.js';
import { buildDecideHtml } from '../decide/webviewHtml.js';
import { buildQuestionHtml } from '../po/webviewHtml.js';
import { buildWizardHtml } from '../wizard/webviewHtml.js';
import { HARNESS_THEMES, HARNESS_UI, MEDIA_FONTS_DIR, harnessPage, harnessViews } from './harness.js';
import { FONT_FILES, THEMES, sharedCss, sharedStyle } from './theme.js';

const views = harnessViews();
const BS = String.fromCharCode(92);

/** Every declaration like `border: x`, `border-top: x`, `border-color: x` (not border-radius). */
function realBorders(css: string): string[] {
  const found: string[] = [];
  const re = /(^|[\s;{])(border(?:-(?!radius)[a-z-]+)?)\s*:\s*([^;}]+)/g;
  for (const m of css.matchAll(re)) {
    if (!/^(none|0|0px)$/.test(m[3].trim())) found.push(`${m[2]}: ${m[3].trim()}`);
  }
  return found;
}

function esc(selector: string): string {
  return selector.replace(/[.[\]()>:*/]/g, `${BS}$&`);
}

function rule(css: string, selector: string): string {
  const m = new RegExp(`(?:^|})\\s*${esc(selector)}\\s*\\{([^}]*)\\}`, 'm').exec(css);
  assert.ok(m, `no rule for ${selector}`);
  return m[1];
}

// ---- M1 ------------------------------------------------------------------

test('M1: every view x theme renders and has no border other than none/0', () => {
  for (const view of views) {
    for (const theme of HARNESS_THEMES) {
      const page = harnessPage(view, theme);
      assert.ok(page.includes(`vscode-${theme}`), `${view.id}/${theme}: body theme class`);
      assert.deepEqual(realBorders(page), [], `${view.id}/${theme}: real border declarations`);
    }
  }
  assert.ok(views.length >= 11);
});

test('M1: the border checker itself catches a border (guard against a vacuous pass)', () => {
  assert.deepEqual(realBorders('a { border: 1px solid red; } b { border-top: 2px; } c { border: 0; } d { border-radius: 4px; }'), [
    'border: 1px solid red',
    'border-top: 2px',
  ]);
});

test('M1: the CSP of every view has no remote source and no unsafe-eval', () => {
  for (const view of views) {
    const meta = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(view.html);
    assert.ok(meta, `${view.id}: has a CSP`);
    const csp = meta[1];
    assert.match(csp, /default-src 'none'/, view.id);
    assert.doesNotMatch(csp, /https?:|wss?:|\*|unsafe-eval|data:|blob:/, `${view.id}: CSP ${csp}`);
    assert.match(csp, /script-src 'nonce-[^']+'/, view.id);
    assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/, view.id);
    // And nothing in the page reaches for the network.
    // Addresses a person typed or read are text; what must not exist is anything that loads one.
    assert.doesNotMatch(view.html, /(?:src|href|action|poster)=["']https?:|url\(['"]?https?:|fetch\(/, `${view.id}: remote URL in page`);
    assert.doesNotMatch(view.html, /<script[^>]+\ssrc=|<link[^>]+href=|@import/, `${view.id}: external load`);
    assert.doesNotMatch(view.html, /XMLHttpRequest|WebSocket|EventSource/, view.id);
    // Every script tag carries the nonce.
    for (const tag of view.html.match(/<script\b[^>]*>/g) ?? []) assert.match(tag, /nonce="/, `${view.id}: ${tag}`);
  }
});

test('M1: the CSP default (no host options) still allows nothing remote', () => {
  const html = buildDecideHtml();
  assert.match(html, /font-src 'none'/);
  assert.doesNotMatch(html, /https?:/);
});

function themeBlock(css: string, selector: string): Record<string, string> {
  const m = new RegExp(`${esc(selector)} \\{([^}]*)\\}`).exec(css);
  assert.ok(m, `no block for ${selector}`);
  return Object.fromEntries([...m[1].matchAll(/--(state-[a-z]+|on-state):\s*(#[0-9a-f]{6})/g)].map((x) => [x[1], x[2]]));
}

function hue(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

test('M1: each theme defines its own state colours and they differ between dark and light', () => {
  const css = sharedCss();
  const dark = themeBlock(css, 'body.vscode-dark');
  const light = themeBlock(css, 'body.vscode-light');
  for (const key of ['state-working', 'state-decide', 'state-degraded', 'state-fault']) {
    assert.ok(dark[key] && light[key], `${key} defined in both themes`);
    assert.notEqual(dark[key], light[key], `${key} is the same hex in dark and light`);
  }
  // Light takes blue where dark takes amber: the lab's rule, stated as a check.
  assert.ok(hue(dark['state-working']) > 20 && hue(dark['state-working']) < 55, 'dark working is amber');
  assert.ok(hue(light['state-working']) > 200 && hue(light['state-working']) < 250, 'light working is blue');
  // Four themes are defined, high contrast included.
  for (const t of THEMES) assert.ok(css.includes(`${t.selector} {`), t.selector);
  assert.equal(THEMES.length, 4);
});

test('M1: the single red is used for fault and nowhere else', () => {
  const css = sharedCss();
  for (const t of THEMES) {
    assert.equal(css.split(t.fault).length - 1, 1, `${t.fault} appears exactly once (its theme definition)`);
    for (const c of [t.working, t.decide, t.degraded]) {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
      assert.ok(!(r > g * 1.8 && r > b * 1.8), `${c} reads as red`);
    }
  }
  const users = [...css.matchAll(/([^{}]+)\{[^{}]*var\(--state-fault\)[^{}]*\}/g)].map((m) => m[1].trim());
  assert.ok(users.length > 0);
  for (const sel of users) assert.match(sel, /fault|\.fail|^\.qpill\.q-red$/, `--state-fault used by ${sel}`);
  // Surfaces are achromatic: the only colour literals are the state fallbacks in the base body block.
  const themeBlocks = /body\.vscode-[a-z-]+(?:\.sidebar)? \{[^}]*\}/g;
  const outside = css.replace(themeBlocks, '');
  const allowed = /^#(f3f3f3|ffffff|1a1a1a)$/;
  assert.deepEqual(
    [...outside.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => m[0]).filter((c) => !allowed.test(c)),
    [],
    'unexpected colour literals outside the theme blocks',
  );
});

test('M1: every webview is on the one shared stylesheet', () => {
  const shared = sharedStyle(HARNESS_UI);
  for (const view of views) {
    assert.ok(view.html.includes(shared), `${view.id} embeds the shared stylesheet verbatim`);
  }
  const plain = sharedStyle();
  for (const html of [buildDecideHtml(), buildQuestionHtml(), buildWizardHtml()]) {
    assert.ok(html.includes(plain));
  }
});

test('M1: fonts are bundled, small, licensed, and referenced locally', () => {
  let total = 0;
  for (const f of Object.values(FONT_FILES)) {
    const p = path.join(MEDIA_FONTS_DIR, f);
    assert.ok(fs.existsSync(p), `${f} is bundled`);
    total += fs.statSync(p).size;
  }
  assert.ok(total < 100_000, `fonts total ${total} bytes`);
  assert.ok(fs.existsSync(path.join(MEDIA_FONTS_DIR, 'LICENSE-Manrope.txt')));
  assert.ok(fs.existsSync(path.join(MEDIA_FONTS_DIR, 'LICENSE-IBMPlexMono.txt')));
  const css = sharedCss(HARNESS_UI);
  assert.match(css, /font-family: 'Manrope'; font-weight: 300/);
  assert.match(css, /font-family: 'IBM Plex Mono'; font-weight: 200/);
  // Without a font folder nothing is declared and the VS Code font is the fallback.
  assert.doesNotMatch(sharedCss(), /@font-face/);
  assert.match(sharedCss(), /var\(--vscode-font-family/);
});

test('M1: surfaces map onto VS Code theme tokens', () => {
  const css = sharedCss();
  for (const token of ['--vscode-editor-background', '--vscode-foreground', '--vscode-sideBar-background', '--vscode-font-family']) {
    assert.ok(css.includes(token), token);
  }
});

// ---- M2 ------------------------------------------------------------------

test('M2: text is scaled to its pane (size containers, cq units, clamp, @container)', () => {
  const css = sharedCss();
  assert.match(rule(css, '.pane'), /container-type:\s*size/);
  assert.match(rule(css, '.pane'), /container-name:\s*pane/);
  assert.match(rule(css, '.headline'), /font-size:\s*clamp\([^;]*cqw[^;]*\)/);
  assert.match(rule(css, '.detail'), /font-size:\s*clamp\([^;]*cq[wh][^;]*\)/);
  assert.match(rule(css, '.lane'), /font-size:\s*clamp\([^;]*cqw/);
  assert.match(rule(css, '.orb'), /width:\s*clamp\([^;]*cq(w|h|min)/);
  assert.match(css, /@container pane \(max-width: \d+px\)/);
  assert.match(css, /@container pane \(max-height: \d+px\)/);
  // No viewport units on pane text: scaling follows the pane, not the window.
  for (const sel of ['.headline', '.detail', '.lane']) {
    assert.doesNotMatch(rule(css, sel), /font-size:[^;]*\d(vw|vh|vmin)\b/, sel);
  }
});

// ---- Review fixes (C7 follow-up) ------------------------------------------

/** Every CSS rule in the page's <style> blocks, minus the per-theme token blocks. */
function pageRules(html: string): { selector: string; body: string }[] {
  const css = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  const withoutThemes = css.replace(/body\.vscode-[a-z-]+ \{[^}]*\}/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...withoutThemes.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({ selector: m[1].trim(), body: m[2] }));
}

/** The elements allowed to carry a state colour: the orb, lane values, fault text, the wizard's current step, counts of waiting items, the inbox's unfinished flag, and the Mechanism view's edited / fell-back pills and fallback problems, and the live inbox's needs-you / good-news dot, and the viewers' state chips, milestone dots and re-check verdicts, and the bell's kind label, unread count, AUTONOMOUS flag and stale note (the cockpit bell's amber count, `.jobs-bell .cnt`). and the shared menu chrome's (ui/chrome.ts) token alias, Stop button and failed-edit note. */
const STATE_ELEMENTS = /^(\.orb\b|\.lane \.value\.t-(working|decide|degraded|fault)$|\.fail$|\.step-pill\.current$|\.wz-mark\.(current|needs|warn|fail)$|\.waiting-badge$|\.flag$|\.pill\.t-(working|degraded)$|\.hm-state\.t-(working|decide|degraded|fault)$|\.problem$|\.fellback \.what2$|\.ev\.(needs_you|good_news)::before$|\.chip\.(good|bad|warn|changed)$|\.vfresh\.(stale|wait|fail)$|\.qpill\.q-(yellow|red|blue|green)$|\.ms li\.(done|running|failed)(::before)?$|\.verdict \.v-(addressed|partly|not)$|\.tone-(needs_you|good_news) \.kind$|\.auto-tag$|\.stale-note$|\.jobs-bell \.cnt$|\.jobs-auto$|\.tone-red$|\.chip-btn\.(on|warn|danger)$|\.lamp\.down i$|\.readout\.near$|\.fresh\.fail$|\.stage\.failed( i)?$|\.errs$|\.story \.acc-(q|bad)$|\.hint\.(attention|good)$|body\.pg$|\.pg-stop$|\.pg-note\.fail$|\.bcard\.ghost$)/;

test('C7: state colours appear only on state elements, in every page', () => {
  for (const view of views) {
    const rules = pageRules(view.html);
    assert.ok(rules.length > 20, `${view.id}: rules parsed`);
    for (const r of rules) {
      if (/var\(--(state-[a-z]+)\)/.test(r.body)) {
        for (const sel of r.selector.split(',').map((x) => x.trim())) {
          assert.match(sel, STATE_ELEMENTS, `${view.id}: state colour on non-state selector "${sel}"`);
        }
      }
      const literals = (r.body.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g) ?? []).filter((c) => !/^#(f3f3f3|ffffff|1a1a1a)$/.test(c));
      assert.deepEqual(literals, [], `${view.id}: colour literal in "${r.selector}" (only the editor-token fallbacks are allowed)`);
    }
    assert.doesNotMatch(view.html, /style="[^"]*--state-/, `${view.id}: inline state colour`);
  }
  // The "recommended" tag is explicitly achromatic.
  const rec = pageRules(buildDecideHtml(HARNESS_UI)).find((r) => r.selector === '.opt .rec');
  assert.ok(rec);
  assert.doesNotMatch(rec.body, /--state-|--on-state/);
  // The checker is not vacuous: it rejects a non-state selector and accepts a state one.
  assert.doesNotMatch('.rec', STATE_ELEMENTS);
  assert.match(".orb[data-state='fault'] .core", STATE_ELEMENTS);
});

test('C7: every webview in the extension is built on the shared stylesheet and is in the harness', () => {
  // plan, fleet, research, standup, rlcd, review, adhoc, live, audit, health,
  // incident, budget, degraded and agentsmd present through quick picks,
  // notifications, status bar items and markdown documents, not webviews, so
  // there is nothing of theirs to restyle. A new webview must be added to this
  // list, which forces it into the harness.
  const src = path.join(__dirname, '..');
  const found = new Set<string>();
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && /createWebviewPanel|registerWebviewViewProvider/.test(fs.readFileSync(p, 'utf8'))) {
        found.add(path.relative(src, p).replace(/\\/g, '/'));
      }
    }
  };
  walk(src);
  assert.deepEqual([...found].sort(), ['cockpit/panel.ts', 'decide/panel.ts', 'mechanism/panel.ts', 'po/panel.ts', 'wizard/agentsPanel.ts', 'wizard/settingsPanel.ts', 'wizard/wizardPanel.ts']);
  const ids = new Set(views.map((v) => v.id));
  for (const id of ['decide', 'po-question', 'wizard', 'settings', 'mechanism-exposed', 'mechanism-built-in', 'agents-screen', 'agents-screen-healthy', 'cockpit-ticket', 'cockpit-pr', 'cockpit-config', 'cockpit-empty', 'cockpit-tray', 'cockpit-whole', 'cockpit-tray-empty', 'cockpit-whole-empty']) assert.ok(ids.has(id), `${id} in the harness`);
  for (const gone of ['pipeline-idle', 'briefing', 'home', 'inbox', 'prs-viewer', 'tickets-viewer', 'bell-history']) assert.ok(!ids.has(gone), `${gone} was cut in 2.2.0`);
});

// ---- C12 -----------------------------------------------------------------

test('C12: the settings page is in the harness for both themes, lists every jobs.* key, and has no border', () => {
  const view = views.find((v) => v.id === 'settings');
  assert.ok(view, 'settings view in the harness');
  const keys = Object.keys(JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8')).contributes.configuration.properties).filter((k) => k.startsWith('jobs.'));
  assert.ok(keys.length > 0);
  for (const theme of HARNESS_THEMES) {
    const page = harnessPage(view, theme);
    assert.ok(page.includes(`vscode-${theme}`));
    const agents = harnessPage(views.find((v) => v.id === 'agents-screen')!, theme);
    const mechanism = harnessPage(views.find((v) => v.id === 'mechanism-exposed')!, theme);
    // Every key is on exactly one of the three pages (Settings, Agents, Mechanism > Advanced), and once on it; a composite key (jobs.agents.slots) is on the
    // Agents screen through its virtual rows. Two-way: a key on no page and a key on two pages (or twice on one) both fail.
    const placed = (html: string, key: string): number => html.split(`data-key="${key}"`).length - 1 + html.split(`data-key="${key}.`).length - 1;
    for (const key of keys) {
      const where = [placed(page, key), placed(agents, key), placed(mechanism, key)];
      assert.ok(where.filter((n) => n > 0).length === 1 && where.reduce((a, b) => a + b, 0) >= 1 && where.every((n) => n <= 1 || key === 'jobs.agents.slots'), `${theme}: ${key} on exactly one page, once (settings ${where[0]}, agents ${where[1]}, mechanism ${where[2]})`);
    }
    assert.deepEqual(realBorders(page), []);
    assert.deepEqual(realBorders(agents), []);
  }
});

// ---- Stage U item 5: the cockpit ---------------------------------------------------------------------------------------------------

const cockpitViews = views.filter((v) => v.id.startsWith('cockpit-'));
const COCKPIT_DIR = path.join(__dirname, '..', 'cockpit');

function cockpitCss(html: string): string {
  return [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
}

test('U5: the cockpit is in the harness in twenty-four states, every theme renders, and it has no border other than none/0', () => {
  assert.deepEqual(cockpitViews.map((v) => v.id).sort(), ['cockpit-config', 'cockpit-empty', 'cockpit-po-agent', 'cockpit-po-board', 'cockpit-po-board-menu', 'cockpit-po-boards', 'cockpit-po-change', 'cockpit-po-overview', 'cockpit-po-reply', 'cockpit-po-ticket', 'cockpit-po-ticket-ask', 'cockpit-po-ticket-class', 'cockpit-po-ticket-class-open', 'cockpit-po-tray', 'cockpit-po-watching', 'cockpit-pr', 'cockpit-row-menu', 'cockpit-ticket', 'cockpit-tray', 'cockpit-tray-empty', 'cockpit-tray-narrow', 'cockpit-whole', 'cockpit-whole-empty', 'cockpit-whole-narrow']);
  for (const view of cockpitViews) {
    for (const theme of HARNESS_THEMES) {
      const page = harnessPage(view, theme);
      assert.ok(page.includes(`vscode-${theme}`));
      assert.deepEqual(realBorders(page), [], `${view.id}/${theme}`);
    }
    assert.ok(realBorders(cockpitCss(view.html)).length === 0);
  }
  // The checker sees a border in the cockpit's own stylesheet (not vacuous).
  assert.deepEqual(realBorders(`${cockpitCss(cockpitViews[0]!.html)} .x { border: 1px solid red; }`), ['border: 1px solid red']);
});

test('U5: queue rows never wrap: key, title and meta are one nowrap ellipsised line each; the pill never shrinks', () => {
  const css = cockpitCss(cockpitViews[0]!.html);
  const kt = /\.row \.k, \.row \.t, \.row \.m \{([^}]*)\}/.exec(css);
  assert.ok(kt, 'the shared rule for k, t and m');
  assert.match(kt[1]!, /white-space:\s*nowrap/);
  assert.match(kt[1]!, /overflow:\s*hidden/);
  assert.match(kt[1]!, /text-overflow:\s*ellipsis/);
  assert.match(kt[1]!, /min-width:\s*0/);
  const pill = /(?:^|\n)\.pill \{([^}]*)\}/.exec(css);
  assert.ok(pill, '.pill rule');
  assert.match(pill[1]!, /flex:\s*none/);
  assert.match(pill[1]!, /white-space:\s*nowrap/);
  // The rendered rows carry the long title whole (it is cut by CSS, not by the model) and a native tooltip.
  const html = cockpitViews[0]!.html;
  assert.match(html, /A very long summary that must never wrap inside the queue row however long it is/);
  assert.match(html, /class="row [^"]*"[^>]* title="/);
});

test('U5: the narrow form (max-width 760px) is one column: the queue, with the Focus opening over it and a Back button', () => {
  const css = cockpitCss(cockpitViews[0]!.html);
  const m = /@media \(max-width: 760px\) \{([\s\S]*?)\n\}/.exec(css);
  assert.ok(m, 'the 760px media query');
  // close-out: minmax(0, 1fr), so a long one-line row is cut by its own ellipsis and does not stretch the only column past the window
  assert.match(m[1]!, /\.panes \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  assert.match(m[1]!, /body\.cockpit \.focuspane \{ display: none; \}/);
  assert.match(m[1]!, /body\.cockpit\.show-focus \.queue \{ display: none; \}/);
  assert.match(m[1]!, /body\.cockpit\.show-focus \.focuspane \{ display: block; \}/);
  assert.match(m[1]!, /\.back \{ display: inline-block; \}/);
  // The page opens with the focus shown when something is selected.
  assert.match(cockpitViews.find((v) => v.id === 'cockpit-ticket')!.html, /<body class="cockpit show-focus">/);
  assert.match(cockpitViews.find((v) => v.id === 'cockpit-empty')!.html, /<body class="cockpit">/);
});

test('U5: the CSP allows only the nonce script, and the cockpit has exactly one script, carrying it', () => {
  for (const view of cockpitViews) {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(view.html)![1]!;
    assert.match(csp, /script-src 'nonce-harness'/);
    assert.doesNotMatch(csp, /unsafe-inline[^;]*script|script-src[^;]*unsafe/);
    const scripts = view.html.match(/<script\b[^>]*>/g) ?? [];
    assert.equal(scripts.length, 1, view.id);
    assert.match(scripts[0]!, /nonce="harness"/);
    assert.doesNotMatch(view.html, / on(click|error|load)=/i, `${view.id}: no inline handler`);
  }
});

test('U5: the settings cog is the LAST control of the top bar, and Configuration swaps Focus for the six sections', () => {
  for (const view of cockpitViews) {
    const right = /<div class="tb-r" id="tb-r">([\s\S]*?)<\/div>\s*<\/header>/.exec(view.html)![1]!;
    const controls = [...right.matchAll(/<(?:button|input|select|a)\b[^>]*>/g)].map((m) => m[0]);
    assert.ok(controls.length >= 3);
    // While the Configuration sheet is open the cog is the selected one (class "cog on").
    assert.match(controls.at(-1)!, /class="cog( on)?" data-act="config"/, view.id);
    assert.equal(controls.filter((c) => /class="cog( on)?"/.test(c)).length, 1);
  }
  const cfg = cockpitViews.find((v) => v.id === 'cockpit-config')!.html;
  // The Configuration sheet of the design (design/2.1/ConfigMenu.dc.html) has seven rows (Expose is its own row); it was six cards. 2.5.1 M6 added the eighth, Configure in chat (cockpit/render.ts, answered by cockpit/panel.ts).
  const cards = [...cfg.matchAll(/data-act="cfg" data-data="([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cards, ['settings', 'setup', 'configure-chat', 'agents', 'mechanism', 'expose', 'commands', 'about']);
  assert.doesNotMatch(cfg, /class="focus tone-/, 'the item Focus is not drawn under Configuration');
});

test('U5: every data-act the renderer emits is handled in panel.ts (page-level or a case in act())', () => {
  const panel = fs.readFileSync(path.join(COCKPIT_DIR, 'panel.ts'), 'utf8');
  const handled = new Set([...panel.matchAll(/case '([a-z-]+)'/g)].map((m) => m[1]!));
  for (const own of ['select', 'back', 'start-click']) handled.add(own); // the page script posts these as message types
  // (1) what the harness pages really contain
  const emitted = new Set<string>();
  for (const view of cockpitViews) for (const m of view.html.matchAll(/data-act="([a-zA-Z-]+)"/g)) emitted.add(m[1]!);
  // (2) what the source can emit: literals in render.ts / focus.ts and every FocusAction id
  const sources = ['render.ts', 'focus.ts'].map((f) => fs.readFileSync(path.join(COCKPIT_DIR, f), 'utf8'));
  for (const src of sources) for (const m of src.matchAll(/data-act="([a-z-]+)"/g)) emitted.add(m[1]!);
  for (const m of sources[1]!.matchAll(/\bid: '([a-z][a-z-]*)'/g)) emitted.add(m[1]!);
  for (const m of sources[1]!.matchAll(/\{ id: '([a-z-]+)', label:/g)) emitted.add(m[1]!);
  for (const t of TABS) emitted.delete(t.id); // tab ids are the DATA of the `tab` act
  // The notification acts (`n-open`, `n-see-all` ...) are posted as { type: 'notify', op } and handled by a case of the same op in notifyOp.
  assert.match(fs.readFileSync(path.join(COCKPIT_DIR, 'render.ts'), 'utf8'), /post\(\{ type: 'notify', op: act\.slice\(2\)/);
  assert.match(panel, /case 'notify':/);
  for (const a of [...emitted]) if (a.startsWith('n-') && handled.has(a.slice(2))) emitted.delete(a);
  assert.ok(emitted.size > 30, `found ${emitted.size} acts`);
  for (const must of ['mode', 'autonomous', 'bell', 'stop', 'resume', 'config', 'refresh', 'filter-tab', 'toggle-ignored', 'start-click', 'tab', 'life-accept', 'pr-review', 'refine-po', 'promote-adhoc', 'cfg']) assert.ok(emitted.has(must), `${must} is emitted`);
  // The PO surface answers its own `po-` acts (po/cockpit/surface.ts `handle`; `PO_PAGE_ACTS` are answered by the page script). panel.ts only routes them.
  const poEmitted = [...emitted].filter((x) => x.startsWith('po-'));
  assert.ok(poEmitted.length >= 5, `found ${poEmitted.length} PO acts`);
  const poKnown = new Set<string>([...PO_ACTS, ...PO_PAGE_ACTS]);
  assert.deepEqual(poEmitted.filter((x) => !poKnown.has(x)).sort(), [], 'a po- act the PO surface does not answer');
  assert.ok(poEmitted.includes('po-option') && poEmitted.includes('po-tab'));
  for (const a of poEmitted) emitted.delete(a);
  const missing = [...emitted].filter((a) => !handled.has(a)).sort();
  assert.deepEqual(missing, [], `acts with no handler in panel.ts: ${missing.join(', ')}`);
});

test('U5: the cockpit stylesheet draws colour from theme tokens: no colour literal, state colour only on state elements', () => {
  for (const view of cockpitViews) {
    const own = [...view.html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!).find((b) => b.includes('body.cockpit {'));
    assert.ok(own, 'the cockpit\'s own style block');
    const css = own.replace(/\/\*[\s\S]*?\*\//g, '');
    const literals = (css.match(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g) ?? []).filter((c) => !/^#(f3f3f3|ffffff|1a1a1a)$/.test(c));
    assert.deepEqual(literals, [], view.id);
  }
});

test('Every PO page with a way back draws the ONE crumb (po/cockpit/crumb.ts), once, above its header', async () => {
  const { allHarnessViews } = await import('./harness.js');
  const views = await allHarnessViews();
  const pages = ['cockpit-po-ticket', 'cockpit-po-reply', 'cockpit-po-create', 'cockpit-po-create-defect', 'cockpit-po-batch', 'cockpit-po-batch-open', 'cockpit-po-new-source', 'cockpit-po-board'];
  for (const id of pages) {
    const v = views.find((x) => x.id === id);
    assert.ok(v, id);
    assert.equal([...v!.html.matchAll(/<nav class="crumb pcrumb" aria-label="Breadcrumb" data-crumb><button type="button" class="quiet pcb" data-act="[^"]+"[^>]*><svg width="16" height="16"/g)].length, 1, `${id}: the shared crumb, once`);
    assert.doesNotMatch(v!.html, /<div class="crumb"><button type="button" class="act ghost"/, `${id}: no older crumb`);
    assert.doesNotMatch(v!.html, /<section class="card fcard">\s*<nav class="crumb pcrumb"/, `${id}: not inside the header card`);
  }
});

test('C-05/C-04: the cockpit-po-reply fixture draws the choice card (radios, Apply) for the item it was drawn with, and no reply box; the card says its item', async () => {
  const { allHarnessViews } = await import('./harness.js');
  const v = (await allHarnessViews()).find((x) => x.id === 'cockpit-po-reply');
  assert.ok(v, 'the fixture row exists');
  assert.match(v!.html, /<fieldset class="dchoice" data-select="one" data-item="needs-you:BILL-14"/, 'the fieldset carries the item id the card was drawn with');
  assert.match(v!.html, /data-act="choice-apply">Apply</);
  assert.doesNotMatch(v!.html, /id="po-reply"/, 'no reply box is drawn');
});
