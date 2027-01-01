import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DoubleCheckResult } from '../acceptance/doubleCheck.js';
import type { ReviewResult } from '../review/engine.js';
import { actOf, NOT_YET, settledOf, type ActPorts } from './act.js';
import { checkFlow } from './file.js';
import { stepDef, STEPS } from './steps.js';
import type { Kind, Value } from './types.js';

const flow = checkFlow({ jobsFlow: 1, id: 'mine', name: 'Mine', steps: { h: { use: 'on.by-hand' }, w: { use: 'get.my-work' } }, links: ['h -> w'] }, stepDef).flow!;
const SAMPLE: Partial<Record<Kind, Value>> = { pr: 'acme/widget#7', ticket: 'ABC-1', text: 'some words', draft: 'a draft', approved: 'approved words', word: 'seen' };

function ports(over: Partial<ActPorts> = {}) {
  const calls: unknown[][] = [];
  const p: ActPorts = {
    reads: { run: async (a, params) => (calls.push(['read', a.id, params]), { text: 'the answer' }) },
    tell: { deliver: async (r, res, run) => (calls.push(['tell', r.id, r.name, r.output.type, res.text, run]), r.output.type === 'report' ? 'C:/reports/x.md' : 'inbox') },
    review: async (t) => (calls.push(['review', t]), { kind: 'draft', body: 'The draft' }),
    ticketOf: async () => 'ABC-9',
    checkTicket: async (key) => ({ key, summary: { label: '2 open questions' }, questionsComment: 'Which shop?\nWhich day?' }) as DoubleCheckResult,
    work: { begin: async (kind, about) => (calls.push(['work', kind, about]), { ok: true }), stands: async () => undefined },
    write: async (def, v, at) => (calls.push(['write', def.id, v, at.step]), { way: 'done' }),
    ...over,
  };
  const act = actOf(p);
  const go = (id: string, v: Record<string, Value> = {}, about: Record<string, Value> = { ticket: 'ABC-1', pr: 'acme/widget#7' }) => act(stepDef(id)!, v, { run: 'r1', step: 's', flow, about });
  return { calls, go };
}

test('every step of the catalogue does something, gives what it says it gives, and ends in a way it has', async () => {
  for (const s of STEPS) {
    if (s.effect === 'start' || s.effect === 'ask' || s.group === 'Decide' || s.id === 'do.flow' || NOT_YET.has(s.id)) continue; // the runner answers a condition and a flow inside a flow
    const { calls, go } = ports();
    const r = await go(s.id, Object.fromEntries(Object.entries(s.in).map(([k, f]) => [k, f.oneOf?.[0] ?? SAMPLE[f.kind] ?? 'x'])));
    assert.equal(r.way, s.ways[0], `${s.id}: ${r.note}`);
    assert.deepEqual(Object.keys(r.given ?? {}), Object.keys(s.out), s.id);
    assert.ok(calls.length || s.id === 'do.check-ticket', `${s.id} called nothing`);
  }
});

test('the values reach the function: words, period, the pull request in its parts, its ticket', async () => {
  const { calls, go } = ports();
  await go('get.docs', { query: 'retry policy' });
  await go('do.review-draft', { pr: 'acme/widget#7' });
  await go('do.review-draft', { pr: 'acme/widget#7', ticket: 'ABC-1' });
  await go('tell.report', { text: 'Hello' });
  assert.deepEqual(calls, [
    ['read', 'docs-search', { query: 'retry policy' }],
    ['review', { repo: 'acme/widget', number: 7, key: 'ABC-9' }],
    ['review', { repo: 'acme/widget', number: 7, key: 'ABC-1' }],
    ['tell', 'mine', 'Mine', 'report', 'Hello', 'r1'],
  ]);
});

test('a refusal is a failure with its reason, never an answer that looks like a result', async () => {
  const refused = await ports({ reads: { run: async () => ({ text: '', refused: 'Only in Dev mode.' }) } }).go('get.my-work');
  assert.deepEqual(refused, { way: 'failed', note: 'Only in Dev mode.' });
  for (const r of [{ kind: 'refused', reason: 'Not your PR.' }, { kind: 'error', message: 'No network.' }, { kind: 'nothing_drafted', status: 'x', message: 'Nothing to say.' }, { kind: 'awaiting_approval', decisionId: 'd' }] as ReviewResult[]) {
    const out = await ports({ review: async () => r }).go('do.review-draft', { pr: 'acme/widget#7' });
    assert.equal(out.way, 'failed', r.kind);
    assert.ok(out.note!.length > 5);
  }
  const none = await ports({ ticketOf: async () => undefined }).go('do.review-draft', { pr: 'acme/widget#7' });
  assert.match(none.note!, /names no ticket/);
});

test('work that goes on by itself begins through its button, on what the run is about; what the button refuses is a failure', async () => {
  const { calls, go } = ports();
  const out = await go('do.fix');
  assert.deepEqual([out.way, out.under, calls], ['done', true, [['work', 'fix', { ticket: 'ABC-1', pr: 'acme/widget#7' }]]]);
  const no = await ports({ work: { begin: async () => ({ ok: false, why: 'its checks passed meanwhile' }), stands: async () => undefined } }).go('do.fix');
  assert.deepEqual(no, { way: 'failed', note: 'It did not begin: its checks passed meanwhile.' });
});

test('how the work stands: it goes on, it is gone, it ended well or not, with what it cost', async () => {
  const at = { since: 1, flow, about: { ticket: 'ABC-1' } };
  const say = (s: Awaited<ReturnType<ActPorts['work']['stands']>>) => settledOf({ work: { begin: async () => ({ ok: true }), stands: async () => s } })(stepDef('do.fix')!, {}, at);
  assert.equal(await say(undefined), undefined);
  assert.equal(await say('gone'), 'gone');
  assert.deepEqual(await say({ over: 'done', credits: 3 }), { way: 'done', credits: 3 });
  assert.deepEqual(await say({ over: 'failed', why: 'The check still fails.' }), { way: 'failed', note: 'The check still fails.' });
});

test('a read that failed is thrown, so the engine tries it again', async () => {
  await assert.rejects(ports({ reads: { run: async () => ({ text: 'timed out', failed: true }) } }).go('get.my-work'), /timed out/);
});

test('the check of a ticket says the verdict first and then the questions', async () => {
  const r = await ports().go('do.check-ticket', { ticket: 'ABC-1' });
  assert.equal(r.given!['text'], 'ABC-1: 2 open questions\n\nWhich shop?\nWhich day?');
});
