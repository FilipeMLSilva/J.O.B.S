// WCAG 2.2 contrast of the Dev and PO cockpit (and the menu pages' shared chrome), computed from the real stylesheets for the editor colours
// of VS Code's default themes. Text (muted and placeholder text included) needs 4.5:1 against the background it actually sits on, tinted chip,
// card and banner fills included; a UI boundary (checkbox, focus ring) needs 3:1. A colour change that drops a pair under its floor fails here.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COCKPIT_CSS } from '../cockpit/render.js';
import { PAGE_CSS } from './chrome.js';
import { contrast, customProps, declared, evalColor, hex, over, parseHex, type Env } from './contrast.js';
import { sharedCss } from './theme.js';

interface Fixture {
  name: string;
  /** The class VS Code puts on the webview body for the theme's kind. */
  body: string;
  /** The `--vscode-*` variables the stylesheets read (theme-defaults/themes/*.json; unset keys take VS Code's built-in default). */
  vscode: Record<string, string>;
}

const FIXTURES: readonly Fixture[] = [
  { name: 'Dark Modern', body: 'body.vscode-dark', vscode: { '--vscode-editor-background': '#1F1F1F', '--vscode-foreground': '#CCCCCC', '--vscode-sideBar-background': '#181818', '--vscode-editorWarning-foreground': '#CCA700' } },
  { name: 'Light Modern', body: 'body.vscode-light', vscode: { '--vscode-editor-background': '#FFFFFF', '--vscode-foreground': '#3B3B3B', '--vscode-sideBar-background': '#F8F8F8', '--vscode-editorWarning-foreground': '#BF8803' } },
  { name: 'Dark 2026', body: 'body.vscode-dark', vscode: { '--vscode-editor-background': '#121314', '--vscode-foreground': '#BFBFBF', '--vscode-sideBar-background': '#191A1B', '--vscode-editorWarning-foreground': '#CCA700' } },
  { name: 'Light 2026', body: 'body.vscode-light', vscode: { '--vscode-editor-background': '#FFFFFF', '--vscode-foreground': '#202020', '--vscode-sideBar-background': '#FAFAFD', '--vscode-editorWarning-foreground': '#BF8803' } },
  // A popular third-party dark theme with a lighter editor background than the defaults (the person who asked for this pass uses it).
  { name: 'One Dark Pro Darker', body: 'body.vscode-dark', vscode: { '--vscode-editor-background': '#23272E', '--vscode-foreground': '#CCCCCC', '--vscode-sideBar-background': '#1E2227', '--vscode-editorWarning-foreground': '#D19A66' } },
  { name: 'Dark High Contrast', body: 'body.vscode-high-contrast', vscode: { '--vscode-editor-background': '#000000', '--vscode-foreground': '#FFFFFF', '--vscode-sideBar-background': '#000000', '--vscode-editorWarning-foreground': '#FFF200' } },
  { name: 'Light High Contrast', body: 'body.vscode-high-contrast-light', vscode: { '--vscode-editor-background': '#FFFFFF', '--vscode-foreground': '#292929', '--vscode-sideBar-background': '#FFFFFF', '--vscode-editorWarning-foreground': '#895503' } },
];

const SHARED = sharedCss();
const COCKPIT = `${SHARED}\n${COCKPIT_CSS}`;
const PAGE = `${SHARED}\n${PAGE_CSS}`;

function envOf(f: Fixture, css: string, page: string): Env {
  return { ...f.vscode, ...customProps(css, 'body'), ...customProps(css, f.body), ...customProps(css, page) };
}

const TEXT = 4.5;
const UI = 3;
const SURFACES = ['--page', '--bg', '--s0', '--s1', '--s2', '--s3'] as const;
const HUE_SURFACES = ['--page', '--bg', '--s0', '--s1', '--s2'] as const;
const TONES = ['--queue-yellow', '--queue-blue', '--queue-green', '--state-fault', '--dim'] as const;
const TAGS = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `--tag-${n}`);

interface Pair {
  what: string;
  fg: string;
  bg: string;
  /** What a translucent background is painted over. */
  under?: string;
  min?: number;
  /** Extra custom properties (the element's --tone or --tg). */
  with?: Record<string, string>;
}

const c = (sel: string, prop = 'color') => declared(COCKPIT, sel, prop);
const tone = (t: string) => ({ '--tone': `var(${t})` });
const tag = (t: string) => ({ '--tg': `var(${t})` });

/** Every text colour × background the cockpit pages rely on. Selectors are looked up in the real stylesheet, so a rule's change is measured. */
function cockpitPairs(): Pair[] {
  const pairs: Pair[] = [];
  // The grey text tokens on every neutral surface (--s3 is the hover / selected fill); a state or tag hue on the surfaces text in a hue sits on.
  for (const t of ['--fg', '--dim', '--muted']) for (const s of SURFACES) pairs.push({ what: `${t} on ${s}`, fg: `var(${t})`, bg: `var(${s})` });
  for (const t of ['--queue-yellow', '--queue-blue', '--queue-green', '--state-fault', '--state-decide', ...TAGS]) for (const s of HUE_SURFACES) pairs.push({ what: `${t} on ${s}`, fg: `var(${t})`, bg: `var(${s})` });
  // Tinted chips: their tone on a tint of itself (rest and hover).
  for (const t of TONES) {
    for (const sel of ['.pill', '.pchip.cur', '.ptrail', '.wty', '.caution', '.act.toned']) pairs.push({ what: `${sel} ${t}`, fg: c(sel), bg: c(sel, 'background'), with: tone(t) });
    pairs.push({ what: `.tgroup chip ${t}`, fg: c('.tgroup > summary .chip'), bg: c('.tgroup > summary .chip', 'background'), with: tone(t) });
    // The decision / needs-you card: its kicker (IN PROGRESS BY …) in the tone, its question, its notes, on the card tint and the inner tint.
    for (const card of ['.decision', '.dcard']) {
      pairs.push({ what: `${card} kicker ${t}`, fg: c('.tl'), bg: c(card, 'background'), with: tone(t) });
      for (const txt of ['--fg', '--dim', '--muted']) pairs.push({ what: `${card} ${txt} ${t}`, fg: `var(${txt})`, bg: c(card, 'background'), with: tone(t) });
      pairs.push({ what: `${card} .note ${t}`, fg: c('.note'), bg: 'var(--tonebg)', with: { ...tone(t), '--tonebg': declared(COCKPIT, card, '--tonebg') } });
    }
    for (const txt of ['--dim', '--muted']) pairs.push({ what: `.rows li tinted ${txt} ${t}`, fg: `var(${txt})`, bg: c('.rows li.tone-yellow', 'background'), with: tone(t) });
  }
  for (const t of ['--queue-yellow', '--queue-blue', '--queue-green', '--state-fault']) {
    pairs.push({ what: `.act.toned:hover ${t}`, fg: c('.act.toned'), bg: c('.act.toned:focus-visible', 'background'), with: tone(t) });
    pairs.push({ what: `.act.toned.primary ${t}`, fg: c('.act.toned.primary'), bg: c('.act.toned.primary', 'background'), with: tone(t) });
    pairs.push({ what: `.act.toned.primary:hover ${t}`, fg: c('.act.toned.primary'), bg: c('.act.toned.primary:focus-visible', 'background'), with: tone(t) });
  }
  pairs.push({ what: '.chip-btn.danger', fg: c('.chip-btn.danger'), bg: c('.chip-btn.danger', 'background'), with: tone('--state-fault') });
  pairs.push({ what: '.chip-btn.danger:hover', fg: c('.chip-btn.danger'), bg: c('.chip-btn.danger:focus-visible', 'background'), with: tone('--state-fault') });
  pairs.push({ what: '.chip-btn.on (Autonomous)', fg: c('.chip-btn.on'), bg: c('.chip-btn.on', 'background') });
  pairs.push({ what: '.badge', fg: c('.badge'), bg: c('.badge', 'background') });
  pairs.push({ what: '.start.started', fg: c('.start.started'), bg: c('.start.started', 'background') });
  pairs.push({ what: '.focus board chip on', fg: c('.focus[data-view="board"] .fchip.on'), bg: c('.focus[data-view="board"] .fchip.on', 'background') });
  pairs.push({ what: '.bstatus .busy', fg: c('.busy'), bg: c('.bstatus .busy', 'background') });
  // Tag chips: epic / label chips and avatars, on a tint of their hue.
  for (const t of TAGS) {
    pairs.push({ what: `.lab ${t}`, fg: c('.lab'), bg: c('.lab', 'background'), with: tag(t) });
    pairs.push({ what: `.wav ${t}`, fg: c('.wav'), bg: c('.wav', 'background'), with: tag(t) });
    for (const txt of ['--fg', '--dim']) pairs.push({ what: `swimlane head ${txt} ${t}`, fg: `var(${txt})`, bg: c('details.wswim > summary', 'background'), with: tag(t) });
  }
  // Selected and flagged rows: the key, the title, the meta line.
  for (const sel of ['.row.sel', '.bcard.sel', '.nr.sel', '.menu .mi.on', '.crit li.proposed', '.bcard.wflag', '.wswim .bcard.wflag:hover', '.ptray', '.diff .a'])
    for (const txt of ['--fg', '--dim', '--muted']) pairs.push({ what: `${sel} ${txt}`, fg: `var(${txt})`, bg: c(sel, 'background'), with: tone('--queue-green') });
  for (const txt of ['--fg', '--dim', '--muted']) pairs.push({ what: `.rowfloat ${txt}`, fg: `var(${txt})`, bg: c('.rowfloat', 'background') });
  // Text on the fill of the rule it sits in, both looked up: the right-click menus (Dev queue, PO board), the PO ticket focus (header, lifecycle bar,
  // tabs, "Ready to develop?" lines, Classification pickers), the Create / batch views (section heads, the "What's left" panel) and the estimate line.
  const on = (text: string, fill: string, fillProp = 'background'): Pair => ({ what: `${text} on ${fill}`, fg: c(text), bg: c(fill, fillProp) });
  pairs.push(
    on('.wmenu .wm-cap', '.wmenu'),
    on('.wmenu .wm-k', '.wmenu .wm-h'),
    on('.wmenu .wm-t', '.wmenu .wm-h'),
    on('.wmenu .wm-f', '.wmenu .wm-f'),
    on('.wmenu .wm-n', '.wmenu .wm-n'),
    on('.wmenu .wm-i', '.wmenu .mi:focus-visible'),
    on('.menu .mi', '.wmenu .mi:focus-visible'),
    on('.fk .key', '.card'),
    on('.lbl', '.card'),
    on('.note2', '.card'),
    on('.startnote.est.tone-grey', '.card'),
    on('.stage', '.card'),
    on('.stage.done', '.card'),
    on('.tab', '.card'),
    on('.tab', '.tab:focus-visible'),
    on('.tab.on', '.tab.on'),
    on('.phase .pd', '.phase'),
    on('.phase.dor .pd', '.phase'),
    on('.pick .ph', '.pick'),
    on('.pick .pload', '.pick'),
    on('.pick .chip', '.pick .chip'),
    on('.tgroup .gs', '.tgroup'),
    on('.tgroup .gn', '.tgroup'),
    on('.rows .tm', '.rows li'),
    on('.rows .rs', '.rows li'),
    on('.cleft .gready', '.card'),
    on('.cleft .grp h3', '.card'),
    on('.chip', '.chip'),
  );
  for (const t of ['--queue-blue', '--queue-yellow', '--state-fault']) pairs.push({ what: `.stage in ${t} on .card`, fg: 'var(--tone)', bg: c('.card', 'background'), with: tone(t) });
  // The maintenance banner: a warning tint over the page.
  pairs.push({ what: '.mbanner', fg: c('.mbanner'), bg: c('.mbanner', 'background'), under: 'var(--page)' });
  // Placeholders: an input's hint text on the fields' fills.
  for (const s of ['--s1', '--s2', '--bg']) pairs.push({ what: `::placeholder on ${s}`, fg: declared(COCKPIT, '::placeholder', 'color'), bg: `var(${s})` });
  // UI boundaries: the checkbox ring, the selected card ring.
  for (const s of ['--bg', '--s1']) pairs.push({ what: `.cbox ring on ${s}`, fg: 'var(--muted)', bg: `var(${s})`, min: UI });
  pairs.push({ what: '.bcard.sel ring', fg: 'var(--queue-blue)', bg: c('.bcard.sel', 'background'), min: UI });
  // The in-page picker's checkbox: its ring on the list, its tick on the ticked fill
  pairs.push({ what: '.menu .mi .cbx ring on .menu', fg: 'var(--muted)', bg: c('.menu', 'background'), min: UI });
  pairs.push({ what: '.menu .mi.on .cbx tick', fg: c('.menu .mi.on .cbx'), bg: c('.menu .mi.on .cbx', 'background'), min: UI });
  return pairs;
}

/** The menu pages (Settings, Setup, Agents, Mechanism): the same tokens through ui/chrome.ts. */
function pagePairs(): Pair[] {
  const p = (sel: string, prop = 'color') => declared(PAGE, sel, prop);
  const pairs: Pair[] = [];
  for (const s of ['--page', '--panel', '--chip', '--btn', '--sel']) pairs.push({ what: `.pg-lbl on ${s}`, fg: p('.pg-lbl'), bg: `var(${s})` });
  for (const t of ['--green', '--amber', '--blue', '--red', '--grey']) pairs.push({ what: `.pg-pill ${t}`, fg: p('.pg-pill'), bg: p('.pg-pill', 'background'), with: { '--tone': `var(${t})` } });
  for (const s of ['--panel', '--need', '--need2']) pairs.push({ what: `--needt on ${s}`, fg: 'var(--needt)', bg: `var(${s})` });
  return pairs;
}

function failures(pairs: readonly Pair[], env: Env): string[] {
  const out: string[] = [];
  for (const pair of pairs) {
    const e = { ...env, ...pair.with };
    let bg = evalColor(pair.bg, e);
    if (bg.a < 1) bg = over(bg, evalColor(pair.under ?? 'var(--bg)', e));
    const fg = evalColor(pair.fg, e);
    const ratio = contrast(fg, bg);
    const min = pair.min ?? TEXT;
    if (ratio < min) out.push(`${pair.what}: ${hex(fg)} on ${hex(bg)} = ${ratio.toFixed(2)} (< ${min})`);
  }
  return out;
}

for (const f of FIXTURES) {
  test(`contrast: the cockpit (Dev and PO) in ${f.name}`, () => {
    const bad = failures(cockpitPairs(), envOf(f, COCKPIT, 'body.cockpit'));
    assert.deepEqual(bad, [], `under the WCAG floor in ${f.name}:\n${bad.join('\n')}`);
  });
  test(`contrast: the menu pages' chrome in ${f.name}`, () => {
    const bad = failures(pagePairs(), envOf(f, PAGE, 'body.pg'));
    assert.deepEqual(bad, [], `under the WCAG floor in ${f.name}:\n${bad.join('\n')}`);
  });
}

test('contrast: secondary text stays quieter than primary text, and muted quieter than secondary', () => {
  for (const f of FIXTURES) {
    const env = envOf(f, COCKPIT, 'body.cockpit');
    const bg = evalColor('var(--bg)', env);
    const [fg, dim, muted] = ['--fg', '--dim', '--muted'].map((t) => contrast(evalColor(`var(${t})`, env), bg));
    assert.ok(fg > dim && dim > muted, `${f.name}: fg ${fg.toFixed(2)} > dim ${dim.toFixed(2)} > muted ${muted.toFixed(2)}`);
  }
});

test('contrast: no text is dimmed with opacity in the cockpit, only with a colour (a ratio can be measured)', () => {
  // Disabled controls (exempt in WCAG), a card in flight or being dragged, and icons / bars are the only things the cockpit dims with opacity.
  const allowed = /\[disabled\]|\.dragging|\.bdragging|\.busy\b|svg|\.x\b|\.btrack/;
  const dimmed = [...COCKPIT_CSS.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^}]*\bopacity:\s*0?\.\d+/g)].flatMap((m) => m[1].split(',').map((sel) => sel.trim())).filter((sel) => !allowed.test(sel));
  assert.deepEqual(dimmed, []);
});

test('contrast: the evaluator agrees with known WCAG values', () => {
  assert.equal(contrast(parseHex('#000'), parseHex('#fff')).toFixed(2), '21.00');
  assert.equal(contrast(parseHex('#767676'), parseHex('#ffffff')).toFixed(2), '4.54');
  assert.equal(hex(evalColor('color-mix(in srgb, #ffffff 50%, #000000)', {})), '#808080');
  assert.equal(hex(evalColor('color-mix(in srgb, var(--a, #ff0000) 25%, transparent)', {})), '#ff000040');
});
