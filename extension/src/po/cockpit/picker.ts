// The PO pages' in-page dropdown (design/2.3/KIT.md "picker"): the field box with its chevron (`button.pick`, aria-haspopup="listbox"), and the list that
// opens right under it (`.menu` role="listbox": a search box, a title, the options with a check on the chosen ones). The Create view, a batch and a Jira
// ticket's Classification tab draw it from here, so the three look and behave the same. Pure strings, no `vscode`; every dynamic string goes through `esc`.
//
// Who opens the list: the Create view and a batch keep the open picker in the host (`open: true` draws it); a Jira ticket's Classification draws its lists
// hidden and the page script (cockpit/render.ts, `[data-cpick]`) opens, filters and closes them with no round trip. A multi-choice list (`multi`) has a
// checkbox per option and an Apply button: nothing is posted until Apply.

import { esc } from '../../cockpit/focus.js';
import { tagHueIndex } from '../tagHue.js';

export const ICON_CHEV_DOWN = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6l4 4 4-4"></path></svg>';
export const ICON_PLUS = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"></path></svg>';
export const ICON_CHECK = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 5"></path></svg>';

export const tagClass = (name: string): string => `t${tagHueIndex(name) + 1}`;

/** The field box. `oneLine`: a single value stays on one line with an ellipsis, the whole value its tooltip (unless `title`). `gap`: Create's "What's left" strip jumps here. */
export function pickTrigger(o: { act: string; data: string; id: string; inner: string; open: boolean; oneLine?: string; gap?: string; title?: string; extra?: string }): string {
  const title = o.title || o.oneLine;
  return `<button type="button" class="pick${o.open ? ' open' : ''}${o.oneLine !== undefined ? ' one' : ''}"${title ? ` title="${esc(title)}"` : ''}${o.gap ? ` data-po-gap="${o.gap}"` : ''}${o.extra ?? ''} aria-haspopup="listbox" aria-expanded="${o.open}" data-act="${esc(o.act)}" data-data="${esc(o.data)}" data-id="${esc(o.id)}">${o.inner}<span class="u-end">${ICON_CHEV_DOWN}</span></button>`;
}

/**
 * The list under the field. `add`: a last "New ..." row (its own act). `hidden`: drawn closed (the page opens it). `multi`: several may be chosen, with
 * `foot` (the Apply row) under the options. `scroll`: a long list scrolls inside the popover instead of growing the page.
 */
export function pickMenu(o: { title: string; rows: string; search?: string; add?: { act: string; data: string; id: string; label: string }; hidden?: boolean; multi?: boolean; foot?: string; scroll?: boolean; label?: string }): string {
  const attrs = `${o.label ? ` aria-label="${esc(o.label)}"` : ''}${o.multi ? ' aria-multiselectable="true"' : ''}${o.hidden ? ' hidden' : ''}`;
  const search = o.search ? `<div style="padding: 4px 4px 6px"><input class="pg-inp" data-po-search placeholder="${esc(o.search)}" aria-label="${esc(o.search)}" autocomplete="off"></div>` : '';
  const rows = o.scroll ? `<div class="mopts">${o.rows}</div>` : o.rows;
  const add = o.add ? `<div class="hr"></div><button type="button" class="mi" data-act="${esc(o.add.act)}" data-data="${esc(o.add.data)}" data-id="${esc(o.add.id)}">${ICON_PLUS}<span>${esc(o.add.label)}</span></button>` : '';
  return `<div class="menu" role="listbox"${attrs} style="top: 56px; left: 0; width: 100%">${search}<span class="lbl mlbl">${esc(o.title)}</span>${rows}${add}${o.foot ?? ''}</div>`;
}

/**
 * One option. `on`: chosen now (a check; in a `box` list a ticked checkbox). `key`: a key column (an epic's key). `tag`: the label's colour dot.
 * `now`: the value the field holds (the page posts nothing when it is chosen again). The filter text is the key and the label, lower case.
 */
export function pickOption(label: string, o: { act: string; op: string; id: string; on?: boolean; key?: string; tag?: boolean; extra?: string; box?: boolean; now?: boolean }): string {
  const box = o.box ? `<span class="cbx" aria-hidden="true">${ICON_CHECK}</span>` : '';
  const check = !o.box && o.on ? `<span class="ck">${ICON_CHECK}</span>` : '';
  return `<button type="button" class="mi${o.on ? ' on' : ''}" role="option" aria-selected="${o.on === true}" data-act="${esc(o.act)}" data-data="${esc(o.op)}" data-id="${esc(o.id)}" data-filter="${esc(`${o.key ?? ''} ${label}`.toLowerCase())}"${o.now ? ' data-now="1"' : ''}>${box}${o.tag ? `<span class="ld ${tagClass(label)}"></span>` : ''}${o.key ? `<span class="k mono">${esc(o.key)}</span>` : ''}<span>${esc(label)}</span>${o.extra ?? ''}${check}</button>`;
}

/** The field: its label, the box, the list (when drawn) and what goes under it. `attrs`: the wrapper's own attributes (a page-opened picker's `data-cpick`). */
export const pickField = (label: string, trigger: string, menuHtml: string, extra = '', attrs = ''): string => `<div class="u-col6 u-rel"${attrs}><span class="lbl">${esc(label)}</span>${trigger}${menuHtml}${extra}</div>`;
