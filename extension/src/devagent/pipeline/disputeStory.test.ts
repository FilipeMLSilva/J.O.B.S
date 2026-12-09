// The follow-up story goes through the ONE Jira writer (JiraPoWriter.apply, a `createTicket` op with the person's consent text). Scripted writer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PoConsent, PoWriteOp, PoWriteOutcome, PoWriter } from '../../po/actions/types.js';
import { createStoryWriter } from './disputeStory.js';
import { draftStory } from './disputePerson.js';

const draft = draftStory({ key: 'ABC-12', finding: { severity: 'minor', file: 'src/a.ts', line: 3, problem: 'p', fix: 'f' }, answer: 'a', cited: [], criteria: [] });
const writerOf = (out: PoWriteOutcome | Error): { w: PoWriter; calls: { op: PoWriteOp; consent: PoConsent }[] } => {
  const calls: { op: PoWriteOp; consent: PoConsent }[] = [];
  return { calls, w: { apply: async (op, consent) => { calls.push({ op, consent }); if (out instanceof Error) throw out; return out; } } };
};

test('B6 M4: one createTicket op, a Story in the ticket\'s project, with the consent text the person was shown', { timeout: 10_000 }, async () => {
  const { w, calls } = writerOf({ kind: 'written', summary: 'created ABC-99', createdKey: 'ABC-99' });
  const out = await createStoryWriter(() => w)(draft, { via: 'panel-click', text: draft.consentText });
  assert.deepEqual(out, { ok: true, key: 'ABC-99', summary: 'created ABC-99' });
  assert.equal(calls.length, 1);
  const op = calls[0]!.op as Extract<PoWriteOp, { kind: 'createTicket' }>;
  assert.deepEqual([op.kind, op.project, op.issueType, op.summary], ['createTicket', 'ABC', 'Story', draft.summary]);
  assert.equal(op.description, draft.description);
  assert.deepEqual(calls[0]!.consent, { via: 'panel-click', text: draft.consentText });
});

test('B6 M4: a refusal (Dev mode, kill switch, no consent), a failure, a throw and no writer are each "not created", with the reason', { timeout: 10_000 }, async () => {
  const c = { via: 'panel-click' as const, text: draft.consentText };
  assert.deepEqual(await createStoryWriter(() => writerOf({ kind: 'refused', reason: 'J.O.B.S is in Dev mode' }).w)(draft, c), { ok: false, reason: 'J.O.B.S is in Dev mode' });
  assert.deepEqual(await createStoryWriter(() => writerOf({ kind: 'failed', message: 'Jira said 500' }).w)(draft, c), { ok: false, reason: 'Jira said 500' });
  assert.deepEqual(await createStoryWriter(() => writerOf(new Error('boom')).w)(draft, c), { ok: false, reason: 'boom' });
  const none = await createStoryWriter(() => undefined)(draft, c);
  assert.ok(!none.ok && /not ready/.test(none.reason));
  // a ticket key that names no project: nothing is written
  const odd = { ...draft, ticket: 'adhoc' };
  const { w, calls } = writerOf({ kind: 'written', summary: 'x' });
  const r = await createStoryWriter(() => w)(odd, c);
  assert.ok(!r.ok);
  assert.equal(calls.length, 0);
});
