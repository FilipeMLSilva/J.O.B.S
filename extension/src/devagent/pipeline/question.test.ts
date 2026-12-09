// One shape for every question J.O.B.S puts to the person (question.ts), the answers recorded for RLCD (rlcd/decisionLog.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindDecisionLog, cardDecisionOf, DecisionLog, decisionOf } from '../../rlcd/decisionLog.js';
import { GateRegistry, NO_FURTHER_CHANGE, type AskSpec, type PendingGate } from './gates.js';
import { answerOfPick, ASK_OTHER, ASK_STOP, chosenOf, optionOf, questionOf, wordsPrompt } from './question.js';

const gate = (over: Partial<PendingGate> = {}): PendingGate => ({ gateId: 'g1', runId: 'run-1', key: 'ABC-1', step: 'validation', repos: [{ repo: 'api', files: [] }], title: 'Validate the change?', message: 'The diff', openedAt: 0, ...over });
const ASK: AskSpec = {
  context: 'Two ways to ship it.',
  question: 'Which rollout?',
  options: [
    { id: 'flag', label: 'Behind a flag', does: 'off by default', recommended: true },
    { id: 'all', label: 'To everyone', does: 'on at once' },
  ],
  select: 'one',
  kind: 'decision',
};

test('a pipeline question: context, question and the card\'s options, the approval recommended; the person\'s words open the chat', () => {
  const q = questionOf(gate());
  assert.equal(q.kind, 'validation');
  assert.equal(q.context, 'The diff');
  assert.equal(q.question, 'Validate the change?');
  assert.deepEqual(q.options.map((o) => [o.id, o.label, !!o.recommended, o.answer.kind]), [
    // The step's answers, Stop, then the person's own words
    ['approve', 'Validated: every criterion checked', true, 'gate'],
    // Test manually (a terminal on the worktree, the question stays open) and Proceed anyway (on the developer)
    ['manual', 'Test manually', false, 'manual'],
    ['proceed', 'Proceed anyway, unverified (on you)', false, 'gate'],
    ['rewind', 'Back to Planning', false, 'words'],
    ['decline', 'Stop', false, 'gate'],
    ['revise', 'Send back with instructions', false, 'words'],
  ]);
  const two = questionOf(gate({ step: 'commit-push', repos: [{ repo: 'api', files: [] }, { repo: 'web', files: [] }] }));
  const subset = two.options.find((o) => o.id === 'approve-subset')!;
  assert.deepEqual(subset.items, [{ id: 'api', label: 'api', checked: true }, { id: 'web', label: 'web', checked: true }], 'a checklist of the repos');
  assert.equal(questionOf(gate({ step: 'tests', title: `${NO_FURTHER_CHANGE}.` })).options.find((o) => o.id === 'proof')?.answer.kind, 'proof', 'Verified externally records a proof first');
});

test('a pick on the card is the registry\'s answer; a checklist all ticked is a plain approval, some ticked a subset, none an error', () => {
  const two = questionOf(gate({ step: 'commit-push', repos: [{ repo: 'api', files: [] }, { repo: 'web', files: [] }] }));
  assert.deepEqual(answerOfPick(two, ['approve']), { answer: { action: 'approve' } });
  assert.deepEqual(answerOfPick(two, ['approve-subset'], ['api', 'web']), { answer: { action: 'approve' } });
  assert.deepEqual(answerOfPick(two, ['approve-subset'], ['web', 'nope']), { answer: { action: 'approve-subset', repos: ['web'] } });
  assert.ok('error' in answerOfPick(two, ['approve-subset'], []));
  assert.ok('error' in answerOfPick(two, ['gone']));
  const words = answerOfPick(two, ['revise']);
  assert.ok('then' in words && words.then === 'words', 'the person\'s words are said in the chat');
  const repo = questionOf(gate({ step: 'repo', repos: [{ repo: 'acme/api', files: ['title'] }, { repo: 'acme/web', files: [] }] }));
  assert.deepEqual(repo.options[0]!.items!.map((i) => i.checked), [true, false], 'the repo question starts with the first candidate ticked');
  assert.deepEqual(answerOfPick(repo, ['approve-subset'], ['acme/api', 'acme/web']), { answer: { action: 'approve-subset', repos: ['acme/api', 'acme/web'] } }, 'the repo question is always a choice');
});

test('an agent\'s own question: its options as given, one or many; the chat finds them by label or id', () => {
  const q = questionOf(gate({ step: 'ask', repos: [], ask: ASK }));
  assert.equal(q.question, 'Which rollout?');
  assert.equal(q.context, 'Two ways to ship it.');
  assert.deepEqual(q.options.map((o) => [o.id, !!o.recommended]), [['flag', true], ['all', false], [ASK_STOP, false], [ASK_OTHER, false]], 'Stop and the person\'s own words end every question');
  assert.deepEqual(answerOfPick(q, ['all']), { answer: { action: 'choose', options: ['all'] } });
  assert.deepEqual(answerOfPick(q, [ASK_STOP]), { answer: { action: 'decline', byPerson: true } });
  assert.ok('then' in answerOfPick(q, [ASK_OTHER]));
  assert.ok('error' in answerOfPick(q, ['flag', 'all']), 'one only');
  const many = questionOf(gate({ step: 'ask', repos: [], ask: { ...ASK, select: 'many' } }));
  assert.deepEqual(answerOfPick(many, ['flag', 'all']), { answer: { action: 'choose', options: ['flag', 'all'] } });
  assert.equal(optionOf(q, 'to everyone.')?.id, 'all');
  assert.equal(optionOf(q, 'FLAG')?.id, 'flag');
});

test('the words prompt names the question, its ids and the option, and the call that answers it', () => {
  const g = gate();
  const q = questionOf(g);
  assert.match(wordsPrompt(q, q.options.find((o) => o.id === 'revise')!), /^On the J\.O\.B\.S question "Validate the change\?" \(ABC-1\) I choose "Send back with instructions"\. Pass my words with jobsAnswerGate runId run-1, gateId g1, choice "Send back with instructions", instructions = my words below, then go on\. My words: $/);
  assert.match(wordsPrompt(q, q.options.find((o) => o.id === 'rewind')!), /jobsRewindPipeline ticketKey ABC-1, to planning/);
  const a = questionOf(gate({ step: 'ask', repos: [], ask: ASK }));
  assert.match(wordsPrompt(a, { id: 'x', label: 'Something else', answer: { kind: 'words', then: 'other' } }), /action revise, instructions = my words below/);
});

test('an answer is recorded with the context, question, options, the choice and who made it; a run closing its questions is no decision', () => {
  const g = gate({ openedAt: 1_000 });
  const r = decisionOf(g, { action: 'approve' }, 'the cockpit', 61_000)!;
  assert.deepEqual([r.key, r.step, r.kind, r.question, r.context, r.chosen, r.by, r.tookRecommended, r.waitedMs], ['ABC-1', 'validation', 'validation', 'Validate the change?', 'The diff', ['approve'], 'person', true, 60_000]);
  assert.deepEqual(r.options.map((o) => o.id), ['approve', 'manual', 'proceed', 'rewind', 'decline', 'revise']);
  assert.deepEqual(decisionOf(g, { action: 'revise', instructions: 'rename it' }, 'the chat', 2_000)!.words, 'rename it');
  assert.equal(decisionOf(g, { action: 'decline' }, 'the chat', 2_000)!.tookRecommended, false);
  assert.equal(decisionOf(g, { action: 'approve', auto: 'autonomous' }, 'autonomy', 2_000)!.by, 'autonomy');
  assert.equal(decisionOf(g, { action: 'approve-subset', repos: ['api'] }, 'the agent (your click in the cockpit)', 2_000)!.by, 'agent');
  for (const via of ['the end of the run', 'replaced: going back to Planning', 'Stop on its row']) assert.equal(decisionOf(g, { action: 'decline' }, via, 2_000), undefined, via);
  const ask = decisionOf(gate({ step: 'ask', repos: [], ask: ASK }), { action: 'choose', options: ['all'] }, 'the cockpit', 2_000)!;
  assert.deepEqual([ask.step, ask.question, ask.chosen, ask.tookRecommended], ['ask', 'Which rollout?', ['all'], false]);
  assert.deepEqual(chosenOf(questionOf(gate({ step: 'dispute', repos: [], dispute: { finding: 'f', proposed: 'fix_now', reason: 'r', options: [] } })), { action: 'pick', verdict: 'other', text: 'do x' }), { chosen: ['other'], words: 'do x' });
});

test('the registry writes each decision once to the log on disk; the log reads it back', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'jobs-decisions-')), 'decisions.jsonl');
  const log = new DecisionLog(file);
  const reg = new GateRegistry(() => 5_000);
  const unbind = bindDecisionLog(reg, log, () => 9_000);
  const a = reg.register({ runId: 'r1', step: 'planning', repos: [{ repo: 'api', files: [] }], key: 'ABC-2', title: 'Approve the plan?', message: 'The plan' });
  const b = reg.register({ runId: 'r2', step: 'ask', repos: [], key: 'ABC-2', title: 'Which rollout?', message: 'ctx', ask: ASK });
  reg.answer('r1', a.gate.gateId, { action: 'approve' }, 'the cockpit');
  reg.answer('r2', b.gate.gateId, { action: 'choose', options: ['flag'] }, 'the chat');
  reg.closeRun('r1');
  unbind();
  const read = log.read();
  assert.deepEqual(read.map((r) => [r.step, r.chosen.join(','), r.by, r.waitedMs]), [['planning', 'approve', 'person', 4_000], ['ask', 'flag', 'person', 4_000]]);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2, 'one line each');
});

test('a card\'s own choice (no J.O.B.S question) is recorded too, as card:<state>', () => {
  const r = cardDecisionOf({ key: 'ABC-3', state: 'needs-gate', question: 'Stopped at Checks', options: [{ id: 'run-resume|', label: 'Resume the run', recommended: true }, { id: 'step-confirm|x', label: 'Confirm' }], chosen: ['run-resume|'], now: 0 })!;
  assert.deepEqual([r.step, r.by, r.tookRecommended, r.gateId], ['card:needs-gate', 'person', true, '']);
  assert.equal(cardDecisionOf({ key: 'k', state: 's', question: 'q', options: [], chosen: ['x'], now: 0 }), undefined);
});

test('an agent\'s question takes its options (one or many), the person\'s words, or a decline; nothing else', () => {
  const reg = new GateRegistry();
  const one = reg.register({ runId: 'a1', step: 'ask', repos: [], key: 'ABC-4', title: 'Which rollout?', message: '', ask: ASK });
  assert.match((reg.answer('a1', one.gate.gateId, { action: 'approve' }) as { message: string }).message, /agent's own question/);
  assert.match((reg.answer('a1', one.gate.gateId, { action: 'choose', options: ['nope'] }) as { message: string }).message, /Unknown option `nope`/);
  assert.match((reg.answer('a1', one.gate.gateId, { action: 'choose', options: ['flag', 'all'] }) as { message: string }).message, /ONE option/);
  const ok = reg.answer('a1', one.gate.gateId, { action: 'choose', options: ['all'] }, 'the cockpit');
  assert.ok(ok.ok && ok.answer.action === 'choose' && ok.answer.byPerson === true, 'the person\'s own pick is stamped by the surface');
  const words = reg.register({ runId: 'a2', step: 'ask', repos: [], key: 'ABC-4', title: 'q', message: '', ask: ASK });
  assert.ok(reg.answer('a2', words.gate.gateId, { action: 'revise', instructions: 'neither: ship it to staff first' }).ok);
  const pipe = reg.register({ runId: 'p1', step: 'planning', repos: [{ repo: 'api', files: [] }], key: 'ABC-4', title: 'plan', message: '' });
  assert.match((reg.answer('p1', pipe.gate.gateId, { action: 'choose', options: ['x'] }) as { message: string }).message, /jobsAsk/);
});

test('A window marks its gate ids, so a question of one window is never taken for another\'s (they share the ledger)', () => {
  const a = new GateRegistry(Date.now, 'w1-');
  const b = new GateRegistry(Date.now, 'w2-');
  const ga = a.register({ runId: 'r', step: 'ask', repos: [], key: 'ABC-1', title: 'q', message: '', ask: ASK });
  const gb = b.register({ runId: 'r', step: 'ask', repos: [], key: 'ABC-1', title: 'q', message: '', ask: ASK });
  assert.notEqual(ga.gate.gateId, gb.gate.gateId);
  assert.match(ga.gate.gateId, /^gw1-\d+$/);
  assert.equal(new GateRegistry().register({ runId: 'r', step: 'planning', repos: [], key: 'K-1', title: 't', message: '' }).gate.gateId, 'g1', 'no mark: as before');
});

test('Validation with a checklist is the criteria ticked where the tests proved them; the ticks are the answer, all ticked included', () => {
  const g = gate({ checklist: [{ id: 'ACC-1', label: 'ACC-1: it exists', checked: true }, { id: 'ACC-2', label: 'ACC-2: it works offline', checked: false }] });
  const q = questionOf(g);
  assert.deepEqual(q.options.map((o) => [o.id, o.label, !!o.recommended]), [
    ['approve-subset', 'Validated: the ticked criteria are met', true],
    ['manual', 'Test manually', false],
    ['proceed', 'Proceed anyway, unverified (on you)', false],
    ['rewind', 'Back to Planning', false],
    ['decline', 'Stop', false],
    ['revise', 'Send back with instructions', false],
  ]);
  assert.deepEqual(q.options[0]!.items, [{ id: 'ACC-1', label: 'ACC-1: it exists', checked: true }, { id: 'ACC-2', label: 'ACC-2: it works offline', checked: false }]);
  assert.deepEqual(answerOfPick(q, ['approve-subset'], ['ACC-1', 'ACC-2']), { answer: { action: 'approve-subset', repos: ['ACC-1', 'ACC-2'] } }, 'all ticked is the person validating each one, not a plain yes');
  assert.ok('error' in answerOfPick(q, ['approve-subset'], []));
  // Proceed anyway carries its accountability; Test manually is no answer (the card opens a terminal)
  assert.deepEqual(answerOfPick(q, ['proceed']), { answer: { action: 'approve', accountable: true } });
  assert.equal(chosenOf(q, { action: 'approve', accountable: true }).chosen[0], 'proceed');
  const manual = answerOfPick(q, ['manual']);
  assert.ok('then' in manual && manual.then === 'manual');
});

test('The registry takes the checklist\'s criteria as the ticked items of Validation, and refuses an unknown one', async () => {
  const { GateRegistry } = await import('./gates.js');
  const reg = new GateRegistry(() => 1);
  const open = reg.register({ runId: 'r1', step: 'validation', repos: [{ repo: 'api', files: [] }], key: 'ABC-1', title: 't', message: 'm', checklist: [{ id: 'ACC-1', label: 'ACC-1: a', checked: true }, { id: 'ACC-2', label: 'ACC-2: b', checked: false }] });
  assert.equal(reg.answer('r1', open.gate.gateId, { action: 'approve-subset', repos: ['ACC-9'] }).ok, false);
  assert.equal(reg.answer('r1', open.gate.gateId, { action: 'approve-subset', repos: ['ACC-1', 'ACC-2'] }).ok, true);
});

test('On the card, Test manually opens the terminal (no answer) and Proceed anyway answers through Apply with its accountability', async () => {
  const { choiceOfQuestion } = await import('../../cockpit/choice.js');
  const c = choiceOfQuestion(questionOf(gate()));
  const byLabel = (l: string) => c.options.find((o) => o.label === l)!;
  assert.equal(byLabel('Test manually').act, 'gate-manual');
  assert.equal(byLabel('Proceed anyway, unverified (on you)').act, 'q-apply');
  assert.equal(byLabel('Validated: every criterion checked').act, 'gate-approve');
});
