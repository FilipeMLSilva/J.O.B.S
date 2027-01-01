// One shape for every question J.O.B.S puts to the person (question.ts), the answers recorded for RLCD (rlcd/decisionLog.ts).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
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

test('The registry keeps a checklist answer as criteria, from any surface', () => {
  const reg = new GateRegistry();
  const checklist = [{ id: 'ACC-1', label: 'ACC-1: a', checked: true }, { id: 'ACC-2', label: 'ACC-2: b', checked: false }];
  const one = reg.register({ runId: 'r', step: 'validation', repos: [{ repo: 'api', files: [] }], key: 'ABC-1', title: 'Validate?', message: '', checklist });
  const out = reg.answer('r', one.gate.gateId, { action: 'approve-subset', repos: ['ACC-1', 'ACC-2'] });
  assert.deepEqual(out.ok && out.answer, { action: 'approve-subset', repos: [], criteria: ['ACC-1', 'ACC-2'] });
  const two = reg.register({ runId: 'r', step: 'validation', repos: [{ repo: 'api', files: [] }], key: 'ABC-1', title: 'Validate?', message: '', checklist });
  const bad = reg.answer('r', two.gate.gateId, { action: 'approve-subset', repos: [], criteria: ['ACC-9'] });
  assert.ok(!bad.ok && /Unknown criterion `ACC-9`/.test(bad.message));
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
  // The ticked criteria are `criteria`
  assert.deepEqual(answerOfPick(q, ['approve-subset'], ['ACC-1', 'ACC-2']), { answer: { action: 'approve-subset', repos: [], criteria: ['ACC-1', 'ACC-2'] } }, 'all ticked is the person validating each one, not a plain yes');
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

// ---- A loop question leads with J.O.B.S's proposed send-back; "Verified externally" only where a proof can clear the check
import { approveSuggestedLabel } from './question.js';
import { gateOptions, optionByLabel } from './gateOptions.js';

test('A question with a proposed send-back leads with "Approve re-development" carrying exactly those words, recommended', () => {
  const reg = new GateRegistry();
  const g = reg.register({ runId: 'r1', step: 'tests', repos: [{ repo: 'app', files: [] }], key: 'ABC-1', title: `${NO_FURTHER_CHANGE} for the failing tests check of ABC-1`, message: 'm', suggested: 'Fix the enum casing in the test.' }).gate;
  const q = questionOf(g);
  assert.equal(q.options[0]!.label, 'Approve re-development');
  assert.equal(q.options.filter((o) => o.recommended).length, 1);
  assert.deepEqual(answerOfPick(q, ['revise-suggested']), { answer: { action: 'revise', instructions: 'Fix the enum casing in the test.' } });
  assert.equal(optionOf(q, 'approve re-development')?.id, 'revise-suggested', 'the chat can pass its label');
  assert.equal(approveSuggestedLabel('planning'), 'Approve re-plan');
});

test('"Verified externally" is offered when criteria are not proven, never when a command failed (a proof cannot clear it)', () => {
  const labels = (title: string): string[] => gateOptions('tests', 1, title).map((o) => o.label);
  assert.ok(!labels(`${NO_FURTHER_CHANGE} for the failing tests check of ABC-1`).includes('Verified externally'));
  assert.ok(labels(`${NO_FURTHER_CHANGE} for the failing validation check of ABC-1`).includes('Verified externally'));
  assert.equal(optionByLabel({ step: 'tests', repos: [], title: `${NO_FURTHER_CHANGE} for the failing tests check of ABC-1` }, 'Check again')?.action, 'recheck');
});

// ---- The intent-shift record (person-decisions.json)
import { decisionOfAnswer, intentBlock, keepRefusal, planWithDecisions, readPersonDecisions, recordPersonDecision, watchGatesForDecisions } from './personDecisions.js';
import { planItemsOf } from '../../adhoc/chatPushHost.js';
import { addressGoal } from '../../cockpit/addressPlan.js';
import { addressQuery } from '../../handoff/dispatch.js';

test('The person\'s decisions are kept per ticket (once each) and win over the plan for Self-Review; they are never published (the person: "store it per ticket, don\'t publish it")', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'jobs-decisions-')), 'person-decisions.json');
  assert.equal(recordPersonDecision('abc-1', 'Remove the E2E main workflow: the daily run covers it.', 'note', file, Date.parse('2026-12-11T13:04:00Z')), true);
  assert.equal(recordPersonDecision('ABC-1', 'Remove the E2E main workflow: the daily run covers it.', 'note', file), false, 'the same decision once');
  const got = readPersonDecisions('ABC-1', file);
  assert.deepEqual(got.map((d) => [d.text, d.source]), [['Remove the E2E main workflow: the daily run covers it.', 'note']]);
  assert.match(planWithDecisions('Plan: extend the timeout.', got), /they win[\s\S]*Remove the E2E main workflow[\s\S]*Plan: extend the timeout\./);
  assert.deepEqual(readPersonDecisions('ABC-2', file), []);
});

test('A comment against the person\'s decision is kept and answered with their reason; one against the AI\'s own choice is fixed', () => {
  const decided = [{ text: 'Remove the E2E main workflow: the daily run covers it.', at: Date.parse('2026-12-11T13:04:00Z'), source: 'note' }];
  const block = intentBlock('abc-1', decided);
  assert.match(block, /^The person's own decisions on ABC-1 \(J\.O\.B\.S's private record[\s\S]*\n1\. Remove the E2E main workflow: the daily run covers it\. \(2026-12-11, note\)\n[\s\S]*If no decision covers it, it was the AI's own choice: the comment stands, so fix it/);
  assert.match(intentBlock('ABC-2', []), /No decision of the person is recorded for ABC-2: everything in this change beyond the ticket is the AI's own choice/);
  // the plan tool: "keep" only on a recorded decision of the ticket
  const comment = { item: 'Reviewer: removing the main E2E workflow is out of scope', how: 'reply that the daily run covers it', intent: 'keep', decision: 1 };
  const kept = planItemsOf([comment, { item: 'Reviewer: the new retry helper is not asked for', how: 'remove it', intent: 'fix' }], { key: 'ABC-1', decisions: decided });
  assert.ok(Array.isArray(kept), String(kept));
  assert.equal((kept as { keeps?: number }[])[0]!.keeps, 1);
  assert.match((kept as { how: string }[])[0]!.how, /^Keep it, the person decided it \(decision 1: Remove the E2E main workflow/);
  assert.equal((kept as { keeps?: number }[])[1]!.keeps, undefined);
  assert.match(String(planItemsOf([comment], { key: 'ABC-1', decisions: [] })), /cannot be kept: no decision of the person is recorded for ABC-1[\s\S]*the reviewer's comment stands, fix it/);
  assert.match(String(planItemsOf([{ ...comment, decision: 3 }], { key: 'ABC-1', decisions: decided })), /"decision" is the number of the person's decision that covers it \(1 to 1/);
  assert.match(String(planItemsOf([comment], { decisions: decided })), /needs the ticket \(ticketKey\)/);
  assert.equal(keepRefusal('ABC-1', decided, 1), undefined);
  // the job the Dev chat gets carries the record and the rule; the decisions are never sent as something to post
  const goal = addressGoal({ repo: 'acme/app', number: 4, title: '[ABC-1] - x', headRef: 'feature/ABC-1-x' }, '1. Reply: ...', block);
  assert.match(goal, /The plan I approved:\n1\. Reply: \.\.\.\n\nThe person's own decisions on ABC-1/);
  assert.match(addressQuery('Dev - ABC-1.', goal), /check the intent record below[\s\S]*intent "keep" with the decision's number[\s\S]*Never post the record itself as a list/);
});

test('Answers that decide the work are recorded from every surface; approvals and what autonomy answered are not', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'jobs-decisions-')), 'person-decisions.json');
  const reg = new GateRegistry();
  const ask: AskSpec = { kind: 'decision', context: 'c', question: 'Keep the automatic download?', select: 'one', options: [{ id: 'remove', label: 'Remove it' }, { id: 'keep', label: 'Keep it' }] } as AskSpec;
  const g = reg.register({ runId: 'r1', step: 'ask', repos: [], key: 'ABC-1', title: 't', message: 'm', ask }).gate;
  assert.deepEqual(decisionOfAnswer(g, { action: 'choose', options: ['remove'] }), { text: 'Keep the automatic download? Remove it', source: 'answer' });
  const t = reg.register({ runId: 'r1', step: 'tests', repos: [], key: 'ABC-1', title: 't', message: 'm' }).gate;
  assert.deepEqual(decisionOfAnswer(t, { action: 'revise', instructions: 'just extend the timeout' }), { text: 'tests: just extend the timeout', source: 'send-back' });
  assert.equal(decisionOfAnswer(t, { action: 'approve' }), undefined);
  assert.equal(decisionOfAnswer(t, { action: 'approve', auto: 'autonomous' }), undefined);
  const { setPersonDecisionsFile } = await import('./personDecisions.js');
  setPersonDecisionsFile(file);
  try {
    const stop = watchGatesForDecisions(reg);
    const opened = reg.register({ runId: 'r2', step: 'validation', repos: [], key: 'ABC-3', title: 't', message: 'm' });
    reg.answer('r2', opened.gate.gateId, { action: 'revise', instructions: 'keep the 24 h filter on the client' }, 'the cockpit');
    stop();
    assert.deepEqual(readPersonDecisions('ABC-3').map((d) => d.text), ['validation: keep the 24 h filter on the client']);
  } finally {
    setPersonDecisionsFile(undefined);
  }
});

// ---- The pull request description follows the branch
import { withUpdates } from './prUpdates.js';
import { refreshPrDescription } from './publish.js';
import { markWrite } from '../../provenance/marker.js';

test('A later push adds (then replaces) one updates section in a description J.O.B.S wrote; a person\'s description is never touched', async () => {
  const first = markWrite('## Summary\n\nFix the timeout.\n\n## Decisions made during development\n\n- old\n\nGenerated by J.O.B.S from the verified commit abc on feature/x.', 'ABC-1-abc');
  const once = withUpdates(first, ['b2 Remove the main workflow', 'a1 Fix the timeout'], '2026-12-11 14:19 UTC');
  assert.match(once, /## Updates since the pull request was opened[\s\S]*- b2 Remove the main workflow[\s\S]*Generated by J\.O\.B\.S/);
  // A decisions section an earlier version published is taken out
  assert.doesNotMatch(once, /Decisions made during development|- old \(2026-12-01\)/);
  const twice = withUpdates(once, ['c3 Shard the daily run', 'b2 Remove the main workflow', 'a1 Fix the timeout'], '2026-12-11 17:35 UTC');
  assert.equal(twice.match(/## Updates since/g)?.length, 1);
  assert.match(twice, /- c3 Shard the daily run/);
  const calls: string[][] = [];
  const ports = (body: string) => ({ gh: async (a: string[]) => (calls.push(a), a[1] === 'view' ? { code: 0, stdout: JSON.stringify({ number: 4, url: 'https://ghe.example.test/acme/app/pull/4', body, baseRefName: 'main', state: 'OPEN' }), stderr: '' } : { code: 0, stdout: '', stderr: '' }), git: async () => ({ code: 0, stdout: 'a1 Fix the timeout\n' }), now: () => new Date('2026-12-11T14:00:00Z') });
  assert.match(await refreshPrDescription(ports(first), 'feature/x', 'ABC-1'), /now lists the 1 commit/);
  assert.deepEqual(calls.at(-1)!.slice(0, 3), ['pr', 'edit', '4']);
  calls.length = 0;
  assert.match(await refreshPrDescription(ports('Written by a person.'), 'feature/x', 'ABC-1'), /written by a person/);
  assert.ok(!calls.some((a) => a[1] === 'edit'));
});

test('the decision log keeps no secret a person or a tool put in the words, and is turned over when full', () => {
  const token = `ghp_${'a1B2'.repeat(9)}`;
  const r = decisionOf(gate({ message: `Use ${token} here` }), { action: 'revise', instructions: `the token is ${token}` }, 'the chat', 2_000)!;
  assert.ok(!JSON.stringify(r).includes(token));
  const file = join(mkdtempSync(join(tmpdir(), 'jobs-decisions-')), 'decisions.jsonl');
  const log = new DecisionLog(file, undefined, 1_000);
  for (let i = 0; i < 12; i++) log.append({ ...r, key: `ABC-${i}`, context: 'x'.repeat(300) });
  assert.ok(statSync(file).size < 2_500, 'the file stays small');
  assert.deepEqual(log.read(2).map((x) => x.key), ['ABC-10', 'ABC-11'], 'the newest are read across the turn');
});

test('an agent\'s own option called "Stop" never takes the place of the question\'s Stop', () => {
  const q = questionOf(gate({ step: 'ask', repos: [], ask: { ...ASK, options: [{ id: 'halt-server', label: 'Stop', does: 'stops the server and goes on' }, ...ASK.options] } }));
  assert.equal(optionOf(q, 'stop')?.id, ASK_STOP);
  assert.equal(optionOf(q, 'halt-server')?.id, 'halt-server', 'its id still picks it');
});
