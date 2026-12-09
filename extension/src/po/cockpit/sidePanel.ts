// The PO pages' focus panel, "What's left": the board's Needs-you sidecar (`.wb-side`, sticky beside the main column, above it below 900 px) with a title, one
// status line, the panel's own actions (Dev-size buttons, one width), then one row per thing left (Dev's progress `.phase` row: what it is, why it matters
// in a line, ONE action). It lists only what is left (the person: the "N done" fold "is unneeded"; done parts show in their sections). The ticket creation
// page and a Jira ticket's page draw the same panel. Pure strings, no `vscode`; every dynamic string goes through `esc`.

import { esc } from '../../cockpit/focus.js';
import type { ReadinessView } from './types.js';

type Line = ReadinessView['lines'][number];

/** The spinner a running button and a running line show (Dev's blue; still with reduced motion). */
import { busyLine, SPIN } from '../../ui/busy.js';
export { SPIN };

/** The panel. `status`: one line on top ("2 things left before you can create"); `ok`: nothing blocks. `next`: the page moves the cursor to this gap when it changes. */
/** `lead`: 2.5.5, the panel's own end (Create ticket, research beside it) on a row above the other acts. */
export function sidePanel(o: { status: string; ok: boolean; lead?: string; acts?: string; body: string; next?: string; busy?: string }): string {
  return [
    `<aside class="card wb-side cleft" aria-label="What's left"${o.next ? ` data-po-next="${esc(o.next)}"` : ''}>`,
    `<h2 class="ctitle">What's left</h2>`,
    `<p class="csum" role="status"><i class="dot tone-${o.ok ? 'green' : 'yellow'}" aria-hidden="true"></i><span>${esc(o.status)}</span></p>`,
    o.lead ? `<div class="u-row cleft-acts cleft-lead">${o.lead}</div>` : '',
    o.acts ? `<div class="u-row cleft-acts">${o.acts}</div>` : '',
    o.busy ? busyLine(o.busy) : '',
    `<div class="list">${o.body}</div>`,
    '</aside>',
  ].join('');
}

/**
 * One thing left: a dot in its state's tone, its name (plain text: the row's buttons are what acts; `tip` is its tooltip), its state pill, why it matters
 * in one line, then ONE action and what goes with it (research's reason box and Skip). `gap`: a jump target of its own; `attrs`: the row's own attributes.
 */
export function helpRow(o: { title: string; why: string; tone: string; pill?: { text: string; tone: string }; action?: string; rest?: string; gap?: string; tip?: string; attrs?: string }): string {
  const name = `<span class="pl"${o.tip ? ` title="${esc(o.tip)}"` : ''}>${esc(o.title)}</span>`;
  const pill = o.pill ? `<span class="pill tone-${o.pill.tone}">${esc(o.pill.text)}</span>` : '';
  const fix = o.action || o.rest ? `<div class="dor-fix">${o.action ?? ''}${o.rest ?? ''}</div>` : '';
  return `<div class="phase dor hrow"${o.attrs ?? ''}${o.gap ? ` data-po-gap="${esc(o.gap)}" tabindex="-1"` : ''}><i class="dot tone-${o.tone}" aria-hidden="true"></i><div class="dor-b"><div class="hhead">${name}${pill}</div><span class="pd">${esc(o.why)}</span>${fix}</div></div>`;
}

/** An open check of the Definition of Ready as a row: its label, its state in words, its one action and what goes with it. */
export const checkRow = (l: Line, action: string, rest = '', tone = 'red'): string =>
  helpRow({ title: l.label, why: l.detail, tone, action, rest, gap: `check-${l.id}`, attrs: ` data-dor-line="${esc(l.id)}"` });

/** The page body with the panel beside its main column (none: the main column alone). */
export const withPanel = (panel: string, main: string): string => (panel ? `<div class="wb-body cwrap">${panel}<div class="cmain">${main}</div></div>` : main);
