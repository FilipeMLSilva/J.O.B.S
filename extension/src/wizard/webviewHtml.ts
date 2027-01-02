// The wizard webview's HTML shell. Visual language is the lab's shared
// stylesheet (ui/theme.ts): separation by fill/elevation/space, never a border;
// colour reserved for state; Manrope Light for large text, IBM Plex Mono for
// numbers and file text; both themes designed, not inverted.
//
// `vscode`-free. The page is rendered on the host (wizardRender.ts) and swapped
// in as markup; the script below only forwards clicks and field edits and puts
// markup back. It holds no state of its own and never sees a secret: the access
// token goes through VS Code's password box on the extension side.

import { documentShell, styleBlock, type UiOptions } from '../ui/theme.js';
import { PAGE_CSS, PAGE_SCRIPT } from '../ui/chrome.js';
import { STEP_TITLES, buildWizardView, DEFAULT_DRAFTS, type WizardSnapshot, type WizardView } from './wizardModel.js';
import { renderWizardBody } from './wizardRender.js';
import { NOTICE_CSS } from './noticeCards.js';
import type { StepId } from './types.js';

export function stepTitle(id: StepId): string {
  return STEP_TITLES[id];
}

// View-specific rules only; the page chrome (tokens, top bar, buttons, pills, rows) is ui/chrome.ts, the fonts and base type ui/theme.ts.
const WIZARD_STYLE = styleBlock([
  '.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }',
  '.wz-page { max-width: 900px; margin: 0 auto; padding: 12px; display: flex; flex-direction: column; gap: 12px; }',
  '.wz-head { padding: 16px 20px; display: flex; flex-direction: column; gap: 12px; }',
  '.wz-head-top { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 10px; align-items: flex-start; }',
  '.wz-title1 { margin: 2px 0 0; }',
  '.wz-segs { list-style: none; margin: 0; padding: 0; display: flex; gap: 4px; flex-wrap: wrap; }',
  '.wz-segs.many .wz-seg span { display: none; }',
  '.wz-seg { flex: 1 1 90px; display: flex; flex-direction: column; gap: 6px; min-width: 0; font-size: 11px; color: var(--lbl); }',
  '.wz-seg i { display: block; height: 4px; border-radius: 2px; background: var(--btn); }',
  '.wz-seg.done i { background: var(--green); } .wz-seg.done { color: var(--dim); }',
  '.wz-seg.cur i { background: var(--amber); } .wz-seg.cur { color: var(--amber); }',
  '.wz-seg.bad i { background: var(--red); } .wz-seg.bad { color: var(--red); }',
  '.wz-lead { padding: 14px 20px; display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; }',
  '.wz-lead h2, .wz-hd h2 { font-size: 20px; font-weight: 300; color: var(--head); margin: 0; outline: none; }',
  '.wz-row { display: flex; align-items: center; gap: 12px; padding: 10px 16px; }',
  '.wz-row .nm { color: var(--strong); font-weight: 400; }',
  '.wz-row .wz-sum { margin-left: auto; font-size: 12px; color: var(--lbl); min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
  '.wz-row .pg-pill { flex: none; }',
  '.wz-row.is-open { display: none; }',
  '.wz-open[hidden] { display: none; }',
  '.wz-open { padding: 16px 20px; display: flex; flex-direction: column; gap: 12px; }',
  '.wz-open.need { background: var(--need); padding: 20px 22px; }',
  '.wz-hd { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }',
  '.wz-big { font-size: 22px; font-weight: 300; color: var(--head); margin: 0; outline: none; }',
  '.wz-rows, .wz-results { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }',
  '.wz-find, .wz-proof { background: var(--hov); }',
  '.wz-open.need .wz-find, .wz-open.need .pg-vrow { background: var(--need2); }',
  '.wz-open.need .wz-will, .wz-open.need .wz-note { color: var(--needt); }',
  '.wz-find .dt, .wz-proof .dt { text-align: right; }',
  '.wz-find.plain .nm { font-weight: 300; }',
  '.wz-subs { display: flex; flex-direction: column; gap: 6px; }',
  '.wz-sublist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }',
  '.wz-subrow { background: var(--hov); border-radius: 8px; padding: 8px 12px; }',
  '.wz-open.need .wz-subrow { background: var(--need2); }',
  '.wz-subrow h3 { font-size: 13px; font-weight: 400; margin: 0; outline: none; }',
  '.wz-subopen[hidden] { display: none; }',
  '.wz-subopen { padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 10px; }',
  '.wz-will p { margin: 0 0 6px; font-size: 13px; line-height: 1.45; color: var(--dim); }',
  '.wz-result { display: flex; gap: 10px; align-items: baseline; font-size: 13px; }',
  '.wz-result .pg-dot { align-self: flex-start; margin-top: 5px; }',
  '.wz-result-text { display: grid; gap: 2px; }',
  '.wz-advice { background: var(--need); border-radius: 8px; padding: 12px 14px; color: var(--needt); }',
  '.wz-next { color: var(--dim); font-size: 12px; }',
  '.wz-form { margin: 0; display: grid; gap: 12px; }',
  '.wz-field { display: grid; gap: 4px; margin: 0; padding: 0; border: 0; min-width: 0; }',
  '.wz-field label, .wz-field legend { font-size: 12px; color: var(--dim); padding: 0; }',
  '.wz-field textarea { resize: vertical; }',
  '.wz-hint { font-size: 12px; color: var(--muted); }',
  '.wz-error { font-size: 12px; }',
  '.wz-field label.wz-choice { display: flex; gap: 10px; align-items: center; background: var(--chip); border-radius: 8px; padding: 8px 12px; margin: 0 0 4px; font-size: 13px; color: var(--fg); cursor: pointer; }',
  '.wz-choice input { margin: 0; }',
  '.wz-choice:focus-within { background: var(--s2); }',
  '.wz-actions { display: flex; flex-wrap: wrap; gap: 8px; }',
  '.wz-working { display: flex; gap: 8px; align-items: center; color: var(--dim); font-size: 13px; margin: 0; }',
  '.wz-foot { display: flex; flex-wrap: wrap; gap: 8px; justify-content: flex-end; }',
  '.wz-preview { background: var(--need); border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 8px; }',
  '.wz-preview p { margin: 0; font-size: 13px; line-height: 1.45; }',
  '.wz-preview h4 { font-weight: 400; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--needt); margin: 8px 0 2px; }',
  '.wz-title { font-size: 15px; }',
  '.wz-where { font-size: 12px; overflow-wrap: anywhere; }',
  '.wz-kv { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 4px 0; font-size: 13px; }',
  '.wz-kv dt { color: var(--needt); }',
  '.wz-kv dd { margin: 0; font-family: \'IBM Plex Mono\', var(--vscode-editor-font-family, ui-monospace), monospace; overflow-wrap: anywhere; }',
  '.wz-diff { list-style: none; margin: 0; padding: 0; font-size: 12px; display: grid; gap: 2px; }',
  '.wz-diff li { padding: 2px 8px; border-radius: 6px; white-space: pre-wrap; overflow-wrap: anywhere; }',
  '.wz-diff li.add { background: var(--need2); }',
  '.wz-diff li.del { color: var(--dim); text-decoration: line-through; }',
  '.wz-file { background: var(--need2); border-radius: 8px; padding: 10px 12px; margin: 0; overflow: auto; max-height: 280px; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; outline: none; }',
  '.wz-note { margin: 0; font-size: 12px; color: var(--dim); }',
  ...NOTICE_CSS,
  '.wz-expose { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; padding: 4px 4px 12px; }',
  '@media (max-width: 760px) { .wz-row { flex-wrap: wrap; } .wz-row .nm { flex: 1 1 40%; } .wz-row .wz-sum { flex: 1 1 100%; order: 5; margin-left: 0; white-space: normal; } .wz-find .dt, .wz-proof .dt { text-align: left; flex-basis: 100%; } .pg-top .pg-search-gap { display: none; } }',
]);

/** A fresh machine before anything has run, so a page built without a host still reads. */
function blankSnapshot(): WizardSnapshot {
  return {
    currentIndex: 0,
    scan: [],
    proofs: [],
    skipped: [],
    finished: [],
    results: {},
    drafts: DEFAULT_DRAFTS,
    errors: {},
    tokenSaved: false,
    confluenceTokenSaved: false,
    setupComplete: false,
    paths: { mcpConfig: '', modeSettings: '', memorySettings: '' },
  };
}

export function buildWizardHtml(ui?: UiOptions, view?: WizardView): string {
  const initial = view ?? buildWizardView(blankSnapshot());
  return documentShell({
    title: 'J.O.B.S Setup',
    ui,
    bodyClass: 'pg',
    extraStyles: [`<style>${PAGE_CSS}</style>`, WIZARD_STYLE],
    body: [
      '  <div id="wz-live" class="sr-only" role="status" aria-live="polite"></div>',
      `  <div id="app">${renderWizardBody(initial)}</div>`,
    ],
    script: [
      '    const vscode = acquireVsCodeApi();',
      "    const app = document.getElementById('app');",
      "    const live = document.getElementById('wz-live');",
      '    function values() {',
      '      const out = {};',
      "      app.querySelectorAll('[data-field]').forEach((el) => {",
      '        const name = el.dataset.field;',
      "        if (el.type === 'checkbox') out[name] = el.checked;",
      "        else if (el.type === 'radio') { if (el.checked) out[name] = el.value; }",
      '        else out[name] = el.value;',
      '      });',
      '      return out;',
      '    }',
      '    function announce() {',
      "      const root = app.querySelector('.wz');",
      "      live.textContent = root ? root.dataset.announce || '' : '';",
      '    }',
      // The control the person was on when the page switched it off (a check runs): it gets the focus back when it can be used again, unless they moved on.
      "    let left = '';",
      '    function render(html) {',
      '      const active = document.activeElement;',
      "      const on = active && active.dataset ? active.dataset.key || '' : '';",
      "      const key = on || (!active || active === document.body ? left : '');",
      "      const caret = active && typeof active.selectionStart === 'number' ? [active.selectionStart, active.selectionEnd] : null;",
      "      const before = app.querySelector('.wz') ? app.querySelector('.wz').dataset.now : '';",
      '      app.innerHTML = html;',
      "      const now = app.querySelector('.wz') ? app.querySelector('.wz').dataset.now : '';",
      '      let target = null;',
      "      if (now !== before) target = app.querySelector('[id=\"h-' + now + '\"]') || app.querySelector('.wz-step .wz-open:not([hidden]) h2');",
      "      else if (key) target = app.querySelector('[data-key=\"' + key + '\"]');",
      "      left = key && now === before && (!target || target.disabled) ? key : '';",
      '      if (target) {',
      '        target.focus();',
      "        if (caret && typeof target.setSelectionRange === 'function') { try { target.setSelectionRange(caret[0], caret[1]); } catch (e) {} }",
      '      }',
      '      announce();',
      '    }',
      "    app.addEventListener('click', (event) => {",
      "      const btn = event.target.closest('button');",
      '      if (!btn || btn.disabled) return;',
      "      if (btn.dataset.confirm) { vscode.postMessage({ type: 'confirm', previewId: btn.dataset.confirm }); return; }",
      "      if (btn.dataset.cancel) { vscode.postMessage({ type: 'cancel', previewId: btn.dataset.cancel }); return; }",
      "      if (btn.dataset.control) vscode.postMessage({ type: 'control', control: btn.dataset.control, arg: btn.dataset.arg === undefined ? null : btn.dataset.arg, values: values() });",
      '    });',
      "    app.addEventListener('input', (event) => {",
      "      if (event.target.dataset && event.target.dataset.field) vscode.postMessage({ type: 'draft', values: values(), validate: false });",
      '    });',
      "    app.addEventListener('change', (event) => {",
      '      const el = event.target;',
      '      if (!el.dataset || !el.dataset.field) return;',
      "      if (el.dataset.control) vscode.postMessage({ type: 'control', control: el.dataset.control, arg: null, values: values() });",
      "      else vscode.postMessage({ type: 'draft', values: values(), validate: true });",
      '    });',
      "    app.addEventListener('keydown', (event) => {",
      "      if (event.key !== 'Enter' || event.isComposing) return;",
      '      const el = event.target;',
      "      if (!el || el.tagName !== 'INPUT' || el.type !== 'text') return;",
      "      const form = el.closest('form');",
      "      const primary = form ? form.querySelector('[data-primary]') : null;",
      '      if (primary && !primary.disabled) { event.preventDefault(); primary.click(); }',
      '    });',
      "    app.addEventListener('submit', (event) => event.preventDefault());",
      "    window.addEventListener('message', (event) => {",
      '      const msg = event.data;',
      "      if (msg && msg.type === 'view' && typeof msg.html === 'string') render(msg.html);",
      '    });',
      ...PAGE_SCRIPT,
      '    announce();',
      "    vscode.postMessage({ type: 'ready' });",
    ],
  });
}
