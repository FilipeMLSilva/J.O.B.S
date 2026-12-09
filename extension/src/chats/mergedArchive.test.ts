// A reviewed ticket that is merged archives its review chat and says so, once; a ticket with a PR still open, a chat never opened,
// or one already archived is left alone.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MergedReviewArchiver, mergedTickets, type SnapPr } from './mergedArchive.js';

const pr = (n: number, key: string, state: SnapPr['state']): SnapPr => ({ key: `ghe/acme/svc#${n}`, title: `[${key}] Disable ECS Exec`, headRef: `feature/${key}`, state });
const merged = (n: number, key: string) => ({ kind: 'pr' as const, item: `ghe/acme/svc#${n}`, type: 'merged', title: `[${key}] Disable ECS Exec` });

test('a ticket is merged when a PR of it merged and none of its PRs is still open', () => {
  assert.deepEqual(mergedTickets([merged(1, 'ABC-1')], [pr(1, 'ABC-1', 'merged'), pr(2, 'ABC-1', 'open')]), [], 'one PR still open');
  assert.deepEqual(mergedTickets([merged(2, 'ABC-1')], [pr(1, 'ABC-1', 'merged'), pr(2, 'ABC-1', 'merged')]), ['ABC-1']);
  assert.deepEqual(mergedTickets([{ ...merged(3, 'ABC-2'), type: 'closed' }], [pr(3, 'ABC-2', 'closed')]), [], 'closed without a merge is not merged');
  assert.deepEqual(mergedTickets([merged(4, 'ABC-3'), merged(5, 'ABC-3')], [pr(4, 'ABC-3', 'merged'), pr(5, 'ABC-3', 'merged')]), ['ABC-3'], 'once per ticket');
});

function rig(o: { uri?: string; archived?: boolean; canArchive?: boolean; session?: string } = {}) {
  const seen = { archived: [] as string[], closed: [] as string[], notes: [] as { key: string; chat: string; archived: boolean }[] };
  const a = new MergedReviewArchiver({
    chatTitle: (k) => `Review - ${k}`,
    chatUri: (t) => (t === 'Review - ABC-1' ? (o.uri ?? 'vscode-chat://1') : undefined),
    sessionUri: (k, t) => (o.session && k === 'ABC-1' && t === 'Review - ABC-1' ? o.session : undefined),
    archived: async () => o.archived,
    archive: async (u) => (seen.archived.push(u), o.canArchive ?? true),
    closeReview: (k) => void seen.closed.push(k),
    notify: (n) => void seen.notes.push(n),
    trace: () => undefined,
  });
  return { a, seen };
}

test('the merged ticket\'s review chat is archived, its review closed, and one notification says the task was merged; never twice', async () => {
  const r = rig();
  const prs = [pr(1, 'ABC-1', 'merged')];
  assert.deepEqual(await r.a.onEvents([merged(1, 'ABC-1')], prs), ['ABC-1']);
  assert.deepEqual(r.seen.archived, ['vscode-chat://1']);
  assert.deepEqual(r.seen.closed, ['ABC-1']);
  assert.deepEqual(r.seen.notes, [{ key: 'ABC-1', chat: 'Review - ABC-1', archived: true }]);
  await r.a.onEvents([merged(1, 'ABC-1')], prs);
  assert.equal(r.seen.notes.length, 1, 'never twice');
});

test('no review chat, or one already archived: nothing happens; VS Code refusing the archive still tells the person', async () => {
  const none = rig();
  assert.deepEqual(await none.a.onEvents([merged(9, 'ABC-2')], [pr(9, 'ABC-2', 'merged')]), []);
  assert.equal(none.seen.notes.length, 0);
  const already = rig({ archived: true });
  await already.a.onEvents([merged(1, 'ABC-1')], [pr(1, 'ABC-1', 'merged')]);
  assert.deepEqual([already.seen.archived, already.seen.notes], [[], []]);
  const refused = rig({ canArchive: false });
  assert.deepEqual(await refused.a.onEvents([merged(1, 'ABC-1')], [pr(1, 'ABC-1', 'merged')]), []);
  assert.deepEqual(refused.seen.notes, [{ key: 'ABC-1', chat: 'Review - ABC-1', archived: false }]);
});

test('The session recorded on the review handoff is archived first; the title\'s link is the fallback', async () => {
  const r = rig({ session: 'vscode-chat-session://local/h1' });
  await r.a.onEvents([merged(1, 'ABC-1')], [pr(1, 'ABC-1', 'merged')]);
  assert.deepEqual(r.seen.archived, ['vscode-chat-session://local/h1']);
  const fallback = rig();
  await fallback.a.onEvents([merged(1, 'ABC-1')], [pr(1, 'ABC-1', 'merged')]);
  assert.deepEqual(fallback.seen.archived, ['vscode-chat://1']);
});
