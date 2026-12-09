//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DAY_MS } from '../../queue/states.js';
import type { JiraRawIssue } from '../../jira/types.js';
import { DEFAULT_LIFECYCLE } from '../actions/fakes.js';
import type { PoLifecycleConfig } from '../actions/types.js';
import { renderMovedBack } from '../cockpit/render.js';
import { classifyIssue, normalizeIssue, type TrackerContext } from './jira.js';
import { backwardMoves, moveLine, nearestReason, statusRank } from './movedBack.js';
import { optionsFor } from './options.js';

const NOW = Date.UTC(2026, 10, 4, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const me = { name: 'alice', displayName: 'Alice A' };
const HOPPER = { name: 'ghopper', displayName: 'G. Hopper' };
const PRIORITIES = ['Highest', 'High', 'Medium', 'Low'];
const LC = DEFAULT_LIFECYCLE;

const ctx = (o: Partial<TrackerContext> = {}): TrackerContext => ({ now: NOW, me, lifecycle: LC, staleDays: 5, priorities: PRIORITIES, changeKept: () => false, ...o });

interface Over {
  status?: string;
  labels?: string[];
  comments?: { id: string; author: 'Alice A' | 'G. Hopper'; body: string; at: number }[];
  links?: unknown[];
  flagged?: boolean;
}

const raw = (key: string, o: Over = {}): JiraRawIssue => ({
  key,
  fields: {
    summary: `Summary of ${key}`,
    status: { name: o.status ?? 'To Do', statusCategory: { key: 'new' } },
    priority: { name: 'Medium' },
    labels: o.labels ?? [],
    project: { key: key.replace(/-\d+$/, '') },
    reporter: { name: 'alice', displayName: 'Alice A' },
    created: iso(NOW - 30 * DAY_MS),
    updated: iso(NOW - DAY_MS),
    issuelinks: o.links ?? [],
    ...(o.flagged ? { flagged: true } : {}),
    comment: { comments: (o.comments ?? []).map((c) => ({ id: c.id, body: c.body, created: iso(c.at), author: c.author === 'Alice A' ? me : HOPPER })) },
  },
});

type Entry = { by?: typeof HOPPER | typeof me; at: number; field: string; from: string; to: string };
const hist = (entries: Entry[]) => ({ changelog: { histories: entries.map((e, i) => ({ id: String(100 + i), author: e.by ?? HOPPER, created: iso(e.at), items: [{ field: e.field, fromString: e.from, toString: e.to }] })) } });
const AT = NOW - 2 * DAY_MS;
const itemFor = (o: Over, h: unknown, c: Partial<TrackerContext> = {}, lc: PoLifecycleConfig = LC) => classifyIssue(normalizeIssue(raw('SHOP-7', o), { me, priorities: PRIORITIES, now: NOW, lifecycle: lc }, h), ctx({ lifecycle: lc, ...c }));
const moves = (h: unknown, lc: PoLifecycleConfig = LC) => backwardMoves(h, 'SHOP-7', { me, lifecycle: lc, sinceMs: NOW - 14 * DAY_MS });

// ---- which moves are backward -----------------------------------------------------------------------------------------------------

test('each KIND of backward move raises exactly one item: status back, reopened, out of a sprint, a lifecycle label removed', () => {
  const cases: [string, Entry, Over, string][] = [
    ['In Review -> In Progress', { at: AT, field: 'status', from: 'In Review', to: 'In Progress' }, { status: 'In Progress' }, 'status'],
    ['In Progress -> To Do', { at: AT, field: 'status', from: 'In Progress', to: 'To Do' }, { status: 'To Do' }, 'status'],
    ['Done -> In Progress (reopened)', { at: AT, field: 'status', from: 'Done', to: 'In Progress' }, { status: 'In Progress' }, 'reopened'],
    ['Done -> To Do (reopened)', { at: AT, field: 'status', from: 'Done', to: 'To Do' }, { status: 'To Do' }, 'reopened'],
    ['out of a sprint', { at: AT, field: 'Sprint', from: 'Sprint 14', to: '' }, {}, 'sprint'],
    ['backlog-ready -> PO check', { at: AT, field: 'labels', from: 'backlog-ready x', to: 'po-check x' }, { labels: ['po-check'] }, 'lifecycle'],
    ['backlog-ready -> Refining', { at: AT, field: 'labels', from: 'backlog-ready', to: '' }, {}, 'lifecycle'],
    ['po-check -> Refining', { at: AT, field: 'labels', from: 'po-check', to: 'refine-by-devs' }, { labels: ['refine-by-devs'] }, 'lifecycle'],
  ];
  for (const [name, e, over, kind] of cases) {
    const m = moves(hist([e]));
    assert.equal(m.length, 1, name);
    assert.equal(m[0]!.kind, kind, name);
    const it = itemFor(over, hist([e]));
    assert.ok(it, `${name}: raises an item`);
    assert.equal(it!.kind, 'moved-back', name);
    assert.equal(it!.group, 'needs-you');
    assert.equal(it!.movedBack!.by, 'G. Hopper');
    assert.equal(it!.since, AT);
  }
});

test('a FORWARD move raises none: To Do -> In Progress -> In Review -> Done, a label added, a sprint joined, Pending is not a stage', () => {
  const forward: Entry[] = [
    { at: AT, field: 'status', from: 'To Do', to: 'In Progress' },
    { at: AT, field: 'status', from: 'In Progress', to: 'In Review' },
    { at: AT, field: 'status', from: 'In Review', to: 'Done' },
    { at: AT, field: 'status', from: 'To Do', to: 'Pending' },
    { at: AT, field: 'status', from: 'Pending', to: 'To Do' },
    { at: AT, field: 'Sprint', from: '', to: 'Sprint 14' },
    { at: AT, field: 'Sprint', from: 'Sprint 14', to: 'Sprint 14, Sprint 15' },
    { at: AT, field: 'labels', from: '', to: 'po-check' },
    { at: AT, field: 'labels', from: 'po-check', to: 'backlog-ready' },
    { at: AT, field: 'labels', from: 'refine-by-devs', to: 'refine-by-devs po-check' },
    { at: AT, field: 'labels', from: 'x', to: 'x y' },
  ];
  for (const e of forward) assert.equal(moves(hist([e])).length, 0, `${e.field}: ${e.from} -> ${e.to}`);
  // (a status or label change by someone else is still the S0 "changed" item; it is never a moved-back one)
  const it = itemFor({}, hist(forward));
  assert.ok(!it || (it.kind !== 'moved-back' && !it.also?.includes('moved-back') && !it.movedBack), 'no moved-back item');
  assert.equal(statusRank('Pending'), undefined);
  assert.deepEqual(['To Do', 'Selected for Development', 'In Progress', 'Code review', 'Done'].map(statusRank), [0, 0, 1, 2, 3]);
});

test('the PO\'s own moves are not raised to the PO; a move older than two weeks is history; one ticket is ONE row however many moves (the latest leads)', () => {
  assert.equal(itemFor({}, hist([{ by: me, at: AT, field: 'status', from: 'Done', to: 'To Do' }])), undefined);
  assert.equal(itemFor({}, hist([{ at: NOW - 20 * DAY_MS, field: 'status', from: 'Done', to: 'To Do' }])), undefined);
  const two = hist([
    { at: AT - DAY_MS, field: 'status', from: 'In Review', to: 'In Progress' },
    { at: AT, field: 'labels', from: 'backlog-ready', to: '' },
  ]);
  assert.equal(moves(two).length, 2);
  const it = itemFor({}, two)!;
  assert.equal(it.kind, 'moved-back');
  assert.equal(it.movedBack!.kind, 'lifecycle', 'the latest leads');
});

test('statuses mode: a status that IS a lifecycle stage is compared by stage (Backlog Ready -> PO Check is backward)', () => {
  const lc: PoLifecycleConfig = { mode: 'statuses', refineByDevs: 'Refine by Devs', poCheck: 'PO Check', backlogReady: 'Backlog Ready' };
  assert.equal(moves(hist([{ at: AT, field: 'status', from: 'Backlog Ready', to: 'PO Check' }]), lc)[0]?.kind, 'lifecycle');
  assert.equal(moves(hist([{ at: AT, field: 'status', from: 'PO Check', to: 'Backlog Ready' }]), lc).length, 0);
  assert.equal(moves(hist([{ at: AT, field: 'labels', from: 'backlog-ready', to: '' }]), lc).length, 0, 'labels are not the lifecycle in statuses mode');
});

// ---- the reason ----------------------------------------------------------------------------------------------------------------------

test('the reason is the NEAREST one: the closest comment or flag within three days; a linked blocker as the fallback; "no reason given" otherwise', () => {
  const h = hist([{ at: AT, field: 'status', from: 'In Review', to: 'In Progress' }]);
  const c = (id: string, at: number, body: string, author: 'G. Hopper' | 'Alice A' = 'G. Hopper') => ({ id, author, at, body });
  const near = itemFor({ comments: [c('1', AT - 2 * 3600_000, 'Far reason, older'), c('2', AT + 600_000, 'Missing the VAT rounding case')] }, h)!;
  assert.deepEqual([near.movedBack!.reason?.kind, near.movedBack!.reason?.text, near.movedBack!.reason?.by], ['comment', 'Missing the VAT rounding case', 'G. Hopper']);
  // a comment three days away is too far; the PO's own comment is not the developer's reason
  const none = itemFor({ comments: [c('3', AT - 4 * DAY_MS, 'Old chatter'), c('4', AT - 1000, 'My own note', 'Alice A')] }, h)!;
  assert.equal(none.movedBack!.reason, undefined);
  assert.match(renderMovedBack(none.movedBack!, NOW), /No reason given/);
  // a flag in the changelog is a reason, and the nearest wins over a comment further away
  const flagged = hist([
    { at: AT, field: 'status', from: 'In Review', to: 'In Progress' },
    { at: AT + 1000, field: 'Flagged', from: '', to: 'Impediment' },
  ]);
  const f = itemFor({ comments: [c('5', AT + 3600_000, 'later comment')] }, flagged)!;
  assert.equal(f.movedBack!.reason?.kind, 'flag');
  // the blocker link is the fallback when nothing else is near
  const blockedBy = [{ type: { name: 'Blocks' }, inwardIssue: { key: 'OPS-2', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } } }];
  const b = itemFor({ links: blockedBy }, h)!;
  assert.equal(b.movedBack!.reason?.kind, 'blocker');
  assert.match(b.movedBack!.reason!.text, /Blocked by OPS-2/);
  assert.deepEqual(nearestReason({ at: 10, by: 'x' }, { comments: [], flags: [] }), undefined);
});

// ---- the pill ----------------------------------------------------------------------------------------------------------------------------

test('the pill is Unblock (red) when a blocker is linked or the ticket is flagged, else Decide (amber); the closed set of 13 holds', () => {
  const h = hist([{ at: AT, field: 'status', from: 'Done', to: 'To Do' }]);
  const plain = itemFor({}, h)!;
  assert.deepEqual([plain.kind, plain.pill, plain.tone], ['moved-back', 'Decide', 'yellow']);
  const blockedBy = [{ type: { name: 'Blocks' }, inwardIssue: { key: 'OPS-2', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } } }];
  const blocked = itemFor({ links: blockedBy }, h)!;
  assert.equal(blocked.kind, 'blocked', 'the older, stronger reason leads; the move rides along');
  assert.ok(blocked.also?.includes('moved-back'));
  assert.equal(blocked.movedBack!.blocked, true, 'the card and the board still know it moved back');
  assert.equal(blocked.movedBack!.blockerKey, 'OPS-2');
  const flagged = itemFor({ flagged: true }, h)!;
  assert.equal(flagged.pill, 'Unblock');
});

/** The moved-back part of a row (a status change by someone is also the S0 "changed" item: resolving the move does not touch that). */
const raisedBack = (it: ReturnType<typeof itemFor>): string | undefined => (it?.kind === 'moved-back' || it?.also?.includes('moved-back') || it?.movedBack ? 'moved-back' : undefined);

// ---- resolving ------------------------------------------------------------------------------------------------------------------------------

test('resolving it clears the item: the PO\'s own later comment or change, an acknowledgement, a kept move; a newer move raises it again', () => {
  const base = hist([{ at: AT, field: 'status', from: 'In Review', to: 'In Progress' }]);
  assert.ok(itemFor({}, base), 'raised');
  // the PO replies
  assert.equal(raisedBack(itemFor({ comments: [{ id: '9', author: 'Alice A', at: AT + 3600_000, body: 'Understood: tagging it for refinement.' }] }, base)), undefined);
  // the PO changes the ticket in Jira (a Refine by Devs tag, a move): their entry is after the move
  assert.equal(raisedBack(itemFor({}, hist([{ at: AT, field: 'status', from: 'In Review', to: 'In Progress' }, { by: me, at: AT + 3600_000, field: 'labels', from: '', to: 'refine-by-devs' }]))), undefined);
  // acknowledged / kept
  assert.equal(raisedBack(itemFor({}, base, { acknowledgedAt: () => AT + 10 })), undefined);
  assert.equal(raisedBack(itemFor({}, base, { changeKept: (_k, id) => id.startsWith('moved-') })), undefined);
  // a NEWER move after the PO's change raises it again
  const again = hist([
    { at: AT, field: 'status', from: 'In Review', to: 'In Progress' },
    { by: me, at: AT + 3600_000, field: 'labels', from: '', to: 'refine-by-devs' },
    { at: AT + 7200_000, field: 'status', from: 'In Progress', to: 'To Do' },
  ]);
  assert.ok(itemFor({}, again));
});

// ---- the card, the options -----------------------------------------------------------------------------------------------------------------

test('the decision card leads with everything in one look: who, from -> to, when, why; and the quick resolutions are Reply, Tag Refine by Devs, Move to the stage, Unblock (with a blocker), chat, Jira', () => {
  const h = hist([{ at: AT, field: 'labels', from: 'backlog-ready', to: '' }]);
  const it = itemFor({ comments: [{ id: '1', author: 'G. Hopper', at: AT + 1000, body: 'The ACs contradict the refund policy.' }] }, h)!;
  const card = renderMovedBack(it.movedBack!, NOW).replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
  assert.match(card, /Who\|G\. Hopper/);
  // An untagged ticket is Refined (the Board's columnOfIssue), not Refine by Devs
  assert.match(card, /Moved\|Ready to Refined/);
  assert.match(card, /When\|2 d ago|When\|2 days ago|When\|\d+ ?d/);
  assert.match(card, /Why\|G\. Hopper wrote: “The ACs contradict the refund policy\.”/);
  const ids = optionsFor(it).map((o) => o.id);
  assert.deepEqual(ids, ['quickReply', 'tagRefineByDevs', 'moveTo', 'openInChat', 'openInJira', 'leaveIt']);
  const move = optionsFor(it).find((o) => o.id === 'moveTo')!;
  assert.equal(move.label, 'Move to Ready', 'back to the stage it came from');
  assert.deepEqual(move.params, { stage: 'backlogReady' });
  const blockedBy = [{ type: { name: 'Blocks' }, inwardIssue: { key: 'OPS-2', fields: { status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } } } } }];
  const withBlocker = itemFor({ links: blockedBy }, hist([{ at: AT, field: 'status', from: 'Done', to: 'To Do' }]))!;
  const it2 = { ...withBlocker, kind: 'moved-back' as const };
  const unblock = optionsFor(it2).find((o) => o.id === 'openBlocker')!;
  assert.deepEqual([unblock.label, unblock.action, unblock.params], ['Unblock', 'openInJira', { key: 'OPS-2' }]);
  assert.equal(moveLine(it.movedBack!), 'G. Hopper moved it from Ready to Refined');
});
