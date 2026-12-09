// The one stylesheet every J.O.B.S webview shares (C7). It grew out of A7's
// decide-panel stylesheet (which PO reuses), now moved here so there is one
// copy: decide, PO, briefing, wizard, inbox and the sidebar all take it from
// `sharedCss()`. Free of `vscode`, so it is unit-testable and the UI harness
// can render it in a plain browser.
//
// The lab's design system, restated where it is enforced:
//  - No borders. Separation is fill, elevation and space. (`border: 0` is the
//    only border declaration allowed; ui/harness.test.ts fails the build on
//    any other.)
//  - Colour is reserved for state. Surfaces are achromatic: they are mixed
//    from the editor's own foreground and background (`--vscode-*` tokens),
//    so they sit natively in any theme. Hue only appears as a --state-* token.
//  - State colours are chosen per theme, not inverted. Amber glows on dark
//    but is muddy on light, so light takes blue: same meaning, different hex.
//    Defined per body.vscode-dark / vscode-light / vscode-high-contrast /
//    vscode-high-contrast-light (the classes VS Code puts on a webview body).
//  - The single red (--state-fault) is used for fault and nowhere else.
//  - Large text is Manrope Light, numbers are IBM Plex Mono (ExtraLight when
//    large). The font files ship in media/fonts and load from the extension's
//    own webview origin; with no `fontBase` the stack falls back to the VS
//    Code font and nothing is fetched.
//  - Overlapping surfaces use reciprocal focus (`.overlap`): the one under
//    the cursor comes forward, the other dims.

import { randomBytes } from 'node:crypto';
import { PRESS_CSS, PRESS_SCRIPT } from './pressFeedback.js';
import { BUSY_CSS } from './busy.js';

/** What a builder needs from its host. All optional: with none, a page still
 * renders (VS Code font, a fresh nonce, a CSP that allows nothing remote). */
export interface UiOptions {
  /** CSP nonce for the page's own <script>. A fresh random one by default. */
  nonce?: string;
  /** `webview.cspSource` in production; the harness passes `file:`. */
  cspSource?: string;
  /** Folder URI the bundled font files are served from (no trailing slash). */
  fontBase?: string;
}

export function freshNonce(): string {
  return randomBytes(16).toString('base64url');
}

export function resolveUi(ui: UiOptions | undefined): Required<Pick<UiOptions, 'nonce'>> & UiOptions {
  return { ...ui, nonce: ui?.nonce ?? freshNonce() };
}

/** The Content-Security-Policy. Nothing remote, ever: scripts need the page's
 * nonce, fonts load only from the webview's own origin, no images, no frames. */
export function cspContent(ui: UiOptions & { nonce: string }): string {
  const font = ui.cspSource ? `font-src ${ui.cspSource}` : "font-src 'none'";
  return `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${ui.nonce}'; ${font}; img-src 'none'`;
}

export const FONT_FILES = {
  manrope300: 'manrope-latin-300-normal.woff2',
  mono200: 'ibm-plex-mono-latin-200-normal.woff2',
  mono300: 'ibm-plex-mono-latin-300-normal.woff2',
} as const;

function fontFaces(fontBase: string | undefined): string {
  if (!fontBase) return '';
  const face = (family: string, weight: number, file: string) =>
    `@font-face { font-family: '${family}'; font-weight: ${weight}; font-style: normal; font-display: swap; src: url('${fontBase}/${file}') format('woff2'); }`;
  return [
    face('Manrope', 300, FONT_FILES.manrope300),
    face('IBM Plex Mono', 200, FONT_FILES.mono200),
    face('IBM Plex Mono', 300, FONT_FILES.mono300),
  ].join('\n');
}

/** Per-theme token values. Surfaces fall back to these only when VS Code's own
 * variables are absent (the harness); in the editor the `--vscode-*` win. */
interface ThemeTokens {
  selector: string;
  bg: string;
  sidebar: string;
  fg: string;
  working: string;
  decide: string;
  degraded: string;
  fault: string;
  onState: string;
  /** The queue states' colours (stage S5): yellow, blue, green. Red is the one red (--state-fault); grey is the dim text colour. Chosen per theme, not inverted. */
  qYellow: string;
  qBlue: string;
  qGreen: string;
  /** The eight tag hues of a label or component chip (design/2.3/KIT.md "Tag colours"; po/tagHue.ts picks one per name). Muted, none is a state colour. */
  tags: readonly string[];
}

// contrast pass: every hue here (state, queue and tag) reads at 4.5:1 or more as text on the surfaces and on its own chip tint, in
// VS Code's default themes; ui/contrast.test.ts measures each pair from the stylesheets, so a new value that drops one fails there.
const TAGS_DARK = ['#c3acf2', '#e9a0d0', '#d5a7e9', '#62cdc4', '#acb8d0', '#d1b295', '#e5a6b2', '#a6c76c'] as const;
const TAGS_LIGHT = ['#6844bb', '#a12478', '#8638a3', '#076762', '#4c5b7c', '#795535', '#a42f49', '#486611'] as const;

export const THEMES: readonly ThemeTokens[] = [
  // Dark: amber glows, so working is amber; the observer-eye cyan means "needs you".
  { selector: 'body.vscode-dark', bg: '#14161a', sidebar: '#1b1d22', fg: '#eceef1', working: '#ffb454', decide: '#5ad1e6', degraded: '#c8a56a', fault: '#ff8989', onState: '#0a0a0a', qYellow: '#e6c15a', qBlue: '#6cb4ff', qGreen: '#6fd08c', tags: TAGS_DARK },
  // Light: amber is muddy, so working is blue; decide is a deep teal, degraded a muted blue-grey.
  { selector: 'body.vscode-light', bg: '#ffffff', sidebar: '#f3f3f5', fg: '#1a1a1a', working: '#2f6fed', decide: '#0a697c', degraded: '#4a6898', fault: '#b8151a', onState: '#ffffff', qYellow: '#855800', qBlue: '#0b5cad', qGreen: '#176e30', tags: TAGS_LIGHT },
  { selector: 'body.vscode-high-contrast', bg: '#000000', sidebar: '#000000', fg: '#ffffff', working: '#ffd27a', decide: '#7ee8fa', degraded: '#e0c080', fault: '#ff8080', onState: '#000000', qYellow: '#ffd866', qBlue: '#8cc8ff', qGreen: '#8cf0a8', tags: TAGS_DARK },
  { selector: 'body.vscode-high-contrast-light', bg: '#ffffff', sidebar: '#ffffff', fg: '#000000', working: '#0033cc', decide: '#005a6b', degraded: '#3a4f80', fault: '#a00000', onState: '#ffffff', qYellow: '#6e4b00', qBlue: '#003d99', qGreen: '#005c1f', tags: TAGS_LIGHT },
];

function themeBlock(t: ThemeTokens): string {
  return [
    `${t.selector} {`,
    `  --bg: var(--vscode-editor-background, ${t.bg}); --fg: var(--vscode-foreground, ${t.fg});`,
    `  --state-working: ${t.working}; --state-decide: ${t.decide}; --state-degraded: ${t.degraded}; --state-fault: ${t.fault}; --on-state: ${t.onState};`,
    `  --queue-yellow: ${t.qYellow}; --queue-blue: ${t.qBlue}; --queue-green: ${t.qGreen}; --queue-grey: var(--dim);`,
    `  ${t.tags.map((c, n) => `--tag-${n + 1}: ${c};`).join(' ')}`,
    '}',
  ].join('\n');
}

const BASE = `
:root { color-scheme: light dark; }
body {
  --bg: var(--vscode-editor-background, #ffffff); --fg: var(--vscode-foreground, #1a1a1a);
}
body.sidebar { --bg: var(--vscode-sideBar-background, #f3f3f3); }
body {
  /* Secondary and muted text: quieter than --fg, still 4.5:1 on --s3 (the hover / selected fill) in VS Code's default themes (ui/contrast.test.ts). */
  --dim: color-mix(in srgb, var(--fg) 88%, var(--bg));
  --muted: color-mix(in srgb, var(--fg) 80%, var(--bg));
  --s1: color-mix(in srgb, var(--fg) 5%, var(--bg));
  --s2: color-mix(in srgb, var(--fg) 9%, var(--bg));
  --s3: color-mix(in srgb, var(--fg) 14%, var(--bg));
  --s4: color-mix(in srgb, var(--fg) 21%, var(--bg));
}
* { box-sizing: border-box; }
body {
  margin: 0; padding: 20px; background: var(--bg); color: var(--fg);
  font-family: 'Manrope', var(--vscode-font-family, ui-sans-serif), system-ui, sans-serif; font-weight: 300;
}
body.sidebar { padding: 8px; overflow: hidden; }
.mono, .num { font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; font-weight: 300; }
.num.big { font-weight: 200; }
h1 { font-weight: 300; font-size: 1.3rem; margin: 0 0 4px; }
h2 { font-weight: 300; font-size: 1.1rem; margin: 0 0 6px; }
h3 { font-weight: 400; font-size: 0.82rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; margin: 0 0 8px; }
p.lead { color: var(--dim); margin: 0 0 18px; font-size: 0.9rem; }
.muted { color: var(--muted); }
.empty { color: var(--dim); padding: 10px 0; }
.fail { color: var(--state-fault); }
a { color: var(--fg); text-decoration: underline; text-underline-offset: 3px; }
::placeholder { color: var(--muted); opacity: 1; }

/* Buttons and fields: fill only, no lines. */
button {
  font: inherit; font-size: 0.85rem; color: var(--fg); background: var(--s2); border: 0; border-radius: 9px;
  padding: 6px 12px; cursor: pointer;
}
button:hover, button:focus-visible { background: var(--s3); outline: none; }
.waiting-badge { display: inline-block; background: var(--s2); color: var(--dim); border-radius: 999px; padding: 2px 10px; font-size: 0.78rem; margin-left: 8px; }

/* Decide / PO cards (A7). */
#list { display: grid; gap: 12px; }
.item { background: var(--s1); border-radius: 14px; padding: 14px 16px; display: grid; gap: 10px; }
.item .q { margin: 0; font-size: 0.95rem; }
.item .ctx { margin: 0; color: var(--muted); font-size: 0.82rem; }
.opts { display: grid; gap: 6px; }
.opt { text-align: left; font: inherit; font-size: 0.88rem; color: var(--fg); background: var(--s2); border: 0; border-radius: 9px; padding: 8px 12px; cursor: pointer; display: flex; gap: 10px; align-items: baseline; width: 100%; }
.opt:hover, .opt:focus-visible { background: var(--s3); outline: none; }
.opt.recommended { background: var(--s3); }
.opt .k { font-family: 'IBM Plex Mono', ui-monospace, monospace; color: var(--dim); }
.opt .ot { flex: 1; }
/* "recommended" is not a state, so it carries no hue: a small uppercase fill pill. */
.opt .rec { font-size: 0.62rem; letter-spacing: 0.06em; text-transform: uppercase; color: var(--fg); background: var(--s4); border-radius: 999px; padding: 1px 8px; margin-left: 6px; white-space: nowrap; }
.opt .cf { font-family: 'IBM Plex Mono', ui-monospace, monospace; font-size: 0.78rem; color: var(--muted); }
.other, .why { display: flex; gap: 10px; align-items: center; background: var(--s2); border-radius: 9px; padding: 6px 12px; }
.why { background: var(--s1); }
.other input, .why input { flex: 1; border: 0; background: transparent; color: var(--fg); font: inherit; font-size: 0.85rem; padding: 3px 0; outline: none; }
.other:focus-within, .why:focus-within { background: var(--s3); }
.row { display: flex; gap: 8px; }

/* Resizable panes. Each pane is a size container, so its text can scale to the
 * pane it is in (cqw / cqh / @container) instead of to the window. */
.panes { display: flex; flex-direction: column; height: calc(100vh - 16px); min-height: 160px; }
.pane {
  container-type: size; container-name: pane; position: relative; overflow: auto; min-height: 72px;
  background: var(--s1); border-radius: 14px; padding: 12px 14px;
}
.pane.fixed { flex: 0 0 var(--pane-a, auto); max-height: calc(100% - 12px - 72px); }
/* A pane that sizes to its content until the splitter is used. Size containment
 * would collapse it, so it contains inline size only: text scales to its width. */
.pane.fit { container-type: inline-size; }
.pane.fit .headline { font-size: clamp(1.1rem, 9cqw, 2rem); overflow-wrap: anywhere; }
.pane.fit .detail { font-size: clamp(0.72rem, 4.6cqw, 0.95rem); overflow-wrap: anywhere; }
.pane.grow { flex: 1 1 0; }
.splitter { flex: 0 0 12px; cursor: row-resize; touch-action: none; position: relative; outline: none; }
.splitter::after { content: ''; position: absolute; left: 50%; top: 4px; width: 32px; height: 4px; margin-left: -16px; border-radius: 2px; background: var(--s3); transition: background 0.15s; }
.splitter:hover::after, .splitter:focus-visible::after, .splitter.dragging::after { background: var(--dim); }

/* Text scaled to its pane. */
.headline { font-weight: 300; margin: 0; line-height: 1.05; font-size: clamp(1.1rem, min(11cqw, 24cqh), 2.6rem); }
.detail { margin: 6px 0 0; color: var(--dim); font-size: clamp(0.72rem, min(4.6cqw, 9cqh), 0.95rem); }
.lane { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; padding: 6px 2px; font-size: clamp(0.72rem, 4.4cqw, 0.95rem); }
.lane .label { color: var(--dim); }
.lane .value { font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; font-weight: 300; text-align: right; }
.lane .value.unavailable { color: var(--muted); font-style: italic; }
.lane .value.t-working { color: var(--state-working); }
.lane .value.t-decide { color: var(--state-decide); }
.lane .value.t-degraded { color: var(--state-degraded); }
.lane .value.t-fault { color: var(--state-fault); }
@container pane (max-width: 220px) {
  .lane { flex-direction: column; align-items: flex-start; gap: 0; }
  .lane .value { text-align: left; }
  .actions button { width: 100%; }
}
@container pane (max-height: 120px) {
  .detail { display: none; }
}
.actions { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.actions button.primary { background: var(--s4); }

/* Reciprocal focus: when two surfaces overlap, the one under the cursor (or
 * holding keyboard focus) comes forward and the other dims. Never both at
 * full strength while one is being pointed at. */
.overlap { position: relative; display: grid; }
.overlap > .surface { grid-area: 1 / 1; transition: opacity 0.18s ease, transform 0.18s ease; }
.overlap:hover > .surface, .overlap:focus-within > .surface { opacity: 0.4; }
.overlap > .surface:hover, .overlap > .surface:focus-within { opacity: 1; z-index: 3; }
@media (prefers-reduced-motion: reduce) { .overlap > .surface { transition: none; } }

/* The orb. Six states; each differs in shape as well as colour. */
.orb { display: block; width: clamp(48px, 30cqw, 120px); height: auto; --hue: var(--dim); }
.orb .halo { fill: var(--hue); opacity: 0.16; }
.orb .ring { fill: none; stroke: var(--hue); stroke-width: 2; opacity: 0; }
.orb .core { fill: var(--s3); }
.orb .eye { fill: var(--dim); }
.orb .glyph-stop, .orb .glyph-bang { display: none; }
.orb[data-state='working'] { --hue: var(--state-working); }
.orb[data-state='working'] .core { fill: var(--state-working); }
.orb[data-state='working'] .eye { fill: var(--on-state); }
.orb[data-state='needs-decision'] { --hue: var(--state-decide); }
.orb[data-state='needs-decision'] .core { fill: var(--s2); }
.orb[data-state='needs-decision'] .eye { fill: var(--state-decide); }
.orb[data-state='needs-decision'] .ring { opacity: 0.9; }
.orb[data-state='degraded'] { --hue: var(--state-degraded); }
.orb[data-state='degraded'] .core { fill: var(--state-degraded); opacity: 0.85; }
.orb[data-state='degraded'] .eye { fill: var(--on-state); }
.orb[data-state='degraded'] .ring { opacity: 0.9; stroke-dasharray: 5 7; }
.orb[data-state='fault'] { --hue: var(--state-fault); }
.orb[data-state='fault'] .core { fill: var(--state-fault); }
.orb[data-state='fault'] .eye { display: none; }
.orb[data-state='fault'] .glyph-bang { display: block; fill: var(--on-state); }
.orb[data-state='stopped'] .halo { opacity: 0.08; }
.orb[data-state='stopped'] .core { fill: var(--s2); }
.orb[data-state='stopped'] .eye { display: none; }
.orb[data-state='stopped'] .glyph-stop { display: block; fill: var(--dim); }
@media (prefers-reduced-motion: no-preference) {
  .orb[data-state='working'] .halo { animation: orb-breathe 2.6s ease-in-out infinite; transform-origin: 50px 50px; }
  .orb[data-state='needs-decision'] .ring { animation: orb-ring 1.8s ease-out infinite; transform-origin: 50px 50px; }
}
@keyframes orb-breathe { 0%, 100% { transform: scale(0.94); opacity: 0.14; } 50% { transform: scale(1.04); opacity: 0.3; } }
@keyframes orb-ring { 0% { transform: scale(0.8); opacity: 0.9; } 100% { transform: scale(1.1); opacity: 0; } }
`;

/** The shared CSS text (no <style> tags): fonts, tokens, per-theme state colours, components. */
export function sharedCss(ui?: UiOptions): string {
  return [fontFaces(ui?.fontBase), BASE.trim(), ...THEMES.map(themeBlock)].filter(Boolean).join('\n');
}

/** The shared stylesheet as the page's first <style> block. */
export function sharedStyle(ui?: UiOptions): string {
  return `<style>\n${sharedCss(ui)}\n</style>`;
}

/** The orb as inline SVG. All glyphs are present; CSS shows the ones a state uses. */
export type OrbState = 'idle' | 'working' | 'needs-decision' | 'fault' | 'degraded' | 'stopped';
export const ORB_STATES: readonly OrbState[] = ['idle', 'working', 'needs-decision', 'fault', 'degraded', 'stopped'];

export function orbSvg(state: OrbState, label: string): string {
  return [
    `<svg class="orb" data-state="${state}" viewBox="0 0 100 100" role="img" aria-label="${label}">`,
    '<circle class="halo" cx="50" cy="50" r="46"/>',
    '<circle class="ring" cx="50" cy="50" r="40"/>',
    '<circle class="core" cx="50" cy="50" r="30"/>',
    '<circle class="eye" cx="50" cy="50" r="9"/>',
    '<rect class="glyph-stop" x="41" y="41" width="18" height="18" rx="3"/>',
    '<path class="glyph-bang" d="M47 36h6l-1.5 17h-3zM47.5 57h5v5h-5z"/>',
    '</svg>',
  ].join('');
}

export interface ShellParts {
  title: string;
  /** Extra <style> blocks after the shared one (view-specific rules). */
  extraStyles?: string[];
  bodyClass?: string;
  /** Body markup up to (not including) the script. */
  body: string[];
  /** Script source lines (no <script> tags). */
  script: string[];
  ui?: UiOptions;
}

/** A complete document: CSP, shared stylesheet, view styles, body, one nonce'd script. */
export function documentShell(parts: ShellParts): string {
  const ui = resolveUi(parts.ui);
  const cls = parts.bodyClass ? ` class="${parts.bodyClass}"` : '';
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<meta http-equiv="Content-Security-Policy" content="${cspContent(ui)}" />`,
    `<title>${parts.title}</title>`,
    sharedStyle(ui),
    ...(parts.extraStyles ?? []),
    `<style>${BUSY_CSS}\n${PRESS_CSS}</style>`,
    '</head>',
    `<body${cls}>`,
    ...parts.body,
    `  <script nonce="${ui.nonce}">`,
    ...PRESS_SCRIPT,
    ...parts.script,
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n');
}

export function styleBlock(rules: string[]): string {
  return ['<style>', ...rules.map((r) => `  ${r}`), '</style>'].join('\n');
}
