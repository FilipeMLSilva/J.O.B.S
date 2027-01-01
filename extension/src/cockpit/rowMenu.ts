// The Dev queue's right-click menu and its actions on several rows at once (the PO boards' pattern: po's board cards in render.ts).
// One row: the menu repeats its Focus pane's buttons (focus.ts `focusActionsOf`, the one list) plus the cheap ones every item may have (Open in
// Jira, Open on GitHub, Open in chat, Copy key); each entry carries the same attributes as the pane's button, so the page posts the same message and
// panel.ts's handler runs unchanged. Several rows: only the actions ALL of them offer (by `PaneAction.key`) that are safe to repeat (`BULK_ACTS`), each
// run once per row, one after another, with one summary line; and Start (N) / Review (N) (`LAUNCH_ACTS`), which launch every row's own run at once
// after one confirmation. Pure: no `vscode`.

import { AsyncLocalStorage } from 'node:async_hooks';
import { busyLine } from '../ui/busy.js';
import { esc, focusActionsOf, type FocusModel, type PaneAction } from './focus.js';
import type { Tone } from '../queue/states.js';
import { usd } from '../budget/spend.js';

/** The pane's buttons every item may carry that the pane does not always show (a story-first ticket's header hides Open in chat). */
const UNIVERSAL: readonly string[] = ['open-jira', 'open-itsm', 'open-pr-url', 'group-open-urls', 'chat-open'];

/** A key the person may want on the clipboard: a Jira key (ABC-123) or a ServiceNow number (INC0012345). */
const COPYABLE = /^(?:[A-Z][A-Z0-9_]+-\d+|[A-Z]{2,8}\d{4,})$/i;

/** One row's menu: its Focus pane's actions, then the universal ones the pane does not show, then Copy key. */
export function menuActionsOf(m: FocusModel): PaneAction[] {
  const pane = focusActionsOf(m);
  const extra = m.actions.filter((a) => UNIVERSAL.includes(a.id) && !pane.some((p) => p.key === a.id)).map((a): PaneAction => ({ ...a, key: a.id }));
  const copy: PaneAction[] = COPYABLE.test(m.key) ? [{ id: 'copy-key', key: 'copy-key', label: 'Copy key', data: m.key }] : [];
  return [...pane, ...extra, ...copy];
}

/**
 * The actions that run on several rows from one click, and the words of their summary. The rule: an action is bulk only when its handler
 * asks the person nothing (no modal, no consent card: the click is the consent, as for one row) AND what it does is undone or harmless (a toast
 * with Undo, a local mark, a background draft that posts nothing, a page opened, a read). So:
 *  - asks first (Flag, Attach PR, Post questions, Promote, Revert / Let Go, every ITSM write): no existing handler takes a consent given once for a
 *    list, so they stay single-item rather than ask N times or ask less;
 *  - destructive or final (Merge, Discard, Move to Done, a Jira lifecycle move, Mark ready for review): single-item;
 *  - starts an agent run or a chat per item (Takeover, Join, Fix, Address, Open in chat): single-item, each has its own estimate and chat.
 *    Start, Continue, Resume and Review are the exception, by their own rule (`LAUNCH_ACTS`): not this sequential runner.
 * Stop stops only the run of its row and asks nothing; Resume brings it back.
 * Everything not listed here or in `LAUNCH_ACTS` is single-item.
 */
export const BULK_ACTS: Readonly<Record<string, { label: string; done: string }>> = {
  'start-click:assign': { label: 'Assign to me', done: 'Assigned' },
  'open-jira': { label: 'Open in Jira', done: 'Opened' },
  'open-itsm': { label: 'Open in ServiceNow', done: 'Opened' },
  'open-pr-url': { label: 'Open on GitHub', done: 'Opened' },
  'group-open-urls': { label: 'Open on GitHub', done: 'Opened' },
  'copy-key': { label: 'Copy keys', done: 'Copied' },
  'pr-recheck': { label: 'Re-check', done: 'Started the re-check of' },
  'pr-ignore-rereview': { label: 'Ignore re-review, keep approved', done: 'Kept approved' },
  'group-ignore-rereview': { label: 'Ignore re-reviews, keep approved', done: 'Kept approved' },
  'agent-done': { label: 'Done, clear it', done: 'Cleared' },
  'mark-refined': { label: 'Mark refined', done: 'Marked refined' },
  'life-decline': { label: 'Not now', done: 'Declined' },
  'double-check': { label: 'Double-check', done: 'Double-checked' },
  'run-stop': { label: 'Stop', done: 'Stopped' },
};

/**
 * Start (N)
 * and Review (N). Each selected item's OWN action (Start or Continue of its Start control, Resume of a stopped run or of the person's own ticket;
 * Review of a pull request or of a ticket's pull requests) launches through the same path as its one click, all at once, never one waiting on
 * another: each ticket is its own pipeline run in its own `Dev - KEY` chat, each review its own background review. One confirmation first, for the
 * whole set (the list and the summed estimate); it covers the launch only: every question a run asks along the way is still asked inside that run.
 * Offered only when every selected item has an action of the family, enabled. No cap: the person picks how many.
 */
export type LaunchFamily = 'start' | 'review';
export const LAUNCH_ACTS: Readonly<Record<string, LaunchFamily>> = {
  'start-click:start': 'start',
  'start-click:continue': 'start',
  'run-resume': 'start',
  'group-resume': 'start',
  'pr-review': 'review',
  'group-review': 'review',
};
const LAUNCH_WORD: Readonly<Record<string, string>> = { 'start-click:continue': 'Continue', 'run-resume': 'Resume', 'group-resume': 'Resume' };
const FAMILY_WORD: Readonly<Record<LaunchFamily, string>> = { start: 'Start', review: 'Review' };

/** The key of a family's bulk entry (`data-bulk`). */
export const launchKey = (f: LaunchFamily): string => `launch:${f}`;
export const familyOf = (bulkKey: string | undefined): LaunchFamily | undefined => (bulkKey === 'launch:start' ? 'start' : bulkKey === 'launch:review' ? 'review' : undefined);

/** The item's own action of the family, enabled; an ITSM item is never started in bulk (its start is a consent card). */
export function launchActionOf(m: FocusModel, family: LaunchFamily): PaneAction | undefined {
  if (family === 'start' && m.itsm) return undefined;
  return menuActionsOf(m).find((a) => LAUNCH_ACTS[a.key] === family && !a.disabled);
}

/** An action of a row that is bulk for it: listed, enabled, and (Assign to me) a Jira ticket's: an ITSM ticket is assigned through its consent card. */
function bulkFor(a: PaneAction, m: FocusModel): boolean {
  return !!BULK_ACTS[a.key] && !a.disabled && !(a.key === 'start-click:assign' && m.itsm);
}

export interface CommonActions {
  /** Offered by all and safe to run on all: the label says the count ("Assign to me (3)"). */
  bulk: PaneAction[];
  /** Offered by all but single-item (see `BULK_ACTS`): named so the person knows where they went. */
  single: PaneAction[];
}

/** The actions valid for ALL the selected items (intersection by `key`), in the first item's order; Start (N) and Review (N) first (by family). */
export function commonActions(models: readonly FocusModel[]): CommonActions {
  if (models.length === 0) return { bulk: [], single: [] };
  const lists = models.map((m) => menuActionsOf(m).filter((a) => !a.disabled));
  const shared = lists[0]!.filter((a, n, all) => all.findIndex((b) => b.key === a.key) === n && lists.every((l) => l.some((b) => b.key === a.key)));
  const bulk: PaneAction[] = [];
  const single: PaneAction[] = [];
  for (const family of ['start', 'review'] as const) {
    const own = models.map((m) => launchActionOf(m, family));
    if (own.some((a) => !a)) continue;
    const words = new Set(own.map((a) => LAUNCH_WORD[a!.key] ?? FAMILY_WORD[family]));
    const word = words.size === 1 ? [...words][0]! : FAMILY_WORD[family];
    const title =
      family === 'start'
        ? `Starts each as its own pipeline run in its own Dev chat, all at once, after one confirmation with the list and the estimated cost`
        : `Reviews each in depth on its own, in the background, all at once, after one confirmation with the list and the estimated cost. Nothing is posted.`;
    bulk.push({ id: launchKey(family), key: launchKey(family), label: `${word} (${models.length})`, title });
  }
  for (const a of shared) {
    if (LAUNCH_ACTS[a.key] && bulk.some((b) => b.key === launchKey(LAUNCH_ACTS[a.key]!))) continue;
    if (models.every((m, n) => bulkFor(lists[n]!.find((b) => b.key === a.key)!, m))) bulk.push({ ...a, label: `${BULK_ACTS[a.key]!.label} (${models.length})` });
    else single.push(a);
  }
  return { bulk, single };
}

// ---- selection --------------------------------------------------------------------------------------------------------------------

export interface RowSelection {
  /** The selected rows, in the order they are drawn. */
  ids: string[];
  /** Where a Shift-click's run starts: the row last clicked without Shift. */
  anchor?: string;
}

/**
 * The PO boards' rule on the Dev queue: a plain click picks only that row; Ctrl-click (Cmd-click on macOS) adds or takes one; Shift-click adds the run
 * of visible rows from the anchor to it. `order` is the rows as drawn; the result keeps that order.
 */
export function nextSelection(cur: RowSelection, clicked: string, how: 'only' | 'toggle' | 'range', order: readonly string[]): RowSelection {
  const sorted = (ids: Iterable<string>): string[] => {
    const set = new Set(ids);
    return [...order.filter((id) => set.has(id)), ...[...set].filter((id) => !order.includes(id))];
  };
  if (how === 'toggle') return { ids: sorted(cur.ids.includes(clicked) ? cur.ids.filter((id) => id !== clicked) : [...cur.ids, clicked]), anchor: clicked };
  const a = cur.anchor !== undefined ? order.indexOf(cur.anchor) : -1;
  const b = order.indexOf(clicked);
  if (how === 'range' && a >= 0 && b >= 0) return { ids: sorted([...cur.ids, ...order.slice(Math.min(a, b), Math.max(a, b) + 1)]), anchor: cur.anchor! };
  return { ids: [clicked], anchor: clicked };
}

/** A refresh or a filter change: only the selected rows still drawn stay selected. */
export function keepVisible(ids: readonly string[], order: readonly string[]): string[] {
  const shown = new Set(order);
  return ids.filter((id) => shown.has(id));
}

/** The rows as the queue draws them, top to bottom: each section's items, an open group followed by its pull requests. */
export function drawnRowIds(sections: readonly { items: readonly { id: string; kind: string; children?: readonly { id: string }[] }[] }[], open: ReadonlySet<string>): string[] {
  return sections.flatMap((s) => s.items.flatMap((i) => [i.id, ...(i.kind === 'prgroup' && open.has(i.id) ? (i.children ?? []).map((c) => c.id) : [])]));
}

// ---- running on several -----------------------------------------------------------------------------------------------------------

export interface BulkOutcome {
  name: string;
  ok: boolean;
  reason?: string;
}

/** One item at a time, never two at once (Jira's rate limits): each waits for the one before. A throw is that item's failure, the rest still run. */
export async function runBulk<T>(items: readonly T[], name: (t: T) => string, one: (t: T) => Promise<{ ok: boolean; reason?: string }>, progress?: (done: number, total: number) => void): Promise<BulkOutcome[]> {
  const out: BulkOutcome[] = [];
  for (const t of items) {
    progress?.(out.length, items.length);
    let r: { ok: boolean; reason?: string };
    try {
      r = await one(t);
    } catch (err) {
      r = { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    out.push({ name: name(t), ok: r.ok, ...(r.reason ? { reason: r.reason } : {}) });
  }
  return out;
}

/**
 * Start (N) / Review (N): every item launched at once, none waiting for another (no cap). A throw is that item's failure; the others are
 * launched all the same. The outcomes come back in the items' order.
 */
export async function launchAll<T>(items: readonly T[], name: (t: T) => string, one: (t: T) => Promise<{ ok: boolean; reason?: string }>): Promise<BulkOutcome[]> {
  const fail = (err: unknown): { ok: boolean; reason?: string } => ({ ok: false, reason: err instanceof Error ? err.message : String(err) });
  const running = items.map((t) => {
    try {
      return one(t).then((r) => r, fail);
    } catch (err) {
      return Promise.resolve(fail(err));
    }
  });
  const res = await Promise.all(running);
  return items.map((t, n) => ({ name: name(t), ok: res[n]!.ok, ...(res[n]!.reason ? { reason: res[n]!.reason } : {}) }));
}

/** One row of the launch confirmation: the item and its own estimate in USD (absent: none yet). */
export interface LaunchRow {
  name: string;
  title: string;
  usd?: number;
}

/** The ONE confirmation of Start (N) / Review (N): what launches, how, every item with its estimate, and the total (summed; the ones with none named). */
export function launchConfirm(family: LaunchFamily, word: string, rows: readonly LaunchRow[], remaining?: number): { title: string; detail: string; yes: string } {
  const n = rows.length;
  const known = rows.filter((r) => r.usd !== undefined);
  const none = rows.filter((r) => r.usd === undefined);
  const total = known.reduce((t, r) => t + r.usd!, 0);
  const head =
    family === 'start'
      ? `${word} ${n} tickets at once: each is its own pipeline run in its own Dev chat (Dev - KEY), on its own worktree and branch. One failing or waiting on you never holds up the others. Each shows under Running with its own progress and its own Stop; Stop all stops everything.`
      : `Review ${n} at once, each in depth on its own, in the background (its own Review - KEY chat when you open it). Each shows under Running with its own progress and its own Stop. Every verdict waits in its Verdict card: nothing is posted without you.`;
  const list = rows.map((r) => `${r.name}${r.title ? ` · ${r.title}` : ''} · ${r.usd !== undefined ? `Estimate ${usd(r.usd)}` : 'no estimate yet'}`).join('\n');
  const left = remaining !== undefined && known.length ? (remaining > 0 ? ` · ${Math.round((total / remaining) * 100)}% of the ${usd(remaining)} left` : ' · nothing left of the budget') : '';
  const sum = !known.length
    ? 'Estimated total: none yet (no past runs of this kind recorded).'
    : `Estimated total: ${usd(total)}${none.length ? ` for ${known.length} of ${n} (no estimate yet for ${none.map((r) => r.name).join(', ')})` : ''}${left}.`;
  const tail = family === 'start' ? 'This yes launches them only: each run still asks its own questions (the plan, Validation, the push and the pull request) inside its own chat, as for one.' : 'This yes launches them only.';
  return { title: `J.O.B.S: ${word} ${n} at once?`, detail: `${head}\n\n${list}\n\n${sum}\n${tail}`, yes: `${word} all` };
}

/** The launch's one line: "Started 3 of 3, each in its own Dev chat." or "... Not started: ABC-2 (reason)." */
export function launchSummary(family: LaunchFamily, out: readonly BulkOutcome[]): string {
  const ok = out.filter((o) => o.ok).length;
  const failed = out.filter((o) => !o.ok);
  const head = family === 'start' ? `Started ${ok} of ${out.length}, each in its own Dev chat.` : `Started the review of ${ok} of ${out.length} in the background; each verdict waits in its Verdict card.`;
  return failed.length ? `${head} Not started: ${failed.map((f) => (f.reason ? `${f.name} (${f.reason.replace(/\.$/, '')})` : f.name)).join('; ')}.` : head;
}

/** One line: "Assigned 3 of 3." or "Assigned 2 of 3. Not done: ABC-2 (Jira said no)." */
export function bulkSummary(key: string, out: readonly BulkOutcome[]): string {
  const ok = out.filter((o) => o.ok).length;
  const failed = out.filter((o) => !o.ok);
  const head = `${BULK_ACTS[key]?.done ?? 'Done:'} ${ok} of ${out.length}.`;
  return failed.length ? `${head} Not done: ${failed.map((f) => (f.reason ? `${f.name} (${f.reason.replace(/\.$/, '')})` : f.name)).join('; ')}.` : head;
}

const said = new AsyncLocalStorage<{ text?: string | undefined }>();
/** Runs one row's action and gives what THAT action said (undefined: nothing). What something else says meanwhile (a background read, a notice) is not its outcome. */
export async function hearOne(act: () => Promise<unknown>): Promise<string | undefined> {
  const own: { text?: string | undefined } = {};
  await said.run(own, act);
  return own.text;
}
/** The page's message changed: kept for the row whose action is saying it, if one is. */
export function heard(text: string | undefined): void {
  const own = said.getStore();
  if (own) own.text = text;
}

/** What a handler said on the focus after it ran, read as that item's outcome: a refusal or a failure is said in these words. */
export function saidOutcome(said: string | undefined): { ok: boolean; reason?: string } {
  if (!said) return { ok: true };
  return /^(?:Failed\b|Not \w|Nothing was\b|None of\b|There is no\b|No \w)|\b(?:could not|cannot|did not)\b/i.test(said) ? { ok: false, reason: said } : { ok: true };
}

// ---- drawing ------------------------------------------------------------------------------------------------------------------

const attrs = (a: PaneAction): string =>
  `data-act="${esc(a.id)}"${a.data ? ` data-data="${esc(a.data)}"` : ''}${a.target ? ` data-id="${esc(a.target)}"` : ''}${a.sha ? ` data-sha="${esc(a.sha)}"` : ''}${a.phase ? ` data-phase="${esc(a.phase)}"` : ''}`;
const mi = (inner: string, a: PaneAction): string => `<button type="button" class="mi" role="menuitem" ${inner}${a.disabled ? ' disabled' : ''}${a.title ? ` title="${esc(a.title)}"` : ''}><span class="wm-l">${esc(a.label)}</span></button>`;
const group = (cap: string, items: string[]): string => (items.length ? `<div class="wm-g"><p class="wm-cap">${esc(cap)}</p>${items.join('')}</div>` : '');

/** One row's menu (the inside of the page's `.menu.wmenu`): the same buttons as its Focus pane, so a choice posts what the pane's button posts. */
export function renderRowMenu(m: FocusModel): string {
  const acts = menuActionsOf(m);
  const opens = acts.filter((a) => UNIVERSAL.includes(a.key) || a.key === 'copy-key');
  const rest = acts.filter((a) => !opens.includes(a));
  const groups = [group('Actions', rest.map((a) => mi(attrs(a), a))), group('Open', opens.map((a) => mi(attrs(a), a)))].filter(Boolean);
  const head = `<div class="wm-h"><span class="wm-k mono">${esc(m.key)}</span>${m.title ? `<span class="wm-t">${esc(m.title)}</span>` : ''}</div>`;
  return head + (groups.length ? groups.join('<div class="wm-sep" role="separator"></div>') : '<p class="wm-f">Nothing to do on this item from here.</p>');
}

/** How the selection's actions run: Start / Review all at once after one confirmation, the others on each, one after another. */
function howBulk(common: CommonActions): string {
  const launches = common.bulk.filter((a) => familyOf(a.key));
  const seq = common.bulk.length > launches.length;
  return [...(launches.length ? [`${launches.map((a) => a.label.replace(/ \(\d+\)$/, '')).join(', ')}: all at once, after one confirmation`] : []), ...(seq ? ['Runs on each, one after another'] : [])].join(' · ');
}

/** The menu of a selection: the actions all of them offer, each run once per item ("Assign to me (3)"). */
export function renderSetMenu(n: number, common: CommonActions): string {
  const head = `<div class="wm-h wm-row"><span class="wm-t">Selected</span><span class="chip">${n}</span></div>`;
  const items = common.bulk.map((a) => mi(`data-bulk="${esc(a.key)}"`, a));
  const foot = items.length ? `${howBulk(common)}${common.single.length ? ` · ${common.single.map((a) => a.label).join(', ')}: one at a time` : ''}` : `Nothing applies to all ${n} at once.${common.single.length ? ` ${common.single.map((a) => a.label).join(', ')}: one at a time.` : ''}`;
  return head + group('All selected', items) + `<p class="wm-f">${esc(foot)}</p>`;
}

export interface SetFocusModel {
  items: { id: string; name: string; title: string; state: string; tone: Tone }[];
  common: CommonActions;
  /** The last bulk run's summary line. */
  note?: string;
  /** A bulk run in progress ("Assign to me: 2 of 3…"). */
  busy?: string;
  /** macOS: Cmd, not Ctrl. */
  mac?: boolean;
}

/** The Focus pane with 2+ rows selected: "N selected", the actions valid for all of them, and the list of the items (each opens on its own). */
export function renderSetFocus(s: SetFocusModel): string {
  const n = s.items.length;
  const btns = s.common.bulk.map((a) => `<button type="button" class="act" data-bulk="${esc(a.key)}"${s.busy ? ' disabled' : ''}${a.title ? ` title="${esc(a.title)}"` : ''}>${esc(a.label)}</button>`).join('');
  const single = s.common.single.length ? `<p class="note2">One at a time (open the item): ${esc(s.common.single.map((a) => a.label).join(', '))}.</p>` : '';
  const list = s.items
    .map((i) => `<li class="tone-${i.tone}"><i class="dot" aria-hidden="true"></i><button type="button" class="setpick" data-act="select" data-id="${esc(i.id)}" title="Open only this one"><span class="mono">${esc(i.name)}</span><span class="st">${esc(i.title)}</span></button><span class="pill">${esc(i.state)}</span></li>`)
    .join('');
  return [
    `<article class="focus setfocus" data-set="${n}">`,
    '<section class="card fcard">',
    '<button type="button" class="back quiet" data-act="back" aria-label="Back to the queue">← Back</button>',
    `<div class="fhead"><div class="fhl"><p class="fk"><span class="lbl">Selection</span></p><h2 class="ft">${n} selected</h2></div></div>`,
    btns ? `<p class="row-actions">${btns}</p>` : `<p class="muted small">No action applies to all ${n} at once.</p>`,
    single,
    `<p class="muted small">${s.mac ? 'Cmd' : 'Ctrl'}-click adds or takes a row, Shift-click adds a run, Esc clears. Right-click a selected row for the same actions.</p>`,
    '</section>',
    s.busy ? busyLine(s.busy) : '',
    s.note ? `<p class="msg" role="status">${esc(s.note)}</p>` : '',
    `<section class="card"><span class="lbl">Selected</span><ul class="rows setlist">${list}</ul></section>`,
    '</article>',
  ].join('');
}
