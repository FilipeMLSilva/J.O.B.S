// Finish (B3): the PO autonomy page, drawn as the frame `v23-po-autonomy` (design/2.3): the crumb back, the title and its line, the amber "Stop all autonomous work" card (one switch for Dev and
// PO), the Switches card ("n of 6 on", each with its plain line and a `.pg-tgl` toggle; "Create when confirmed" is amber with "Off by default"), the "Never automated" card (a lock and a line per item,
// whatever the switches say) and, under it, what the switches did lately (the persisted log, each undoable act with its Undo). KIT classes only. Pure strings.

import { esc } from '../../cockpit/focus.js';
import { NEVER_AUTOMATED, NEVER_AUTOMATED_TEXT, PO_SWITCH_INFO, PO_SWITCHES, type PoSwitchId } from '../../research/po/poAutonomy.js';
import { poCrumb } from './crumb.js';

export interface AutonomyLogRow {
  id: string;
  /** "9 m ago". */
  when: string;
  switchLabel: string;
  key: string;
  what: string;
  undoable: boolean;
  undone: boolean;
}

export interface AutonomyPageState {
  on: Readonly<Record<PoSwitchId, boolean>>;
  /** Stop all (the kill switch) is engaged: every switch reads off. */
  stopped: boolean;
  log: readonly AutonomyLogRow[];
  message?: string;
}

const ICON_LOCK = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.2"></rect><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"></path></svg>';
const ICON_BACK = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8H3M7 4L3 8l4 4"></path></svg>';

const act = (what: string, o: { id?: string } = {}): string => `data-act="po-autonomy" data-data="${esc(what)}"${o.id ? ` data-id="${esc(o.id)}"` : ''}`;

/** "2 of 6 on": the switches that act now (all zero while Stop all is engaged). */
export const onCount = (s: Pick<AutonomyPageState, 'on' | 'stopped'>): number => (s.stopped ? 0 : PO_SWITCHES.filter((id) => s.on[id]).length);

const NEVER_LINE: Readonly<Record<(typeof NEVER_AUTOMATED)[number], string>> = {
  'write-intent': '<b>The intent.</b> Only you write it.',
  'answer-question': '<b>Your answer</b> to any question.',
  'create-epic': '<b>Creating</b> an epic, a label or a saga.',
  'create-saga': '',
  'create-label': '',
  'close-ticket': '<b>Closing</b> a ticket.',
  'edit-others-text': '<b>Editing text</b> on a ticket someone else wrote.',
};

export function renderPoAutonomy(s: AutonomyPageState): string {
  const n = onCount(s);
  const rows = PO_SWITCHES.map((id) => {
    const info = PO_SWITCH_INFO[id];
    const on = s.on[id] && !s.stopped;
    return `<div class="kset setting" data-switch="${id}"><div class="u-row"><span class="nm"><b>${esc(info.label)}</b>${info.amber ? ' <span class="pill tone-yellow">Off by default</span>' : ''}</span></div><p class="note2">${esc(info.text)}</p><button type="button" class="pg-tgl${on ? ' on' : ''}" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${esc(info.label)}" ${act('toggle', { id })}${s.stopped ? ' disabled aria-disabled="true" title="Stop all is on: resume first."' : ''}></button></div>`;
  }).join('');
  const never = NEVER_AUTOMATED.filter((k) => NEVER_LINE[k]).map((k) => `<li class="mi-never" title="${esc(NEVER_AUTOMATED_TEXT[k])}"><span class="ic">${ICON_LOCK}</span><span class="rt">${NEVER_LINE[k]}</span></li>`).join('');
  const log = s.log.length
    ? `<ul class="rows feed">${s.log.map((r) => `<li><span class="tm mono">${esc(r.when)}</span><span class="rt"><b>${esc(r.switchLabel)}</b> · <span class="mono">${esc(r.key)}</span> · ${esc(r.what)}${r.undone ? ' <span class="chip">Undone</span>' : ''}</span>${r.undoable && !r.undone ? `<button type="button" class="act ghost" ${act('undo', { id: r.id })}>Undo</button>` : ''}</li>`).join('')}</ul>`
    : '<p class="muted">Nothing has been done on its own yet.</p>';
  return [
    '<div class="focus" data-view="po-autonomy">',
    poCrumb({ back: { label: 'Back', act: 'po-autonomy', data: 'back' }, here: 'PO autonomy' }),
    '<h2 class="ft">PO autonomy</h2>',
    '<p class="note">Separate from Dev\'s seven switches. A switch takes over a step that needs no judgement.</p>',
    s.message ? `<p class="msg" role="status">${esc(s.message)}</p>` : '',
    `<section class="decision tone-yellow"><div class="u-row"><span class="dq">Stop all autonomous work</span><span class="u-grow"></span><button type="button" class="chip-btn danger" ${act('stop-all')}>Stop all</button></div><p class="note2">One switch for Dev and PO. It turns every autonomous switch off and stops steps in flight. ${s.stopped ? 'Stop all is ON now.' : `Today ${n} of ${PO_SWITCHES.length} PO switches are on.`}</p></section>`,
    `<section class="card"><p class="dl"><span class="lbl tl">Switches</span> <span class="muted">${n} of ${PO_SWITCHES.length} on</span></p>${rows}</section>`,
    `<section class="card"><p class="dl"><span class="lbl tl">Never automated</span> <span class="muted">Whatever the switches say</span></p><ul class="rows">${never}</ul></section>`,
    `<section class="card"><p class="dl"><span class="lbl tl">What the switches did lately</span></p>${log}</section>`,
    '</div>',
  ].join('');
}
