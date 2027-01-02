// The pending-gate registry and the texts built over it. Pure: no git, no vscode.

import '../../testEnv.js';
import { assertWired } from '../../testWired.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { bindLedger } from './gateHub.js';
import { GateRegistry, describeAnswer, gateChatPrompt, parseAnswerInput, pendingGateText, stopCheckPrompt, type GateAnswer } from './gates.js';

const ASK = {
  runId: 'run-ABC-1-x',
  key: 'ABC-1',
  step: 'push' as const,
  title: 'J.O.B.S: push 2 branches to origin (api, web)?',
  message: 'Command: git push -u origin feature/x',
  repos: [
    { repo: 'api', files: ['branch feature/x (commit a1)', 'src/a.ts'] },
    { repo: 'web', files: ['branch feature/x (commit b2)', 'src/b.ts'] },
  ],
};

test('register: each question is a new gate id, listed as pending until it is answered', () => {
  const reg = new GateRegistry(() => 1000);
  const a = reg.register(ASK);
  const b = reg.register({ ...ASK, step: 'pr' });
  assert.notEqual(a.gate.gateId, b.gate.gateId);
  assert.deepEqual(reg.pending().map((g) => g.step), ['push', 'pr']);
  assert.equal(a.gate.openedAt, 1000);
  assert.deepEqual(reg.pendingFor('abc-1').length, 2, 'the ticket key is matched without case');
  assert.deepEqual(reg.pendingFor('ABC-2'), []);
});

test('answer: resolves the gate once and removes it from pending', async () => {
  const reg = new GateRegistry();
  const g = reg.register(ASK);
  const r = reg.answer(ASK.runId, g.gate.gateId, { action: 'approve' });
  assert.equal(r.ok, true);
  assert.deepEqual(await g.answer, { action: 'approve' });
  assert.equal(reg.pending().length, 0);
});

test('the first answer wins: a second answer (the popup after the chat, or the reverse) is refused and told how it was answered', async () => {
  const reg = new GateRegistry();
  const g = reg.register(ASK);
  assert.equal(reg.answer(ASK.runId, g.gate.gateId, { action: 'decline' }, 'the popup').ok, true);
  const late = reg.answer(ASK.runId, g.gate.gateId, { action: 'approve' }, 'the chat');
  assert.equal(late.ok, false);
  if (late.ok) return;
  assert.equal(late.reason, 'answered');
  assert.match(late.message, /already answered \(declined via the popup\)/);
  assert.deepEqual(await g.answer, { action: 'decline' }, 'the first answer stands');
});

test('a gate id that was never asked, and a gate of another run, are stale', () => {
  const reg = new GateRegistry();
  const g = reg.register(ASK);
  const never = reg.answer(ASK.runId, 'g999', { action: 'approve' });
  assert.deepEqual(never.ok ? undefined : never.reason, 'stale');
  const other = reg.answer('run-OTHER', g.gate.gateId, { action: 'approve' });
  assert.deepEqual(other.ok ? undefined : other.reason, 'stale');
  assert.equal(reg.pending().length, 1, 'neither refused answer touched the gate');
});

test('approve-subset: an unknown repo is refused naming the ones the question lists; an empty subset is refused; a listed repo is accepted', () => {
  const reg = new GateRegistry();
  const g = reg.register(ASK);
  const bad = reg.answer(ASK.runId, g.gate.gateId, { action: 'approve-subset', repos: ['api', 'mobile'] });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.reason, 'unknown-repo');
    assert.match(bad.message, /Unknown repo `mobile`.*lists: api, web/);
  }
  const empty = reg.answer(ASK.runId, g.gate.gateId, { action: 'approve-subset', repos: [] });
  assert.deepEqual(empty.ok ? undefined : empty.reason, 'invalid');
  assert.equal(reg.pending().length, 1, 'still pending after the refusals');
  assert.equal(reg.answer(ASK.runId, g.gate.gateId, { action: 'approve-subset', repos: ['api'] }).ok, true);
});

test('revise: needs instructions; a revised gate is closed and the SAME step asked again is a NEW gate id', () => {
  const reg = new GateRegistry();
  const g1 = reg.register(ASK);
  assert.equal(reg.answer(ASK.runId, g1.gate.gateId, { action: 'revise', instructions: '  ' }).ok, false);
  assert.equal(reg.answer(ASK.runId, g1.gate.gateId, { action: 'revise', instructions: 'rename the field' }).ok, true);
  const g2 = reg.register(ASK);
  assert.notEqual(g1.gate.gateId, g2.gate.gateId);
  assert.equal(g2.gate.step, g1.gate.step);
  const stale = reg.answer(ASK.runId, g1.gate.gateId, { action: 'approve' });
  assert.deepEqual(stale.ok ? undefined : stale.reason, 'answered', 'the old gate id cannot answer the new question');
});

test('closeRun: a run that ends closes its own pending gates as declined, and no other run\'s', async () => {
  const reg = new GateRegistry();
  const mine = reg.register(ASK);
  const theirs = reg.register({ ...ASK, runId: 'run-OTHER' });
  assert.equal(reg.closeRun(ASK.runId), 1);
  assert.deepEqual(await mine.answer, { action: 'decline' });
  assert.deepEqual(reg.pending().map((g) => g.gateId), [theirs.gate.gateId]);
});

test('subscribe: open and close events carry the gate and the answer', () => {
  const reg = new GateRegistry();
  const seen: string[] = [];
  const off = reg.subscribe({ onOpen: (g) => seen.push(`open ${g.key} ${g.step}`), onClose: (g, a) => seen.push(`close ${g.key} ${a.action}`) });
  const g = reg.register(ASK);
  reg.answer(ASK.runId, g.gate.gateId, { action: 'approve' });
  off();
  reg.register(ASK);
  assert.deepEqual(seen, ['open ABC-1 push', 'close ABC-1 approve']);
});

test('bindLedger: a pending gate puts the ticket\'s row at Needs you, and its answer (from any side) clears it', () => {
  const reg = new GateRegistry();
  const calls: string[] = [];
  bindLedger(reg, () => ({ gate: (k, kind, text) => void calls.push(`gate ${k} ${kind} ${text.slice(0, 12)}`), clearGate: (k) => void calls.push(`clear ${k}`) }));
  const g = reg.register(ASK);
  assert.deepEqual(calls, ['gate ABC-1 push J.O.B.S: pus'], 'the REAL step id is the ledger gate (the cockpit picks its button label from it)');
  reg.answer(ASK.runId, g.gate.gateId, { action: 'decline' });
  assert.deepEqual(calls.slice(1), ['clear ABC-1']);
  bindLedger(new GateRegistry(), () => undefined); // no ledger yet: a no-op, never a throw
});

test('parseAnswerInput: each action, and what each one needs', () => {
  assert.deepEqual(parseAnswerInput({ action: 'approve' }), { ok: true, answer: { action: 'approve' } });
  assert.deepEqual(parseAnswerInput({ action: 'decline' }), { ok: true, answer: { action: 'decline' } });
  assert.deepEqual(parseAnswerInput({ action: 'approve-subset', repos: ['api', 'api', ' web '] }), { ok: true, answer: { action: 'approve-subset', repos: ['api', 'web'] } });
  assert.equal(parseAnswerInput({ action: 'approve-subset' }).ok, false);
  assert.deepEqual(parseAnswerInput({ action: 'revise', instructions: ' fix it ' }), { ok: true, answer: { action: 'revise', instructions: 'fix it' } });
  assert.equal(parseAnswerInput({ action: 'revise' }).ok, false);
  assert.equal(parseAnswerInput({ action: 'merge' }).ok, false);
  // Proceed anyway is an approval that carries the developer's accountability
  assert.deepEqual(parseAnswerInput({ action: 'proceed' }), { ok: true, answer: { action: 'approve', accountable: true } });
  assert.equal(parseAnswerInput({}).ok, false);
});

test('describeAnswer: the confirmation names the EXACT action', () => {
  const reg = new GateRegistry();
  const g = reg.register(ASK);
  const base = { runId: ASK.runId, gateId: g.gate.gateId };
  assert.equal(describeAnswer(reg, { ...base, action: 'approve-subset', repos: ['api'] }).message, 'J.O.B.S will push only `api`. `web` stays committed on its branch and is not pushed. Allow?');
  assert.match(describeAnswer(reg, { ...base, action: 'approve' }).message, /^J\.O\.B\.S will push `api`, `web`\. Allow\?$/);
  assert.match(describeAnswer(reg, { ...base, action: 'decline' }).message, /^J\.O\.B\.S will not push anything\. Allow\?$/);
  const rev = describeAnswer(reg, { ...base, action: 'revise', instructions: 'rename the field' });
  assert.match(rev.message, /^Revise before push: rename the field\. .*asks this question again\. Allow\?$/);
  assert.match(rev.title, /ABC-1, push/);
  // A question that is not pending still gets a confirmation (it says nothing will happen); an invalid call says so.
  assert.match(describeAnswer(reg, { runId: 'x', gateId: 'g9', action: 'approve' }).message, /not pending, so nothing will happen/);
  assert.match(describeAnswer(reg, { ...base, action: 'approve-subset' }).message, /not valid.*needs repos/);
  assert.match(describeAnswer(undefined, { ...base, action: 'decline' }).message, /Allow\?/);
});

test('pendingGateText and gateChatPrompt: runId, gateId, step, repos, files and the message are there; nothing pending is empty', () => {
  const reg = new GateRegistry();
  assert.equal(pendingGateText(reg.pending()), '');
  const g = reg.register(ASK);
  const text = pendingGateText(reg.pending());
  for (const need of [ASK.runId, g.gate.gateId, 'step: push', 'repos: api, web', 'files in api: branch feature/x (commit a1), src/a.ts', 'files in web:', 'J.O.B.S: push 2 branches', 'git push -u origin feature/x', 'jobs_answerGate'])
    assert.ok(text.includes(need), `missing: ${need}`);
  const prompt = gateChatPrompt(g.gate);
  assert.ok(prompt.includes('ABC-1') && prompt.includes('push step') && prompt.includes(g.gate.gateId) && prompt.includes('jobsHandoffContext'));
});

test('answers are plain values: the answer a waiting run gets is exactly what the chat sent', async () => {
  const reg = new GateRegistry();
  const g = reg.register(ASK);
  const sent: GateAnswer = { action: 'approve-subset', repos: ['web'] };
  reg.answer(ASK.runId, g.gate.gateId, sent);
  assert.deepEqual(await g.answer, sent);
});

import { gateCheckPrompt } from './gates.js';

test('"Check in chat" sends the chat the decision: the candidates, the ids, and to show the options with a recommendation', () => {
  const p = gateCheckPrompt({ key: 'ABC-1', step: 'repo', repos: [{ repo: 'acme/api', files: [] }, { repo: 'acme/web', files: [] }], runId: 'run-1', gateId: 'g2', title: 't' });
  assert.match(p, /which repository to work in \(candidates: acme\/api, acme\/web\)/);
  assert.match(p, /run run-1, gate g2/);
  assert.match(p, /show me the options with your recommendation and why, and wait for my pick; then answer it with jobsAnswerGate/);
});

test('Approve may carry the person\'s notes (instructions); without them it is the plain approve', () => {
  assert.deepEqual(parseAnswerInput({ action: 'approve', instructions: '  only the api repo  ' }), { ok: true, answer: { action: 'approve', notes: 'only the api repo' } });
  assert.deepEqual(parseAnswerInput({ action: 'approve', instructions: '   ' }), { ok: true, answer: { action: 'approve' } });
});

test('The stop sent to the Dev chat says where, why, and asks for a recommendation before anything runs', () => {
  const p = stopCheckPrompt('ABC-9', 'Development', 'The model proposed no edits.');
  assert.match(p, /^The J\.O\.B\.S dev pipeline of ABC-9 stopped at Development and needs a decision: The model proposed no edits\./);
  assert.match(p, /jobsHandoffContext/);
  assert.match(p, /wait for my decision/);
});

// Which answers count as the person's own "Go on, not verified" on the tests question.
const TESTS_ASK = { ...ASK, step: 'tests' as const };

test('B2: a decline on the tests question is marked byPerson only from the cockpit card or the chat; the popup, the end of a run and a replaced question are not the person', () => {
  const cases: [string | undefined, boolean][] = [
    ['the cockpit', true],
    ['the chat', true],
    [undefined, true], // the default via is the chat
    ['the popup', false],
    ['the end of the run', false],
    ['replaced: a re-plan', false],
  ];
  for (const [via, person] of cases) {
    const reg = new GateRegistry(() => 1);
    const g = reg.register(TESTS_ASK);
    const out = via === undefined ? reg.answer(TESTS_ASK.runId, g.gate.gateId, { action: 'decline' }) : reg.answer(TESTS_ASK.runId, g.gate.gateId, { action: 'decline' }, via);
    assert.equal(out.ok, true);
    assert.deepEqual(out.ok && out.answer, person ? { action: 'decline', byPerson: true } : { action: 'decline' }, `via ${via ?? '(default)'}`);
  }
  const reg = new GateRegistry(() => 1);
  const g = reg.register(TESTS_ASK);
  assert.equal(reg.closeRun(TESTS_ASK.runId), 1);
  const late = reg.answer(TESTS_ASK.runId, g.gate.gateId, { action: 'approve' });
  assert.equal(late.ok, false);
});

test('B2: byPerson is only for the tests question: a decline of any other step from the cockpit stays a plain decline', () => {
  const reg = new GateRegistry(() => 1);
  const g = reg.register(ASK);
  const out = reg.answer(ASK.runId, g.gate.gateId, { action: 'decline' }, 'the cockpit');
  assert.deepEqual(out.ok && out.answer, { action: 'decline' });
});

test('B2: PERSON_SURFACES is pinned to the cockpit\'s own via values: gates.ts names them, and the cockpit still answers with exactly those strings (a drift fails here)', () => {
  const gatesSrc = readFileSync(join(__dirname, 'gates.ts'), 'utf8');
  const m = /PERSON_SURFACES[^=]*=\s*new Set\(\[([^\]]*)\]\)/.exec(gatesSrc);
  assert.ok(m, 'PERSON_SURFACES is declared as a Set of string literals');
  const surfaces = [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
  assert.deepEqual(surfaces.sort(), ['the chat', 'the cockpit']);
  const cockpit = readFileSync(join(__dirname, '..', '..', 'cockpit', 'panel.ts'), 'utf8');
  assertWired(cockpit, ['decline', 'the cockpit'], 'the cockpit card\'s decline answers via "the cockpit"');
  const core = readFileSync(join(__dirname, '..', '..', 'lmtools', 'core.ts'), 'utf8');
  assert.match(core, /parsed\.answer, 'the chat'\)/, 'the chat tool answers via "the chat"');
});

test('F1 (B-14): the plan question\'s revise refuses words longer than the planner takes (never cut); a shorter one goes through', () => {
  const reg = new GateRegistry();
  const g = reg.register({ ...ASK, step: 'planning' });
  const long = reg.answer(g.gate.runId, g.gate.gateId, { action: 'revise', instructions: 'x'.repeat(8001) }, 'the cockpit (send back)');
  assert.equal(long.ok, false);
  assert.match(long.ok ? '' : long.message, /^Refused, nothing was sent back: the instructions are 8001 characters/);
  assert.equal(reg.pendingFor('ABC-1').length, 1, 'the question is still open');
  assert.equal(reg.answer(g.gate.runId, g.gate.gateId, { action: 'revise', instructions: 'x'.repeat(8000) }, 'the cockpit (send back)').ok, true);
});
