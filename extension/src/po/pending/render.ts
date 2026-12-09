// The panel side of chat first: the Pending changes tray (on top of every PO focus view while something is staged or being applied) and the
// set view (the tickets the chat put in focus, with their lifecycle stage and the mass actions). Pure strings over the cockpit's classes.

import { esc, SUMMARY_CHEV } from '../../cockpit/focus.js';
import type { ApplyProgress, FocusSet, StagedChange } from './hub.js';
import { SET_ACTIONS, type SetAction } from './setActions.js';

const act = (label: string, data: string, o: { id?: string; cls?: string; off?: string } = {}): string =>
  `<button type="button" class="act${o.cls ? ` ${o.cls}` : ''}" data-act="po-pending" data-data="${esc(data)}"${o.id ? ` data-id="${esc(o.id)}"` : ''}${o.off ? ` disabled aria-disabled="true" title="${esc(o.off)}"` : ''}>${esc(label)}</button>`;

export const SET_ACTION_LABEL: Readonly<Record<SetAction, string>> = { markBacklogReady: 'Mark as Ready', markRefined: 'Mark refined', tagRefineByDevs: 'Tag Refine by Devs', untagRefineByDevs: 'Untag Refine by Devs' };

/** The tray: the staged changes (the first ones listed, the rest counted), Apply all and Discard all, the progress of an Apply, the last outcome. Empty when there is nothing to say. */
export function renderTray(items: readonly StagedChange[], progress: ApplyProgress | undefined, said: string | undefined): string {
  if (!items.length && !progress && !said) return '';
  const n = items.length;
  const head = `<div class="u-row"><span class="lbl">Pending changes</span>${n ? `<span class="chip">${n}</span>` : ''}<span class="u-grow"></span>${n && !progress ? `${act(`Apply ${n === 1 ? 'it' : `all ${n}`}`, 'apply', { cls: 'primary' })}${act('Discard all', 'discard', { cls: 'ghost' })}` : ''}${!n && !progress ? act('Close', 'dismiss', { cls: 'ghost' }) : ''}</div>`;
  const line = progress
    ? `<p class="busy" role="status">${esc(progress.line)} ${progress.done} written${progress.failed ? `, ${progress.failed} not` : ''}.</p><div class="ptbar" role="progressbar" aria-valuemin="0" aria-valuemax="${progress.total}" aria-valuenow="${progress.done + progress.failed}"><i style="width: ${Math.round(((progress.done + progress.failed) / progress.total) * 100)}%"></i></div>`
    : said
      ? `<p class="msg" role="status">${esc(said)}</p>`
      : `<p class="note2">Nothing is written to Jira until you apply. They are sent one at a time, so Jira is not flooded.</p>`;
  const shown = items.slice(0, 8).map((c) => `<li class="pti"><span class="u-grow">${esc(c.text)}</span>${progress ? '' : act('Remove', 'remove', { id: c.id, cls: 'ghost' })}</li>`).join('');
  const list = n ? `<details class="ptlist"${n <= 8 ? ' open' : ''}><summary class="note2">${SUMMARY_CHEV}${n <= 8 ? 'The changes' : `The first 8 of ${n}`}</summary><ul>${shown}</ul></details>` : '';
  return `<section class="card ptray" data-pending>${head}${line}${list}</section>`;
}

/** The set the chat put in focus: what it is, how many in each stage, the mass actions (staged, not written), and the tickets. */
export function renderSet(set: FocusSet, staged: ReadonlySet<string>, busy: boolean): string {
  const by = new Map<string, number>();
  for (const r of set.rows) by.set(r.stage, (by.get(r.stage) ?? 0) + 1);
  const chips = [...by].sort((a, b) => b[1] - a[1]).map(([s, n]) => `<span class="chip">${n} ${esc(s)}</span>`).join('');
  const off = busy ? { off: 'Applying the pending changes now' } : {};
  const mass = set.rows.length ? `<div class="u-row u-wrap"><span class="note2">Stage for all ${set.rows.length}:</span>${SET_ACTIONS.map((a) => act(SET_ACTION_LABEL[a], `stage:${a}`, { ...off })).join('')}</div>` : '';
  const rows = set.rows
    .map((r) => `<div class="row setrow" data-act="po-pending" data-data="open" data-id="${esc(r.key)}" tabindex="0"><div class="rb"><div class="rk"><span class="k mono">${esc(r.key)}</span><span class="m">${esc([r.type, r.status].filter(Boolean).join(' · '))}</span></div><span class="t">${esc(r.title)}</span></div><span class="p">${staged.has(r.key) ? '<span class="pill tone-blue">Staged</span>' : ''}<span class="pill">${esc(r.stage)}</span></span></div>`)
    .join('');
  return [
    `<div class="focus" data-view="set">`,
    `<section class="card fcard"><div class="fhead"><div><p class="fk"><span class="lbl">Set in focus</span><span class="note2 mono">${esc(set.jql)}</span></p><h2 class="ft">${esc(set.title)}</h2></div>${act('Close', 'close-set', { cls: 'ghost' })}</div>`,
    `<div class="u-row u-wrap"><span class="chip">${set.total} ticket${set.total === 1 ? '' : 's'}${set.truncated ? `, the first ${set.rows.length} shown` : ''}</span>${chips}</div>`,
    mass,
    '</section>',
    `<section class="card setlist">${rows || '<p class="empty">No ticket matches.</p>'}</section>`,
    '</div>',
  ].join('');
}

/** Puts the tray at the top of a focus view (inside its `.focus` wrapper, so it takes the view's spacing). */
export function withTray(html: string, tray: string): string {
  if (!tray) return html;
  const at = html.indexOf('>', html.indexOf('<div class="focus"'));
  return at < 0 ? tray + html : `${html.slice(0, at + 1)}${tray}${html.slice(at + 1)}`;
}

export const PENDING_CSS = `
/* Pending changes (staged by the chat, applied by the person) and the set in focus */
.ptray { gap: 8px; padding: 14px 18px; background: color-mix(in srgb, var(--queue-blue) 7%, var(--bg)); }
.ptray .ptlist ul { list-style: none; margin: 6px 0 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.ptray .pti { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 8px; background: var(--s1); font-size: 12.5px; }
.ptray .ptlist summary { cursor: pointer; }
.ptbar { height: 4px; border-radius: 2px; background: var(--s2); overflow: hidden; }
.ptbar i { display: block; height: 100%; background: var(--queue-blue); }
.setlist { padding: 8px; gap: 2px; }
.setrow .t { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
`;
