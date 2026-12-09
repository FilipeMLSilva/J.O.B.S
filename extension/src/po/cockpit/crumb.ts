// ONE breadcrumb for every PO page (a ticket, the creation page, a batch and
// its tickets, New ticket's source, a board, PO autonomy). Dev's crumb style (`.crumb`: muted text, the page's own name in the text colour, 8px apart, the
// "/" separator), Dev's quiet back button with the back icon at Dev's icon size, an optional status line in the same type ("Nothing needs you"), and an
// optional item at the right (a "Filled from chat" tag). Placed the same everywhere: on its own line ABOVE the page's header card, its left edge on the
// cards' content edge (`.pcrumb`, css.ts). Pure strings, no `vscode`; every dynamic string goes through `esc`.

import { esc } from '../../cockpit/focus.js';

/** Dev's back arrow at Dev's icon size. */
export const ICON_BACK_16 = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8H3M7 4L3 8l4 4"></path></svg>';

export interface CrumbStep {
  label: string;
  /** The click (default `back`: where the page came from). */
  act?: string;
  data?: string;
  id?: string;
}

const step = (s: CrumbStep, back: boolean): string =>
  `<button type="button" class="quiet pcb" data-act="${esc(s.act ?? 'back')}"${s.data !== undefined ? ` data-data="${esc(s.data)}"` : ''}${s.id !== undefined ? ` data-id="${esc(s.id)}"` : ''}>${back ? ICON_BACK_16 : ''}<span>${esc(s.label)}</span></button>`;

/** The breadcrumb: back, the steps between, this page; then its status and an item at the right. */
export function poCrumb(o: { back: CrumbStep; trail?: readonly CrumbStep[]; here: string; status?: string; statusHtml?: string; right?: string }): string {
  const sep = '<span class="psep" aria-hidden="true">/</span>';
  return [
    '<nav class="crumb pcrumb" aria-label="Breadcrumb" data-crumb>',
    step(o.back, true),
    ...(o.trail ?? []).map((t) => `${sep}${step(t, false)}`),
    `${sep}<span class="here" aria-current="page">${esc(o.here)}</span>`,
    o.statusHtml ?? (o.status ? `<span class="pstat">${esc(o.status)}</span>` : ''),
    o.right ? `<span class="u-grow"></span>${o.right}` : '',
    '</nav>',
  ].join('');
}
