// Invented data for the notification frames of design/2.2 (the same PRs, tickets and notifications the design draws), so the UI harness, the conformance
// pairs and the tests render the real tray, whole view and queue signal on it. Dev tooling only (never imported by the extension): the real data comes from the
// notify service and the queue.

import { digestOf, type Digest } from './notifyView.js';
import type { NotifyEntry, NotifyType } from '../notify/types.js';
import { TONE_TOKEN, type Group, type Queue, type QueueItem, type StateId, type Tone } from '../queue/states.js';

/** A fixed "now" in local time, so the day groups (Today, Yesterday) and the clock times are the same in every time zone. */
export const DEMO_NOW = new Date(2026, 9, 26, 14, 30, 0).getTime();
const MIN = 60_000;
const HOUR = 60 * MIN;

const API = 'ghe.example.test/acme/api';
const WEB = 'ghe.example.test/acme/web';

function item(p: { id: string; kind: QueueItem['kind']; key: string; meta: string; title: string; state: string; stateId: StateId; group: Group; tone: Tone; ref: QueueItem['ref']; approvals?: number }): QueueItem {
  return { ...p, token: TONE_TOKEN[p.tone], person: '', personRole: 'none', reason: '', ignored: false };
}

/** The queue of the design's frames (wide): four that need you, two running, two watched. */
export function demoQueue(): Queue {
  const items: QueueItem[] = [
    item({ id: 'ABC-12', kind: 'run', key: 'ABC-12', meta: 'acme/api · you', title: 'Remove the deprecated request dependency', state: 'Needs decision', stateId: 'needs-decision', group: 'needs-you', tone: 'yellow', ref: { key: 'ABC-12' } }),
    item({ id: `${API}#45`, kind: 'pr', key: '#45', meta: 'acme/api · your PR', title: '[ABC-98] Trim the access log', state: 'CI failed', stateId: 'ci-failed', group: 'needs-you', tone: 'red', ref: { repo: API, number: 45 } }),
    item({ id: `${WEB}#17`, kind: 'pr', key: '#17', meta: 'acme/web · by jane-doe', title: '[ABC-90] Retry upstream calls', state: 'Needs review', stateId: 'needs-review', group: 'needs-you', tone: 'yellow', ref: { repo: WEB, number: 17 } }),
    item({ id: 'ABC-19', kind: 'ticket', key: 'ABC-19', meta: 'acme/web · mentioned', title: 'Berth search should be fast', state: 'Mentioned', stateId: 'needs-gate', group: 'needs-you', tone: 'yellow', ref: { key: 'ABC-19' } }),
    item({ id: 'ABC-14', kind: 'run', key: 'ABC-14', meta: 'acme/api · parallel run', title: 'Use fetch in the upstream', state: 'Testing', stateId: 'ongoing', group: 'running', tone: 'blue', ref: { key: 'ABC-14' } }),
    item({ id: 'ABC-23', kind: 'run', key: 'ABC-23', meta: 'acme/api · you', title: 'Paginate the search API', state: 'Researching', stateId: 'ongoing', group: 'running', tone: 'blue', ref: { key: 'ABC-23' } }),
    item({ id: `${API}#41`, kind: 'pr', key: '#41', meta: 'acme/api · 1 approval', title: '[ABC-84] Validate the berth id', state: 'Ready to merge', stateId: 'ready-to-merge', group: 'watching', tone: 'green', ref: { repo: API, number: 41 } }),
    item({ id: `${WEB}#38`, kind: 'pr', key: '#38', meta: 'acme/web · your PR', title: '[ABC-77] Debounce the search box', state: 'Waiting on reviews', stateId: 'waiting-on-reviews', group: 'watching', tone: 'green', ref: { repo: WEB, number: 38 } }),
  ];
  const counts: Record<Group, number> = { itsm: 0, 'needs-you': 4, running: 2, watching: 2, ready: 0, backlog: 0 };
  return { items, ignoredCount: { prs: 0, tickets: 0 }, needsYou: 4, counts, ignoreErrors: [], itsmUnknown: [] };
}

let seq = 0;
function entry(p: { ageMs: number; type: NotifyType; item: string; title: string; text: string; tone?: NotifyEntry['tone']; read?: boolean; count?: number; lines?: string[]; autonomous?: boolean; action?: 'dispatch-review' }): NotifyEntry {
  seq++;
  const at = DEMO_NOW - p.ageMs;
  const lines = p.lines ?? [p.text];
  return {
    id: `n-demo-${seq}`,
    at,
    lastAt: at,
    type: p.type,
    types: [p.type],
    tone: p.tone ?? 'info',
    text: p.text,
    lines,
    lineAts: lines.map((_, i) => at - (lines.length - 1 - i) * 2 * MIN),
    count: p.count ?? lines.length,
    item: p.item,
    title: p.title,
    actions: p.action ? [{ id: p.action, label: 'Dispatch Review', command: 'jobs.prs.dispatchReview', args: {}, background: true }] : [],
    read: p.read ?? false,
    ...(p.autonomous ? { autonomous: true } : {}),
  };
}

/**
 * The design's history, in its two states (24 entries: Needs you 4, Updates 20 of which 9 autonomous).
 * `tray`: seven items unread (the tray frame): ABC-12 has two unread, ABC-23 three new comments.
 * `whole`: five unread (the whole view's bell reads 5): the rebase and the finished phase are read.
 */
export function demoEntries(variant: 'tray' | 'whole' = 'tray'): NotifyEntry[] {
  seq = 0;
  const day = 24 * HOUR;
  const tray = variant === 'tray';
  const list: NotifyEntry[] = [
    entry({ ageMs: 2 * MIN, type: 'ci_failed', item: `${API}#45`, title: 'Trim the access log', text: 'CI failed · 2 checks', tone: 'needs_you', count: 3, lines: ['CI started on 3 checks', 'lint failed · no-unused-vars in src/log.ts:41', 'CI failed · 2 checks'] }),
    entry({ ageMs: 6 * MIN, type: 'completion', item: 'ABC-12', title: 'Remove the deprecated request dependency', text: 'waits for your commit', tone: 'needs_you' }),
    entry({ ageMs: 14 * MIN, type: 'review_requested', item: `${WEB}#17`, title: 'Retry upstream calls', text: 'jane-doe asked for your review', tone: 'needs_you', action: 'dispatch-review' }),
    entry({ ageMs: 31 * MIN, type: 'mentioned', item: 'ABC-19', title: 'Berth search should be fast', text: 'Sam Lee mentioned you', tone: 'needs_you' }),
    entry({ ageMs: 48 * MIN, type: 'approved', item: `${API}#41`, title: 'Validate the berth id', text: 'approved · ready to merge', tone: 'good_news' }),
    entry({ ageMs: 1 * HOUR + 10 * MIN, type: 'autonomous', item: 'ABC-14', title: 'Use fetch in the upstream', text: 'J.O.B.S rebased the branch', autonomous: true, read: !tray }),
    entry({ ageMs: 3 * HOUR, type: 'followup', item: 'ABC-23', title: 'Paginate the search API', text: 'phase done · Research', tone: 'good_news', read: true }),
    entry({ ageMs: 20 * HOUR + 48 * MIN, type: 'merged', item: `${WEB}#38`, title: 'Debounce the search box', text: 'merged', tone: 'good_news', read: true }),
    entry({ ageMs: 22 * HOUR + 10 * MIN, type: 'status_changed', item: 'ABC-84', title: 'Validate the berth id', text: 'moved to In Review', read: true }),
    entry({ ageMs: 27 * HOUR + 25 * MIN, type: 'autonomous', item: 'ABC-31', title: 'Footer link colour', text: 'J.O.B.S answered a question', autonomous: true, read: true }),
  ];
  if (tray) {
    // Three comments on ABC-23 and one on ABC-12, unread: the queue counts them (3 and 2), the tray says "3 new comments".
    for (const age of [60, 65, 70]) list.push(entry({ ageMs: age * MIN, type: 'new_comment', item: 'ABC-23', title: 'Paginate the search API', text: 'a new comment', read: false }));
    list.push(entry({ ageMs: 90 * MIN, type: 'new_comment', item: 'ABC-12', title: 'Remove the deprecated request dependency', text: 'a new comment', read: false }));
  }
  // The rest of the 30 days, all read: updates to 11 and the autonomous ones (under Updates) to 9.
  const more: [NotifyType, string, string][] = [
    ['new_commits', 'new commits', 'ABC-40'],
    ['ci_passed', 'CI passed', `${API}#33`],
    ['assigned', 'assigned to you', 'ABC-41'],
    ['new_comment', '2 new comments', `${WEB}#30`],
    ['ticket_added', 'new on the board', 'ABC-45'],
    ['closed', 'closed without merging', `${WEB}#29`],
    ['merged', 'merged', `${API}#27`],
  ];
  more.slice(0, tray ? 3 : 7).forEach(([type, text, it], i) => list.push(entry({ ageMs: (2 + i) * day, type, item: it, title: 'Earlier work', text, read: true })));
  for (let i = 0; i < 7; i++) list.push(entry({ ageMs: (2 + i) * day + 2 * HOUR, type: 'autonomous', item: `ABC-${50 + i}`, title: 'Earlier work', text: i % 2 ? 'J.O.B.S committed the change' : 'J.O.B.S answered a question', autonomous: true, read: true }));
  return list;
}

/** "Since you were away", as the design draws it. */
export function demoDigest(entries = demoEntries()): Digest {
  const d = digestOf(entries, DEMO_NOW - (2 * HOUR + 14 * MIN), DEMO_NOW);
  return d ?? { away: '2h 14m', lines: [] };
}
