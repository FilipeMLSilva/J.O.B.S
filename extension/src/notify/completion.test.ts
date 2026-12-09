// Stage H1: completion toasts and quick-action follow-ups.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CMD_PRS_DISPATCH_REVIEW, CMD_PRS_OPEN } from './actions.js';
import { CMD_RUN_PIPELINE, completionFor, prItemFromUrl } from './completion.js';
import { rig } from './fakes.js';

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

test('a PR URL becomes the Inbox item key', () => {
  assert.equal(prItemFromUrl('https://ghe.example.test/acme/widget-api/pull/14'), 'ghe.example.test/acme/widget-api#14');
  assert.equal(prItemFromUrl('not a url'), undefined);
});

test('verified but not delivered: "development done and verified" with an Open PR action', () => {
  const t = completionFor('abc-101', { kind: 'verified', notDelivered: 'You declined the push.' })!;
  assert.match(t.text, /^ABC-101 development done and verified, not delivered: You declined the push/);
  assert.equal(t.actions![0]!.label, 'Open PR');
  assert.equal(t.actions![0]!.command, CMD_RUN_PIPELINE);
  assert.deepEqual(t.actions![0]!.args, { ticketKey: 'ABC-101', pipeline: true });
  assert.equal(t.tone, 'needs_you');
});

test('delivered: "PR #14 opened", opens the PR viewer, and carries Dispatch Review', () => {
  const t = completionFor('ABC-101', { kind: 'delivered', prUrl: 'https://ghe.example.test/acme/widget-api/pull/14', reused: false })!;
  assert.match(t.text, /^ABC-101 PR #14 opened/);
  assert.equal(t.target!.command, CMD_PRS_OPEN);
  assert.deepEqual(t.target!.args, { repo: 'ghe.example.test/acme/widget-api', number: 14 });
  assert.equal(t.actions![0]!.command, CMD_PRS_DISPATCH_REVIEW);
  assert.equal(t.tone, 'good_news');
});

test('a Setup refusal reads "Setup needs a decision"; other refusals say it did not start', () => {
  assert.match(completionFor('ABC-1', { kind: 'refused', reason: 'The checkout has uncommitted changes.' })!.text, /^Setup needs a decision for ABC-1/);
  assert.match(completionFor('ABC-1', { kind: 'refused', reason: 'Could not read ABC-1: not found' })!.text, /^ABC-1 did not start/);
});

test('every phase that ends waiting on a human raises one; the rest are silent', () => {
  for (const kind of ['verified', 'committed', 'checks_failed', 'uncommitted', 'commit_failed', 'delivery_failed', 'refused', 'delivered']) {
    assert.ok(completionFor('ABC-1', { kind, reason: 'x', detail: 'y', step: 'push', prUrl: 'https://h/o/r/pull/1' }), kind);
  }
  assert.equal(completionFor('ABC-1', { kind: 'not_applied' }), undefined);
  assert.equal(completionFor('ABC-1', { kind: 'already_committed' }), undefined);
});

test('a completion toast reaches the service, with its button, and never needs an answer', async () => {
  const r = rig();
  r.commands.registered.add(CMD_RUN_PIPELINE);
  r.svc.raise(completionFor('ABC-101', { kind: 'verified', notDelivered: 'declined' })!);
  assert.equal(r.toasts.length, 1);
  assert.deepEqual(r.toasts[0]!.buttons.map((b) => b.label), ['Open PR']);
  r.svc.activate(r.toasts[0]!.entryId, 'run');
  await flush();
  assert.equal(r.commands.calls[0]!.command, CMD_RUN_PIPELINE);
  assert.equal(r.toasts.length, 1, 'a re-run has no follow-up toast of its own; its completion toast comes when it ends');
});

test('in autonomous mode the delivered toast still shows, as information', () => {
  const r = rig();
  r.autonomous.on = true;
  r.svc.raise(completionFor('ABC-101', { kind: 'delivered', prUrl: 'https://ghe.example.test/acme/widget-api/pull/14' })!);
  assert.equal(r.toasts.length, 1);
  assert.match(r.toasts[0]!.text, /PR #14 opened/);
});

test('quick action: Dispatch Review returns, then "Review draft ready: approve to post"; autonomous says "Review sent"', async () => {
  for (const autonomous of [false, true]) {
    const r = rig({ autonomousHistoryOnly: false });
    r.autonomous.on = autonomous;
    r.commands.registered.add(CMD_PRS_DISPATCH_REVIEW);
    r.commands.results.set(CMD_PRS_DISPATCH_REVIEW, { status: 'ok', draftReady: !autonomous, posted: autonomous });
    r.svc.raise(completionFor('ABC-101', { kind: 'delivered', prUrl: 'https://ghe.example.test/acme/widget-api/pull/14' })!);
    r.svc.activate(r.toasts[0]!.entryId, 'dispatch-review');
    await flush();
    assert.match(r.toasts[1]!.text, autonomous ? /Review sent for #14/ : /Review draft ready for #14: approve to post/);
  }
});

test('a run that stopped short is run_stopped, a phase at a gate is completion, and a declined push is neither a stop nor silent', () => {
  for (const kind of ['checks_failed', 'uncommitted', 'commit_failed', 'delivery_failed', 'refused']) {
    assert.equal(completionFor('ABC-1', { kind, reason: 'x', detail: 'y', step: 'push' })!.type, 'run_stopped', kind);
  }
  for (const kind of ['verified', 'committed', 'delivered']) assert.equal(completionFor('ABC-1', { kind, prUrl: 'https://h/o/r/pull/1' })!.type, 'completion', kind);
  assert.equal(completionFor('ABC-1', { kind: 'uncommitted', reason: 'You declined the commit.' })!.type, 'completion', 'a decline is the person\'s own answer, not a stop');
});
