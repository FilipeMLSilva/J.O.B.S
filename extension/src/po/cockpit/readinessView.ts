// S5 finish (B1): the Definition of Ready as the panel draws it, and the research buttons. Pure strings over KIT classes (the run rows' `phase` + dot, `pg-inp`, `act`). One list
// for the focus panel of a ticket AND the Create view of a draft: a line per condition with its state in words, and for each open line its one-click way to close it
// (Research / Run again, Skip research with a reason, Overrule with a reason). No number, no score.

import { esc } from '../../cockpit/focus.js';
import type { Readiness } from '../../research/po/readiness.js';
import type { FindingCard, ReadinessView } from './types.js';
import { SPIN } from './sidePanel.js';

export function readinessView(r: Readiness, o: { research: ReadinessView['research']; skipped?: string }): ReadinessView {
  return { ready: r.ready, lines: r.lines.map((l) => ({ id: l.id, label: l.label, state: l.state, detail: l.detail })), research: o.research, ...(o.skipped ? { skipped: o.skipped } : {}) };
}

const dot = (tone: string): string => `<i class="dot tone-${tone}" aria-hidden="true"></i>`;

/** A button that posts `po-research` (data = what, id = which finding, from = the reason box). */
export const researchBtn = (label: string, what: string, o: { id?: string; from?: string; cls?: string; off?: string; icon?: string; extra?: string } = {}): string =>
  `<button type="button" class="act${o.cls ? ` ${o.cls}` : ''}" data-act="po-research" data-data="${esc(what)}"${o.id ? ` data-id="${esc(o.id)}"` : ''}${o.from ? ` data-from="${esc(o.from)}"` : ''}${o.off ? ` disabled aria-disabled="true" title="${esc(o.off)}"` : ''}${o.extra ?? ''}>${o.icon ?? ''}${esc(label)}</button>`;

/** The search mark the decision card's Run research has (one look across the buttons). */
const ICON_RESEARCH = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><circle cx="7" cy="7" r="4"/><path d="M10 10l3.5 3.5"/></svg>';

/** The header's research button: Research / Run again, off while it runs. */
export function researchHeaderButton(mode: ReadinessView['research']): string {
  // Toned blue (tint and ring), not filled: on a readiness line it sits beside inputs and grey buttons
  // running, it spins and is off; a click turns it at once (`data-busy`, page script)
  if (mode === 'running') return researchBtn('Researching…', 'run', { cls: 'toned tone-blue oa', icon: SPIN, off: 'Research is running. You can leave: it keeps working.', extra: ' aria-busy="true"' });
  return researchBtn(mode === 'rerun' ? 'Run research again' : 'Run research', mode === 'rerun' ? 'rerun' : 'run', { cls: 'toned tone-blue oa', icon: ICON_RESEARCH, extra: ' data-busy="Researching…"' });
}

/** Skip research is one click, no reason asked. */
const skipBtn = researchBtn('Skip research', 'skip', { cls: 'toned tone-grey oa' });

const reasonBox = (field: string, label: string, placeholder: string): string => `<input class="pg-inp" data-po-field="${esc(field)}" aria-label="${esc(label)}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="true" style="flex: 1 1 140px; width: auto">`;

/** The way to close one open line, in one click (the Create view's checks line draws the research one too). */
export function closeWay(l: ReadinessView['lines'][number], v: ReadinessView): string {
  if (l.state === 'ok') return '';
  if (l.id === 'research') {
    return `<div class="u-row u-wrap">${researchHeaderButton(v.research)}${skipBtn}</div>`;
  }
  if (l.id === 'blockers' || l.id === 'duplicates' || l.id === 'testable') return `<div class="u-row u-wrap"><button type="button" class="act" data-act="po-tab" data-data="evidence">Open the findings</button><span class="muted small">Each finding has its own Overrule, with your reason.</span></div>`;
  if (l.id === 'intent') return '<p class="note2">Only you can confirm What and Why. Say it in the chat or edit it in Jira.</p>';
  if (l.id === 'edge-cases') return '<p class="note2">Settle each edge case, or tag Refine by Devs.</p>';
  return '';
}

const tabBtn = (label: string, tab: string, primary: boolean): string => `<button type="button" class="act${primary ? ' primary' : ''}" data-act="po-tab" data-data="${tab}">${esc(label)}</button>`;

/**
 * On a Jira ticket's page (its "Ready to develop?" focus panel), the ONE action that closes an open check: research, or the tab where it is closed
 * (the findings, the edge cases, the Classification, What and Why). `primary`: it is the panel's lead, the page's next step.
 */
export function checkAction(l: ReadinessView['lines'][number], v: ReadinessView, primary: boolean, editId?: string): string {
  if (l.id === 'research') {
    const b = researchHeaderButton(v.research);
    return primary ? b.replace('class="act toned tone-blue oa"', 'class="act toned tone-blue primary oa"') : b;
  }
  if (l.id === 'blockers' || l.id === 'duplicates' || l.id === 'testable') return tabBtn('Show the findings', 'evidence', primary);
  if (l.id === 'edge-cases') return tabBtn('Write edge cases', 'edge', primary);
  if (l.id === 'classification') return tabBtn('Set the classification', 'class', primary);
  // On a Jira ticket the intent is confirmed in its Edit draft (the Create page, Confirm what and why)
  if (l.id === 'intent') return editId ? `<button type="button" class="act${primary ? ' primary' : ''}" data-act="po-edit" data-id="${esc(editId)}">Edit What and Why</button>` : tabBtn('Read What and Why', 'what', primary);
  return '';
}

/** What goes with that action in the check's row: research's reason box and Skip, or a word on how the check closes. */
export function checkRest(l: ReadinessView['lines'][number], v?: ReadinessView, editable = false): string {
  // A research that ended without finishing (cancelled, refused, stopped, failed) says so here, where its button went back to idle
  if (l.id === 'research') return `${v?.researchNote && v.research !== 'running' ? `<p class="msg" role="status" data-research-note>${esc(v.researchNote)}</p>` : ''}<div class="u-row u-wrap">${skipBtn}</div>`;
  if (l.id === 'blockers' || l.id === 'duplicates' || l.id === 'testable') return '<p class="note2">Each finding has its own Overrule, with your reason.</p>';
  if (l.id === 'intent') return editable ? '<p class="note2">Only you can confirm What and Why: Edit opens the ticket in the Create page, filled with what it says now. Confirm them there, then Update.</p>' : '<p class="note2">Only you can confirm What and Why. Say it in the chat or edit it in Jira.</p>';
  if (l.id === 'edge-cases') return '<p class="note2">Settle each edge case, or tag Refine by Devs.</p>';
  return '';
}

/** "Ready to develop?": the list. Open lines first in the reader's eye (red dot), each with its way to close it. */
export function renderReadiness(v: ReadinessView): string {
  const open = v.lines.filter((l) => l.state === 'open').length;
  const head = v.ready ? 'Ready to develop: every line holds.' : `Not ready yet: ${open} line${open === 1 ? ' is' : 's are'} open.`;
  return [
    `<section class="card" data-dor><p class="dl">${dot(v.ready ? 'green' : 'yellow')}<span class="lbl tl">Ready to develop?</span></p>`,
    `<p class="note">${esc(head)}</p>`,
    '<div class="phases">',
    // A line is ONE row (its state in words under its label) with its way to close it indented under it, never a loose line between rows
    ...v.lines.map((l) => {
      const fix = closeWay(l, v);
      return `<div class="phase dor" data-dor-line="${esc(l.id)}" data-state="${l.state}">${dot(l.state === 'ok' ? 'green' : 'red')}<div class="dor-b"><span class="pl">${esc(l.label)}</span><span class="pd">${esc(l.detail)}</span>${fix ? `<div class="dor-fix">${fix}</div>` : ''}</div></div>`;
    }),
    '</div>',
    '</section>',
  ].join('');
}

/** What a finding offers: Overrule with a reason (a blocker says it adds Refine by Devs), Accept fix when the fix is an edit to a field that is not the intent. */
export function findingActions(f: FindingCard): string {
  if (f.overruled) return `<br><span class="chip tone-yellow">Overruled by ${esc(f.overruled.by)}</span> <span class="muted small">${esc(f.overruled.reason)}</span>`;
  const field = `ov-${f.id}`;
  return [
    '<br><span class="u-row u-wrap">',
    f.fixAcceptable ? researchBtn('Accept fix', 'accept-fix', { id: f.id }) : '',
    reasonBox(field, `Why "${f.title}" does not hold`, f.severity === 'blocker' ? 'Why this does not hold (the developers see it, and Refine by Devs is added)' : 'Why this does not hold (the developers see it)'),
    researchBtn('Overrule', 'overrule', { id: f.id, from: field, cls: 'ghost' }),
    '</span>',
  ].join('');
}
