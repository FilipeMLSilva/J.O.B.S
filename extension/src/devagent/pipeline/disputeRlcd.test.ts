// The RLCD resolver in the dispute chain. It asks the sidecar for `review-dispute`; "ask" is undecided; a calibrated reversible verdict is decided;
// a follow-up story is NEVER decided without the person. Scripted sidecar, never a real model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRlcdResolver } from './disputeRlcd.js';
import { createDisputeChain, type DisputeCase } from './disputes.js';

const c: DisputeCase = { key: 'ABC-1', finding: { severity: 'blocking', file: 'src/a.ts', line: 3, problem: 'p', fix: 'f' }, answer: 'a', cited: [], criteria: [], rounds: 3, reach: 2 };

function scripted(reply: unknown, enabled = true) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const r = createRlcdResolver({
    sidecar: {
      request: async <T>(method: string, params: unknown): Promise<T> => {
        calls.push({ method, params: params as Record<string, unknown> });
        if (reply instanceof Error) throw reply;
        return reply as T;
      },
    },
    storagePath: 'S',
    enabled: () => enabled,
  });
  return { r, calls };
}

test('M3: it asks the sidecar for review-dispute with the typed features and every option scored', { timeout: 10_000 }, async () => {
  const { r, calls } = scripted({ verdict: 'ask', reason: 'not_enough_data' });
  await r.decide(c);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'rlcd/decide');
  const p = calls[0]!.params as { kind: string; features: Record<string, string>; options: { label: string; confidence: number; action?: string }[]; enabled: boolean; storagePath: string };
  assert.equal(p.kind, 'review-dispute');
  assert.deepEqual(p.features, { severity: 'blocking', reach: '2', test_fails: 'no', fix_size: 'small', rounds: '3', cites_criterion: 'no', decision_kind: 'review-dispute' });
  assert.deepEqual(p.options.map((o) => o.label), ['fix_now', 'follow_up', 'disregard']);
  assert.ok(p.options.every((o) => typeof o.confidence === 'number'));
  assert.equal(p.options[1]!.action, 'create_story');
  assert.equal(p.storagePath, 'S');
  assert.equal(p.enabled, true);
  // the finding's text never goes to the sidecar as a feature
  assert.ok(!JSON.stringify(p.features).includes('"p"'));
});

test('M3: "ask" (inert, uncalibrated) is undecided, and so are an error and a switched-off setting', { timeout: 10_000 }, async () => {
  assert.equal((await scripted({ verdict: 'ask', reason: 'not_enough_data' }).r.decide(c)).decision, 'undecided');
  assert.equal((await scripted(new Error('sidecar down')).r.decide(c)).decision, 'undecided');
  const off = scripted({ verdict: 'act', optionIndex: 1 }, false);
  assert.equal((await off.r.decide(c)).decision, 'undecided');
  assert.equal(off.calls.length, 0, 'switched off: the sidecar is not even asked');
});

test('M3: a calibrated Fix now goes back to the writer (reviewer) and a calibrated Disregard drops the finding (writer), with RLCD named in the reason', { timeout: 10_000 }, async () => {
  const fix = await scripted({ verdict: 'act', optionIndex: 1, probability: 0.97, threshold: 0.9 }).r.decide(c);
  assert.equal(fix.decision, 'reviewer');
  assert.match(fix.reason ?? '', /RLCD.*Fix now/);
  const dis = await scripted({ verdict: 'act', optionIndex: 3, probability: 0.97, threshold: 0.9 }).r.decide(c);
  assert.equal(dis.decision, 'writer');
  assert.match(dis.reason ?? '', /RLCD.*Disregard/);
});

test('M3: a follow-up story is never decided by RLCD, whatever the sidecar says', { timeout: 10_000 }, async () => {
  assert.equal((await scripted({ verdict: 'act', optionIndex: 2, probability: 0.99, threshold: 0.9 }).r.decide(c)).decision, 'undecided');
  // an unknown index is not trusted either
  assert.equal((await scripted({ verdict: 'act', optionIndex: 9 }).r.decide(c)).decision, 'undecided');
  assert.equal((await scripted({ verdict: 'act' }).r.decide(c)).decision, 'undecided');
});

test('M3: in the chain RLCD speaks first; undecided goes on to the Planner stub and then the person', { timeout: 10_000 }, async () => {
  const out = await createDisputeChain({ rlcd: scripted({ verdict: 'ask' }).r })(c);
  assert.deepEqual(out, { decision: 'person', tried: ['rlcd', 'planner'] });
  const decided = await createDisputeChain({ rlcd: scripted({ verdict: 'act', optionIndex: 1 }).r })(c);
  assert.ok(decided.decision === 'reviewer' && decided.by === 'rlcd');
});
