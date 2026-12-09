// Found by the real-window E2E (scripts/e2e-vscode.mjs): Dispatch Review drafted the review, and the follow-up toast then said
// "Dispatch Review did not finish: draft_ready." The PR actions answer `status: 'draft_ready'` (or 'posted') on success, but the
// toast service only accepted 'ok' and 'done'. The unit tests faked the answer with 'ok', so they never saw the real shape.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CMD_PRS_DISPATCH_REVIEW, CMD_PRS_RECHECK, reviewDoneNotice } from '../../src/notify/actions';
import { ev, rig } from '../../src/notify/fakes';

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

test('the real answer of a drafted review, status draft_ready, raises "draft ready", not "did not finish"', async () => {
  const r = rig();
  r.commands.registered.add(CMD_PRS_DISPATCH_REVIEW);
  r.commands.results.set(CMD_PRS_DISPATCH_REVIEW, { status: 'draft_ready', draftReady: true });
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  r.svc.activate(r.toasts[0]!.entryId, 'dispatch-review');
  await flush();
  assert.match(r.toasts[1]!.text, /Review draft ready for #12: approve to post/);
  assert.doesNotMatch(r.toasts[1]!.text, /did not finish/);
});

test('status posted is a success too (autonomous mode)', async () => {
  const r = rig({ autonomousHistoryOnly: false });
  r.autonomous.on = true;
  r.commands.registered.add(CMD_PRS_DISPATCH_REVIEW);
  r.commands.results.set(CMD_PRS_DISPATCH_REVIEW, { status: 'posted', posted: true });
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  r.svc.activate(r.toasts[0]!.entryId, 'dispatch-review');
  await flush();
  assert.match(r.toasts[1]!.text, /Review sent for #12/);
});

test('a failure says why, from the `message` the PR actions give as well as `detail`', async () => {
  const r = rig({ updatesTrayOnly: false });
  r.commands.registered.add(CMD_PRS_RECHECK);
  r.commands.results.set(CMD_PRS_RECHECK, { status: 'error', message: 'gh said no' });
  r.svc.ingest([ev('comment_addressed', { tone: 'needs_you' })]);
  r.svc.activate(r.toasts[0]!.entryId, 'recheck');
  await flush();
  assert.match(r.toasts[1]!.text, /did not finish: gh said no/);
});

// Dispatch Review answers `background` (the in-depth review STARTED): no "did not finish" and no premature "ready"; the review's own completion reports.
test('status background (the in-depth review started) raises no follow-up: no "did not finish", no premature success', async () => {
  const r = rig();
  r.commands.registered.add(CMD_PRS_DISPATCH_REVIEW);
  r.commands.results.set(CMD_PRS_DISPATCH_REVIEW, { status: 'background', key: 'ABC-101', prs: ['acme/widget-api#12'], message: 'J.O.B.S reviews ABC-101 in depth in the background.' });
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  r.svc.activate(r.toasts[0]!.entryId, 'dispatch-review');
  await flush();
  assert.equal(r.toasts.length, 1, 'only the request toast: nothing about the started review');
});

test('the finished background review raises its own notice: draft ready, on the ticket; autonomous mode raises none (its post says it was sent)', () => {
  const n = reviewDoneNotice('ABC-101', { automatic: false, keyless: false });
  assert.match(n!.text, /Review draft ready for ABC-101/);
  assert.equal(n!.tone, 'needs_you');
  assert.ok(n!.target, 'a ticket review opens the ticket');
  assert.equal(reviewDoneNotice('PR-12', { automatic: false, keyless: true })!.target, undefined, 'a keyless PR review has no ticket to open');
  assert.equal(reviewDoneNotice('ABC-101', { automatic: true, keyless: false }), undefined);
});
