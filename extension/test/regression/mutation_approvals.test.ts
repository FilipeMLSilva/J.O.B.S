// Mutant-killing tests for autonomy/approvals.ts (mutation/REPORT.md): the optional hooks really are optional, the allow-all
// setting answers push and pull request (and only those), and the record and the wrapped confirm carry guard and subject through.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApprovalPort, type ApprovalAction, type ApprovalMeta } from '../../src/autonomy/approvals';

const req = (action: ApprovalAction, extra: object = {}) => ({ action, title: `t-${action}`, detail: 'd', label: 'Go', ...extra });

test('a port with only the required hooks never throws (no suspended, trace or onAutonomous)', async () => {
  const port = createApprovalPort({ ask: async () => false, autonomous: () => true, allowPushAndPr: () => false });
  assert.deepEqual(await port.request(req('push')), { approved: true, how: 'autonomous' });
  assert.deepEqual(await port.request(req('pr')), { approved: true, how: 'autonomous' });
  assert.deepEqual(await port.request({ ...req('edit'), action: 'pr-merge' as ApprovalAction }), { approved: false, how: 'refused' });
  assert.equal(port.autonomousOn(), true);
});

test('allow-all setting: push and pr are approved without asking, how says so, the trace names the step', async () => {
  const traced: string[] = [];
  const asked: string[] = [];
  const port = createApprovalPort({ ask: async (t) => (asked.push(t), false), autonomous: () => false, allowPushAndPr: () => true, trace: (l) => traced.push(l) });
  assert.deepEqual(await port.request(req('push')), { approved: true, how: 'auto-allowed by setting' });
  assert.deepEqual(await port.request(req('pr')), { approved: true, how: 'auto-allowed by setting' });
  assert.equal(asked.length, 0);
  assert.match(traced[0], /pipeline push auto-allowed by setting/);
  assert.match(traced[1], /pipeline pull request auto-allowed by setting/);
  assert.doesNotMatch(traced[0], /pull request/);
});

test('allow-all setting covers push and pr only: every other action still asks', async () => {
  const asked: string[] = [];
  const port = createApprovalPort({ ask: async (t) => (asked.push(t), false), autonomous: () => false, allowPushAndPr: () => true });
  for (const a of ['edit', 'git-commit', 'review-post', 'jira-write', 'po-handoff'] as ApprovalAction[]) {
    assert.deepEqual(await port.request(req(a)), { approved: false, how: 'asked' });
  }
  assert.equal(asked.length, 5);
});

test('an autonomous record carries the subject only when there is one', async () => {
  const records: Array<Record<string, unknown>> = [];
  const traced: string[] = [];
  const port = createApprovalPort({
    ask: async () => false,
    autonomous: () => true,
    allowPushAndPr: () => false,
    trace: (l) => traced.push(l),
    onAutonomous: (r) => records.push({ ...r }),
    now: () => new Date('2026-01-02T03:04:05.000Z'),
  });
  await port.request(req('edit', { subject: 'ABC-1' }));
  await port.request(req('git-commit'));
  assert.deepEqual(records[0], { at: '2026-01-02T03:04:05.000Z', action: 'edit', title: 't-edit', subject: 'ABC-1' });
  assert.deepEqual(Object.keys(records[1]).sort(), ['action', 'at', 'title']);
  assert.match(traced[0], /edit autonomous \(jobs\.autonomous\) ABC-1: t-edit$/);
  assert.match(traced[1], /git-commit autonomous \(jobs\.autonomous\): t-git-commit$/);
});

test('a refused request is traced with its action name', async () => {
  const traced: string[] = [];
  const port = createApprovalPort({ ask: async () => true, autonomous: () => true, allowPushAndPr: () => true, trace: (l) => traced.push(l) });
  assert.equal((await port.request(req('edit', { action: 'merge' }))).how, 'refused');
  assert.match(traced[0], /^\[jobs-autonomous\] merge refused: /);
});

test('suspended with a reason switches autonomous off; an empty reason still counts as suspended', async () => {
  const port = createApprovalPort({ ask: async () => false, autonomous: () => true, allowPushAndPr: () => false, suspended: () => '' });
  assert.equal(port.autonomousOn(), false);
  assert.deepEqual(await port.request(req('edit')), { approved: false, how: 'asked' });
});

test('ui(): meta guard and subject reach the port as the request; a call without meta goes straight to the inner confirm', async () => {
  const seen: Array<{ guard?: string; subject?: string }> = [];
  const records: Array<{ subject?: string }> = [];
  const port = createApprovalPort({
    ask: async () => (seen.push({ guard: 'asked' }), false),
    autonomous: () => true,
    allowPushAndPr: () => false,
    onAutonomous: (r) => records.push(r),
  });
  const inner = { confirm: async (_t: string, _d: string, _l: string, _m?: ApprovalMeta) => true, extra: 'kept' };
  const ui = port.ui(inner);
  assert.equal(ui.extra, 'kept');
  // A guard on the question: the person is asked, so autonomous mode (on) does not answer it.
  assert.equal(await ui.confirm('t', 'd', 'l', { action: 'push', guard: 'probable secrets' }), false);
  assert.equal(seen.length, 1);
  // A subject: it lands in the autonomous record.
  assert.equal(await ui.confirm('t', 'd', 'l', { action: 'edit', subject: 'ABC-9' }), true);
  assert.equal(records[0].subject, 'ABC-9');
  // No subject: the record has none.
  await ui.confirm('t', 'd', 'l', { action: 'edit' });
  assert.equal('subject' in records[1], false);
  // No meta: the inner confirm decides, the port is not consulted.
  assert.equal(await ui.confirm('t', 'd', 'l'), true);
  assert.equal(records.length, 2);
});

test('allow-all works without a trace hook', async () => {
  const port = createApprovalPort({ ask: async () => false, autonomous: () => false, allowPushAndPr: () => true });
  assert.deepEqual(await port.request(req('push')), { approved: true, how: 'auto-allowed by setting' });
});
