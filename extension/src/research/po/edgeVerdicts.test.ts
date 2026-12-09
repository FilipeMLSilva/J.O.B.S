// research's verdict per edge case, checked
// like a finding; what a finished run puts into a draft by itself; and, for a ticket already in Jira, the PO Research section that carries the same.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRig } from '../../po/create/fakes.js';
import { researchApplied } from '../../po/create/researchApply.js';
import { verifyEdgeVerdicts } from './finalize.js';
import { researchSection } from './researchSection.js';
import { buildPrompt, parseEdgeVerdicts } from './synthesis.js';
import type { Finding, PoTicketText, RunSnapshot } from './types.js';
import type { VerifyEnv } from './verifier.js';

const EDGES = ['A guest signs in during checkout.', 'An item goes off sale.', 'The basket is shared on two devices.'];
const PO: PoTicketText = { key: 'ABC-41', project: 'ABC', title: 'Keep the basket', what: 'Keep the basket for 7 days.', why: 'Orders are lost.', accs: [], edgeCases: EDGES };
const CODE = { kind: 'code' as const, path: 'src/basket.ts', line: 3, quote: 'mergeOnSignIn' };
const venv = {} as VerifyEnv;

test('The model is asked for a verdict per edge case; its answer is read loosely, and an edge case is Settled only on evidence from a real source that checks out', async () => {
  assert.match(buildPrompt(PO, []), /verdict on EVERY edge case[\s\S]*"edgeCases":\[\{"n":<number>/);
  assert.doesNotMatch(buildPrompt({ ...PO, edgeCases: [] }, []), /edgeCases/, 'no edge cases, no question about them');
  const raw = parseEdgeVerdicts(
    JSON.stringify({
      findings: [],
      edgeCases: [
        { n: 1, state: 'settled', why: 'The basket is merged into the account.', evidence: [CODE] },
        { n: 2, state: 'settled', why: 'Off-sale items are removed.', evidence: [{ kind: 'po-text', quote: 'Keep the basket' }] },
        { n: 'x', state: 'settled' },
      ],
    }),
  );
  assert.equal(raw.length, 2, 'a verdict without a number is dropped');
  const checked = (ok: boolean) => async () => (ok ? { ok: true as const } : { ok: false as const, why: 'the quote is not on that line' });
  const out = await verifyEdgeVerdicts(EDGES, raw, venv, checked(true));
  assert.deepEqual(
    out.map((e) => [e.n, e.state, e.place]),
    [
      [1, 'settled', 'src/basket.ts:3'],
      [2, 'inconclusive', undefined],
      [3, 'inconclusive', undefined],
    ],
    'only the ticket\'s own words settle nothing; an edge case the model said nothing about is for a developer',
  );
  assert.equal(out[0]!.why, 'The basket is merged into the account.');
  const failed = await verifyEdgeVerdicts(EDGES, raw, venv, checked(false));
  assert.equal(failed[0]!.state, 'inconclusive', 'a citation that does not check out settles nothing');
});

function snap(over: Partial<RunSnapshot> = {}): RunSnapshot {
  return { ticket: 'Ticket #1', status: 'done', partial: false, looking: [], rows: [], evidence: [], evidenceCount: 0, findings: [], dropped: { unsupported: 0, stale: 0, reasons: [] }, sourcesRead: [], sourcesLine: '', notes: [], modelCalls: { planned: 1, used: 1 }, startedAt: 0, ...over };
}

const finding = (id: string, field: 'edgeCase' | 'acc', text: string, confidence: Finding['confidence'] = 'settled'): Finding => ({ id, kind: 'missing-edge-case', severity: 'should-fix', title: 'Guests on two devices', meaning: 'm', evidence: [CODE], confidence, fix: { field, text }, by: 'model' });

test('A finished run settles a draft by itself: each edge case gets its verdict (never over the person\'s own mark), and the edge cases and criteria it found are added once', () => {
  const rig = createRig();
  const d = rig.service.start('SHOP');
  rig.store.applyPerson(d.id, { type: 'person-typed', section: 'what', text: 'Keep the basket for 7 days.' });
  rig.store.applyPerson(d.id, { type: 'person-typed', section: 'why', text: 'Orders are lost.' });
  rig.store.applyPerson(d.id, { type: 'person-confirmed-intent' });
  rig.store.applyModel(d.id, { type: 'model-proposed-edge-cases', items: EDGES.slice(0, 2).map((text) => ({ text, leaning: 'settled' as const })), mark: true });
  rig.store.applyPerson(d.id, { type: 'person-added-edge', text: EDGES[2]!, state: 'settled' });
  const run = snap({
    edges: [
      { n: 1, text: EDGES[0]!, state: 'inconclusive', why: 'Nothing says what happens.' },
      { n: 2, text: 'An item that was edited since.', state: 'inconclusive', why: 'w' },
      { n: 3, text: EDGES[2]!, state: 'inconclusive', why: 'w' },
    ],
    findings: [finding('f1', 'edgeCase', 'The basket is open on two devices.', 'inconclusive'), finding('f2', 'acc', 'Given a guest signs in, then the basket is kept.'), finding('f3', 'acc', 'Overruled one.')],
  });
  const ev = researchApplied(rig.store.get(d.id), run, (id) => id === 'f3')!;
  rig.store.applyModel(d.id, ev);
  rig.store.applyModel(d.id, ev);
  const after = rig.store.get(d.id)!;
  assert.deepEqual(
    after.edgeCases.map((e) => [e.text, e.state, e.markedBy]),
    [
      [EDGES[0], 'inconclusive', 'research'],
      [EDGES[1], 'settled', 'agent'],
      [EDGES[2], 'settled', undefined],
      ['The basket is open on two devices.', 'inconclusive', 'research'],
    ],
    'the agent\'s mark is reconsidered; an edge case whose text changed and the person\'s own mark stand; a found one is added once',
  );
  assert.equal(after.edgeCases[0]!.why, 'Nothing says what happens.');
  assert.deepEqual(after.accs.map((a) => a.text), ['Given a guest signs in, then the basket is kept.'], 'an overruled finding adds nothing');
  assert.equal(after.what, 'Keep the basket for 7 days.', 'never the intent');
  rig.store.applyPerson(d.id, { type: 'person-marked-edge', index: 0, state: 'settled' });
  assert.equal(rig.store.get(d.id)!.edgeCases[0]!.markedBy, undefined, 'the person\'s click makes the mark theirs');
  assert.equal(researchApplied(rig.store.get(d.id), snap({ status: 'stopped' })), undefined, 'a stopped run applies nothing');
});

test('A ticket already in Jira: the PO Research section carries the verdicts and the proposed edge cases and criteria (the product owner\'s own lines are not rewritten)', () => {
  const s = researchSection({
    findings: [finding('f1', 'edgeCase', 'The basket is open on two devices.')],
    overrules: [],
    edges: [
      { n: 1, text: EDGES[0]!, state: 'settled', why: 'The basket is merged into the account.', place: 'src/basket.ts:3' },
      { n: 2, text: EDGES[1]!, state: 'inconclusive', why: 'Nothing says what happens.' },
    ],
    fixes: true,
  })!;
  assert.match(s, /^## PO Research\n- To settle: Guests on two devices\. Proposed edge case: "The basket is open on two devices\."/);
  assert.match(s, /- Edge case "A guest signs in during checkout\.": settled by research\. The basket is merged into the account\. See src\/basket\.ts:3\./);
  assert.match(s, /- Edge case "An item goes off sale\.": for a developer\. Nothing says what happens\./);
  assert.doesNotMatch(researchSection({ findings: [finding('f1', 'edgeCase', 'x')], overrules: [] })!, /Proposed|Edge case "/, 'a draft\'s section has neither: the draft took them into its own fields');
});
