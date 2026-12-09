// Renders a `WizardView` as HTML. Pure string building, `vscode`-free, so the tests
// and the UI harness render the very markup the extension serves. Every dynamic
// string is escaped here; the page itself only ever swaps this markup in.
// No inline handlers: controls carry data-* attributes and one delegated listener
// in webviewHtml.ts reads them (the CSP blocks inline `onclick`).
//
// Redrawn from the Setup Wizard design (design/2.1/SetupWizard.dc.html) in the cockpit's tokens (ui/chrome.ts): a header panel with the four-segment
// progress, one row per step (the step you are on opens into a card, the others stay a row with "Details"), warm cards where the person is asked, and
// rows with a state pill for what was found and checked. The model (wizardModel.ts) is unchanged: every control, field and preview is still here.

import { pageTopBar } from '../ui/chrome.js';
import { renderNoticeSection } from './noticeCards.js';
import { STATUS_LABEL, type ActionView, type FieldView, type ResultLine, type StepStatus, type StepView, type Tone, type VerifyRow, type WizardView } from './wizardModel.js';

export function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** The page's own tone classes (ui/chrome.ts): green done, amber needs you or now, blue a note, red failed, grey not yet. */
const TONE_CLASS: Record<Tone, string> = { ok: 'pg-tg', warn: 'pg-ty', fail: 'pg-tr', info: 'pg-tn' };
const TONE_WORD: Record<Tone, string> = { ok: 'Done', warn: 'Warning', fail: 'Failed', info: 'Note' };
const FOUND_WORD: Record<Tone, string> = { ok: 'Found', warn: 'Missing', fail: 'Failed', info: 'Note' };
const PROOF_CLASS: Record<VerifyRow['tone'], string> = { pass: 'pg-tg', warn: 'pg-ty', fail: 'pg-tr' };
const PROOF_WORD: Record<VerifyRow['tone'], string> = { pass: 'Passed', warn: 'Skipped', fail: 'Failed' };
const STATUS_CLASS: Record<StepStatus, string> = { done: 'pg-tg', current: 'pg-ty', needs: 'pg-ty', skipped: 'pg-tn', todo: 'pg-tn' };

function button(a: ActionView): string {
  const cls = a.kind === 'primary' ? 'pg-btn pg-btnp' : a.kind === 'quiet' ? 'pg-btn pg-ghost' : 'pg-btn';
  const arg = a.arg !== undefined ? ` data-arg="${esc(a.arg)}"` : '';
  return `<button type="button" class="${cls}" data-control="${a.control}"${arg} data-key="c:${a.control}${a.arg !== undefined ? `:${esc(a.arg)}` : ''}"${a.primary ? ' data-primary="1"' : ''}${a.disabled ? ' disabled' : ''}>${esc(a.label)}</button>`;
}

function field(stepId: string, f: FieldView): string {
  const id = `f-${stepId}-${f.name}`;
  const hint = f.hint ? `<span class="wz-hint" id="${id}-hint">${esc(f.hint)}</span>` : '';
  const error = f.error ? `<span class="wz-error fail" id="${id}-error" role="alert">${esc(f.error)}</span>` : '';
  const describedBy = [f.hint ? `${id}-hint` : '', f.error ? `${id}-error` : ''].filter(Boolean).join(' ');
  const aria = `${describedBy ? ` aria-describedby="${describedBy}"` : ''}${f.error ? ' aria-invalid="true"' : ''}`;
  const common = `data-field="${f.name}" data-key="f:${f.name}"${f.disabled ? ' disabled' : ''}`;
  switch (f.kind) {
    case 'text':
      return `<div class="wz-field"><label for="${id}">${esc(f.label)}</label><input type="text" class="pg-inp" id="${id}" ${common} value="${esc(String(f.value))}" autocomplete="off" spellcheck="false"${aria} />${hint}${error}</div>`;
    case 'textarea':
      return `<div class="wz-field"><label for="${id}">${esc(f.label)}</label><textarea class="pg-inp mono" id="${id}" ${common} rows="4" spellcheck="false"${aria}>${esc(String(f.value))}</textarea>${hint}${error}</div>`;
    case 'checkbox':
      return `<div class="wz-field"><label class="wz-choice"><input type="checkbox" ${common}${f.value ? ' checked' : ''} /><span>${esc(f.label)}</span></label></div>`;
    case 'radio': {
      const opts = (f.options ?? [])
        .map(
          (o) =>
            `<label class="wz-choice"><input type="radio" name="${id}" ${common} data-control="modeSet" value="${esc(o.value)}"${o.checked ? ' checked' : ''} /><span>${esc(o.label)}</span></label>`,
        )
        .join('');
      return `<fieldset class="wz-field"><legend>${esc(f.label)}</legend>${opts}</fieldset>`;
    }
  }
}

/** "Label: detail" becomes a name and its detail; a line with no short label stays whole. */
function splitFound(text: string): { label?: string; detail: string } {
  const i = text.indexOf(': ');
  return i > 0 && i <= 40 ? { label: text.slice(0, i), detail: text.slice(i + 2) } : { detail: text };
}

function foundRows(step: StepView): string {
  if (step.found.length === 0) return '';
  const plain = step.found.every((f) => f.tone === 'info');
  const rows = step.found
    .map((f) => {
      if (plain) return `<li class="pg-vrow wz-find plain"><span class="pg-dot pg-tn"></span><span class="nm">${esc(f.text)}</span></li>`;
      const { label, detail } = splitFound(f.text);
      return `<li class="pg-vrow wz-find" title="${esc(f.text)}"><span class="pg-dot ${TONE_CLASS[f.tone]}"></span>${label ? `<span class="nm">${esc(label)}</span><span class="dt">${esc(detail)}</span>` : `<span class="nm">${esc(detail)}</span>`}<span class="pg-pill ${TONE_CLASS[f.tone]}">${FOUND_WORD[f.tone]}</span></li>`;
    })
    .join('');
  return `<ul class="wz-rows" aria-label="${plain ? 'What the agent will configure' : 'What I found'}">${rows}</ul>`;
}

function results(list: ResultLine[]): string {
  if (list.length === 0) return '';
  const hot = list.some((r) => r.tone === 'fail' || r.tone === 'warn');
  const items = list
    .map((r) => {
      const next = r.next ? `<span class="wz-next">Next: ${esc(r.next)}</span>` : '';
      return `<li class="wz-result"><span class="pg-dot ${TONE_CLASS[r.tone]}" aria-hidden="true"></span><span class="sr-only">${TONE_WORD[r.tone]}: </span><span class="wz-result-text">${esc(r.text)}${next}</span></li>`;
    })
    .join('');
  return `<ul class="wz-results${hot ? ' wz-advice' : ''}" aria-label="Results">${items}</ul>`;
}

function proofs(rows: VerifyRow[], steps: readonly StepView[], guided = false): string {
  if (rows.length === 0) return '';
  const items = rows
    .map((r, i) => {
      const fix = r.fixStep ? steps.find((s) => s.id === r.fixStep) : undefined;
      const chatFix = guided && r.tone === 'fail' ? `<button type="button" class="pg-btn pg-btnp" data-control="fixInChat" data-arg="${i}" data-key="c:fixInChat:${i}">Fix in chat</button>` : '';
      const own = r.fixControl && r.tone === 'fail' ? `<button type="button" class="pg-btn pg-btnp" data-control="${esc(r.fixControl.control)}" data-key="c:${esc(r.fixControl.control)}:${i}">${esc(r.fixControl.label)}</button>` : '';
      const fixBtn = own || chatFix || (fix && !guided ? `<button type="button" class="pg-btn" data-control="goTo" data-arg="${fix.stepIndex}" data-key="c:goTo:${fix.stepIndex}">Go to ${esc(fix.title)}</button>` : '');
      return `<li class="pg-vrow wz-proof ${r.tone}"><span class="pg-dot ${PROOF_CLASS[r.tone]}" aria-hidden="true"></span><span class="nm wz-proof-label">${esc(r.label)}</span><span class="dt wz-proof-detail">${esc(r.detail)}</span><span class="pg-pill ${PROOF_CLASS[r.tone]}"><span class="sr-only">${PROOF_WORD[r.tone]}: </span>${PROOF_WORD[r.tone]}</span>${fixBtn}</li>`;
    })
    .join('');
  return `<ul class="wz-rows wz-proofs" aria-label="Checks">${items}</ul>`;
}

const WRITE_CONTROL: Partial<Record<string, string>> = { setup: 'setupWrite', globalInstructions: 'instructionsWrite', jira: 'jiraWrite', confluence: 'confluenceWrite', itsm: 'itsmWrite', budget: 'budgetWrite', aws: 'awsWrite', mode: 'modeWrite', memory: 'memoryWrite' };

function preview(step: StepView): string {
  const p = step.preview;
  if (!p) return '';
  const rows = p.rows ? `<dl class="wz-kv">${p.rows.map((r) => `<dt>${esc(r.label)}</dt><dd>${esc(r.value)}</dd>`).join('')}</dl>` : '';
  const changes =
    p.changes && p.changes.length > 0
      ? `<h4>What changes</h4><ul class="wz-diff mono">${p.changes.map((l) => `<li class="${l.startsWith('+') ? 'add' : 'del'}">${esc(l)}</li>`).join('')}</ul>`
      : '';
  const text = p.text !== undefined ? `<h4>The whole file after writing</h4><pre class="wz-file mono" tabindex="0" aria-label="File contents">${esc(p.text)}</pre>` : '';
  const note = p.note ? `<p class="wz-note">${esc(p.note)}</p>` : '';
  return [
    `<div class="wz-preview" role="group" aria-label="Review before writing">`,
    `<div class="pg-lbl" style="color: var(--amber)">Review before writing</div>`,
    `<p class="wz-title">${esc(p.title)}</p>`,
    `<p class="wz-where"><span class="muted">Where:</span> <span class="mono">${esc(p.where)}</span></p>`,
    rows,
    changes,
    text,
    note,
    `<div class="wz-actions"><button type="button" class="pg-btn pg-btnp" data-confirm="${esc(p.id)}" data-writes="${WRITE_CONTROL[step.id] ?? ''}" data-key="confirm">${esc(p.confirmLabel)}</button><button type="button" class="pg-btn pg-ghost" data-cancel="${esc(p.id)}" data-key="cancel">Cancel, write nothing</button></div>`,
    `</div>`,
  ].join('');
}

const clip = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);

/** The one short line a collapsed step shows (the last thing it said, or how much it found); counts are drawn in mono, sentences are not. */
function summaryOf(step: StepView, guided: boolean): { text: string; mono: boolean } {
  if (step.summary) return { text: clip(step.summary, 70), mono: false };
  const last = [...step.results].reverse().find((r) => r.text);
  if (last) return { text: clip(last.text, 70), mono: false };
  if (step.found.length > 0 && step.found.some((f) => f.tone !== 'info')) return { text: `${step.found.filter((f) => f.tone === 'ok').length} of ${step.found.length} found`, mono: true };
  if (step.status === 'todo' && guided && step.id === 'verify') return { text: 'runs when the agent finishes', mono: true };
  return { text: '', mono: false };
}

/** The sentence under a step's name when it is open. */
function leadOf(step: StepView, guided: boolean): string {
  if (step.id === 'verify' && step.proofs && step.proofs.length > 0) {
    const pass = step.proofs.filter((p) => p.tone === 'pass').length;
    const fail = step.proofs.filter((p) => p.tone === 'fail').length;
    const warn = step.proofs.filter((p) => p.tone === 'warn').length;
    return `${pass} of ${step.proofs.length} passed${fail ? ` · ${fail} failed` : ''}${warn ? ` · ${warn} skipped` : ''}`;
  }
  void guided;
  return clip(step.willDo[0] ?? '', 90);
}

function section(step: StepView, all: readonly StepView[], view: WizardView, busyAll: boolean): string {
  const open = step.active;
  const guided = view.guided;
  const word = step.pill ?? STATUS_LABEL[step.status];
  const target = step.stepIndex >= 0 ? String(step.stepIndex) : step.id;
  const sum = summaryOf(step, guided);
  const head = `<div class="pg-panel wz-row${open ? ' is-open' : ''}"><span class="pg-dot ${STATUS_CLASS[step.status]}"></span><span class="nm">${esc(step.title)}</span>${step.optional ? '<span class="pg-hint">Optional</span>' : ''}<span class="wz-sum${sum.mono ? ' mono' : ''}">${esc(open ? '' : sum.text)}</span><span class="pg-pill ${STATUS_CLASS[step.status]}">${word}</span>${
    open ? '' : `<button type="button" class="pg-btn pg-ghost" data-control="goTo" data-arg="${esc(target)}" data-key="c:goTo:${esc(target)}"${busyAll ? ' disabled' : ''}>${guided ? 'Details' : 'Open'}</button>`
  }</div>`;
  const hand = guided && step.id === 'setup' && step.ask === true;
  const hasFields = step.fields.length > 0;
  const actions = step.actions.length ? `<div class="wz-actions">${step.actions.map(button).join('')}</div>` : '';
  const form = `<form class="wz-form" novalidate data-step="${step.id}">${step.fields.map((f) => field(step.id, f)).join('')}${actions}</form>`;
  const working = step.busy ? `<p class="wz-working" role="status"><span class="pg-dot pg-ty" aria-hidden="true"></span> ${esc(view.busyText ?? 'Working')} <button type="button" class="pg-btn pg-ghost" data-control="cancelBusy" data-key="c:cancelBusy">Cancel</button></p>` : '';
  const willDo = step.willDo.map((t) => `<p>${esc(t)}</p>`).join('');
  const foot = [
    step.canBack ? `<button type="button" class="pg-btn pg-ghost" data-control="back" data-key="c:back"${busyAll ? ' disabled' : ''}>Back</button>` : '',
    step.canSkip ? `<button type="button" class="pg-btn pg-ghost" data-control="skip" data-key="c:skip"${busyAll ? ' disabled' : ''}>Skip this step</button>` : '',
    step.canContinue ? `<button type="button" class="pg-btn pg-btnp" data-control="next" data-key="c:next"${busyAll ? ' disabled' : ''}>Continue</button>` : '',
  ].join('');
  void hasFields;
  const title = hand
    ? `<div class="pg-lbl" style="color: var(--amber)"><span class="pg-dot pg-ty"></span> Needs you · one click</div><h2 id="h-${step.id}" tabindex="-1" class="wz-big">Let the agent set J.O.B.S up for you?</h2>`
    : `<div class="wz-hd"><h2 id="h-${step.id}" tabindex="-1">${esc(step.title)}</h2>${step.optional ? '<span class="pg-hint">Optional</span>' : ''}<span class="pg-hint">${esc(leadOf(step, guided))}</span></div>`;
  const subs = step.subSteps ? subSteps(step, busyAll) : '';
  // Every step's body is in the page; only the one you are on is shown (the others are a row with Details/Open, which makes that step the current one).
  return [
    `<section class="wz-step" id="step-${step.id}" data-step="${step.id}" data-status="${step.status}" aria-labelledby="h-${step.id}">`,
    head,
    `<div class="pg-panel wz-open${hand ? ' need' : ''}"${open ? '' : ' hidden'}>`,
    title,
    hand ? '<div class="pg-lbl">What the agent will configure</div>' : '',
    foundRows(step),
    hand ? '' : `<div class="wz-will">${willDo}</div>`,
    hand ? `<div class="wz-will">${willDo}</div>` : '',
    form,
    working,
    preview(step),
    results(step.results),
    step.proofs ? proofs(step.proofs, all, guided) : '',
    hand ? `<p class="wz-note">Opens the Agentic Setup Wizard chat and sends the setup request for you.</p>` : '',
    subs,
    hand ? '' : `<div class="wz-foot">${foot}</div>`,
    '</div>',
    '</section>',
  ].join('');
}

const tag = (step: StepView): string => (step.optional ? '<span class="pg-hint">Optional</span>' : step.required ? '<span class="pg-hint">Required</span>' : '');

/** Hand over's sub-steps, the steps the agent runs through: a row each (state, reason, Details), the open one with its actions
 * ("Do it in chat" / "Fix in chat", "Check this step", and the step's own buttons and fields). */
function subSteps(parent: StepView, busyAll: boolean): string {
  const subs = parent.subSteps ?? [];
  const items = subs
    .map((sub) => {
      const target = sub.stepIndex >= 0 ? String(sub.stepIndex) : sub.id;
      const toggle = sub.active
        ? `<button type="button" class="pg-btn pg-ghost" data-control="goTo" data-arg="setup" data-key="c:goTo:setup"${busyAll ? ' disabled' : ''}>Hide</button>`
        : `<button type="button" class="pg-btn pg-ghost" data-control="goTo" data-arg="${esc(target)}" data-key="c:goTo:${esc(target)}"${busyAll ? ' disabled' : ''}>Details</button>`;
      const row = `<div class="wz-row wz-subrow"><span class="pg-dot ${STATUS_CLASS[sub.status]}"></span><h3 class="nm" id="h-${sub.id}" tabindex="-1">${esc(sub.title)}</h3>${tag(sub)}<span class="wz-sum">${esc(clip(sub.summary ?? '', 90))}</span><span class="pg-pill ${STATUS_CLASS[sub.status]}">${sub.pill ?? STATUS_LABEL[sub.status]}</span>${toggle}</div>`;
      const actions = sub.actions.length ? `<div class="wz-actions">${sub.actions.map(button).join('')}</div>` : '';
      const body = [
        `<div class="wz-subopen"${sub.active ? '' : ' hidden'}>`,
        `<div class="wz-will">${sub.willDo.map((t) => `<p>${esc(t)}</p>`).join('')}</div>`,
        `<form class="wz-form" novalidate data-step="${sub.id}">${sub.fields.map((f) => field(sub.id, f)).join('')}${actions}</form>`,
        preview(sub),
        results(sub.results),
        '</div>',
      ].join('');
      return `<li class="wz-sub" id="step-${sub.id}" data-step="${sub.id}" data-status="${sub.status}" aria-labelledby="h-${sub.id}">${row}${body}</li>`;
    })
    .join('');
  return `<div class="wz-subs" role="group" aria-label="Setup steps"><div class="pg-lbl">Setup steps · ${esc(parent.summary ?? '')}</div><ol class="wz-sublist">${items}</ol></div>`;
}

/** One segment per step under the header: green done, amber where you are, red where something failed, grey to come. */
function segments(view: WizardView): string {
  const items = view.steps
    .map((s) => {
      const failed = s.status === 'needs' && (s.results.some((r) => r.tone === 'fail') || (s.proofs ?? []).some((p) => p.tone === 'fail'));
      const cls = failed ? 'bad' : s.status === 'done' ? 'done' : s.active ? 'cur' : s.status === 'needs' ? 'cur' : '';
      return `<li class="wz-seg st-${s.status}${cls ? ` ${cls}` : ''}"${s.active ? ' aria-current="step"' : ''}><i></i><span>${s.number} · ${esc(s.title)}</span></li>`;
    })
    .join('');
  return `<ol class="wz-segs${view.steps.length > 5 ? ' many' : ''}" aria-label="Setup progress">${items}</ol>`;
}

/** The markup that goes inside `#app`. */
export function renderWizardBody(view: WizardView): string {
  const busyAll = view.busyText !== undefined;
  const now = view.steps.find((s) => s.active);
  const nowId = now?.subSteps?.find((s) => s.active)?.id ?? now?.id ?? '';
  const manual = !view.guided;
  const n = view.steps.length;
  const sub = manual ? (view.canGoGuided ? 'The manual path. Switch back any time.' : view.headline) : `Step ${now?.number ?? 1} of ${n}. ${view.headline}`;
  const side = view.canGoGuided
    ? '<button type="button" class="pg-btn" data-control="guidedMode" data-key="c:guidedMode">Back to guided setup</button>'
    : view.guided
      ? `<button type="button" class="pg-btn pg-ghost" data-control="manualMode" data-key="c:manualMode"${busyAll ? ' disabled' : ''}>Do it by hand</button>`
      : '';
  return [
    `<div class="wz" data-now="${nowId}" data-announce="${esc(view.headline)}">`,
    pageTopBar({ crumb: 'Setup' }),
    '<div class="wz-page">',
    `<header class="pg-panel wz-head"><div class="wz-head-top"><div><div class="pg-lbl">${manual ? 'Setup · by hand' : 'Setup · guided by the agent'}</div><h1 class="pg-h1 wz-title1">${manual ? 'Set up by hand' : 'Set up J.O.B.S'}</h1><div class="pg-hint">${esc(sub)}</div></div>${side}</div>${segments(view)}</header>`,
    manual && view.canGoGuided ? '<div class="pg-panel wz-lead"><h2>Do it by hand</h2><span class="pg-hint">The old step by step path, for a machine without Copilot.</span></div>' : '',
    view.steps.map((s) => section(s, view.steps, view, busyAll)).join(''),
    // What Setup noticed in the repositories (below the steps; nothing when there is nothing to say).
    renderNoticeSection(view.notices),
    // Expose Mechanism: the last button in the wizard (optional; backed up first, asks before writing).
    `<div class="wz-expose"><button type="button" class="pg-btn" data-control="exposeMechanism" data-key="c:exposeMechanism"${busyAll ? ' disabled' : ''}>Expose Mechanism</button> <span class="pg-hint">Optional, for people who want to experiment: make the agents, prompts, repo mapping and models editable in ~/.copilot/jobs. It cannot be undone from inside J.O.B.S (the way back is a reinstall); a warning asks you first and nothing is written until you confirm it.</span></div>`,
    '</div>',
    '</div>',
  ].join('');
}
