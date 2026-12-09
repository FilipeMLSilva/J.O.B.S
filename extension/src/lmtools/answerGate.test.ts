// The `jobs_answerGate` tool. The agent maps the person's words onto it; the tool resolves a pending gate, and its confirmation names
// the exact action. Fake host, no vscode, no sidecar process.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setGateRegistry } from '../devagent/pipeline/gateHub.js';
import { GateRegistry, type GateAnswer } from '../devagent/pipeline/gates.js';
import { askOptionsOf, CHAT_TITLE_INPUT, invokeGuarded, LM_TOOLS, PRESENT_INPUT, type AskRequest, type LmToolDeps } from './core.js';

const tool = LM_TOOLS.find((t) => t.name === 'jobs_answerGate')!;

function deps(registry: GateRegistry, mode = 'dev'): LmToolDeps {
  return {
    sidecar: {
      async request<T>(method: string): Promise<T> {
        if (method === 'control/status') return { stopped: false } as T;
        if (method === 'mode/get') return { mode } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    degraded: () => ({ refusalFor: () => undefined }),
    storagePath: '/s',
    workspaceRoot: () => '/w',
    reviewDraft: async () => ({ kind: 'error', message: 'x' }),
    inboxRefresh: async () => {
      throw new Error('no');
    },
    gates: registry,
    trace: () => undefined,
  };
}

function open(step: 'push' | 'git-commit' | 'pr' | 'docs-commit' = 'push') {
  const registry = new GateRegistry();
  setGateRegistry(registry);
  const g = registry.register({
    runId: 'run-ABC-1-x',
    key: 'ABC-1',
    step,
    title: `J.O.B.S: ${step} both?`,
    message: 'm',
    repos: [{ repo: 'api', files: ['a'] }, { repo: 'web', files: ['b'] }],
  });
  return { registry, g, input: (more: Record<string, unknown>) => ({ runId: 'run-ABC-1-x', gateId: g.gate.gateId, ...more }) };
}

// The card shows when the call cannot be read; a valid answer the person gave in the chat is not confirmed again (prepareConfirm.ts), and `choice` (the option's label) may stand for `action`
test('the tool is registered in any mode, costs no model call, and has a confirmation for what it cannot read', async () => {
  assert.equal(tool.mode, 'any');
  assert.equal(tool.costsModelCall, false);
  assert.ok(tool.confirmation, 'prepareInvocation has a confirmation');
  const { input } = open();
  for (const bad of [{}, { action: 'merge' }, { action: 'approve-subset' }, { runId: 'x', gateId: 'g99', action: 'approve' }]) {
    const c = tool.confirmation!({ ...input({}), ...bad });
    assert.ok(c.title.length > 0 && c.message.length > 0 && /Allow\?/.test(c.message), `confirms even for ${JSON.stringify(bad)}`);
  }
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { languageModelTools: { name: string; inputSchema: { required: string[]; properties: { action: { enum: string[] } } } }[] } };
  const decl = pkg.contributes.languageModelTools.find((t) => t.name === 'jobs_answerGate')!;
  assert.deepEqual(decl.inputSchema.required, ['runId', 'gateId']);
  assert.deepEqual(decl.inputSchema.properties.action.enum, ['approve', 'approve-subset', 'decline', 'revise', 'recheck', 'choose']);
});

test('the confirmation names the EXACT action', () => {
  const { input } = open('push');
  assert.equal(tool.confirmation!(input({ action: 'approve-subset', repos: ['api'] })).message, 'J.O.B.S will push only `api`. `web` stays committed on its branch and is not pushed. Allow?');
  assert.equal(tool.confirmation!(input({ action: 'approve' })).message, 'J.O.B.S will push `api`, `web`. Allow?');
  assert.equal(tool.confirmation!(input({ action: 'decline' })).message, 'J.O.B.S will not push anything. Allow?');
  assert.match(tool.confirmation!(input({ action: 'revise', instructions: 'rename the field' })).message, /^Revise before push: rename the field\./);
  const c = open('git-commit');
  assert.match(tool.confirmation!(c.input({ action: 'approve-subset', repos: ['web'] })).message, /^J\.O\.B\.S will commit only `web`\./);
});

test('each action resolves the gate with exactly that answer, and says what happens next', async () => {
  const cases: [Record<string, unknown>, GateAnswer, RegExp][] = [
    [{ action: 'approve' }, { action: 'approve' }, /^Approved the push for api, web/],
    [{ action: 'decline' }, { action: 'decline' }, /^Declined the push/],
    [{ action: 'approve-subset', repos: ['api'] }, { action: 'approve-subset', repos: ['api'] }, /^Approved the push for api only\. The other repos are left as they are/],
    [{ action: 'revise', instructions: 'use the shared helper' }, { action: 'revise', instructions: 'use the shared helper' }, /^Sent back before the push.*asks the push question again.*new gateId/],
  ];
  for (const [input, want, text] of cases) {
    const o = open('push');
    const out = await invokeGuarded(tool, o.input(input), deps(o.registry));
    assert.match(out, text, JSON.stringify(input));
    assert.deepEqual(await o.g.answer, want);
    assert.equal(o.registry.pending().length, 0);
  }
});

test('an unknown repo is refused, naming the repos the question lists, and the gate stays pending', async () => {
  const o = open();
  const out = await invokeGuarded(tool, o.input({ action: 'approve-subset', repos: ['mobile'] }), deps(o.registry));
  assert.match(out, /^Not answered: Unknown repo `mobile`.*lists: api, web/);
  assert.equal(o.registry.pending().length, 1);
});

test('a stale gate id, a gate of another run, and a second answer are refused', async () => {
  const o = open();
  assert.match(await invokeGuarded(tool, { runId: 'run-ABC-1-x', gateId: 'g404', action: 'approve' }, deps(o.registry)), /^Not answered: Gate g404 is not pending/);
  assert.match(await invokeGuarded(tool, { runId: 'run-OTHER', gateId: o.g.gate.gateId, action: 'approve' }, deps(o.registry)), /^Not answered: .*belongs to another run/);
  assert.match(await invokeGuarded(tool, o.input({ action: 'decline' }), deps(o.registry)), /^Declined the push/);
  assert.match(await invokeGuarded(tool, o.input({ action: 'approve' }), deps(o.registry)), /^Not answered: That question was already answered \(declined via the chat\)/);
  assert.deepEqual(await o.g.answer, { action: 'decline' }, 'the first answer stands');
});

test('missing or invalid input answers nothing', async () => {
  const o = open();
  assert.match(await invokeGuarded(tool, { action: 'approve' }, deps(o.registry)), /Needs runId and gateId/);
  assert.match(await invokeGuarded(tool, o.input({ action: 'approve-subset' }), deps(o.registry)), /^Not answered: approve-subset needs repos/);
  assert.match(await invokeGuarded(tool, o.input({ action: 'revise' }), deps(o.registry)), /^Not answered: revise needs instructions/);
  assert.match(await invokeGuarded(tool, o.input({ action: 'merge' }), deps(o.registry)), /^Not answered: action must be one of/);
  assert.equal(o.registry.pending().length, 1, 'none of them touched the gate');
});

test('Any mode answers (a PO chat answers its own jobsAsk questions with it); a Dev mode chat answers a pipeline gate', async () => {
  const o = open();
  assert.match(await invokeGuarded(tool, o.input({ action: 'approve' }), deps(o.registry, 'dev')), /^Approved/);
  assert.equal(o.registry.pending().length, 0);
});

test('In PO mode jobsAnswerGate answers only the questions this chat asked itself: a Dev pipeline gate, or another chat\'s question, is refused and stays open', async () => {
  const o = open();
  const po = deps(o.registry, 'po');
  assert.match(await invokeGuarded(tool, { ...o.input({ action: 'approve' }), [CHAT_TITLE_INPUT]: 'PO - ABC-9' }, po), /^Not answered: in PO mode this tool answers only the questions this chat asked itself.*Dev pipeline question/);
  assert.equal(o.registry.pending().length, 1, 'the Dev gate is still open');
  const ask = { context: 'c', question: 'Proceed?', options: [{ id: 'y', label: 'Yes', does: 'd' }, { id: 'n', label: 'No', does: 'd' }], select: 'one' as const, kind: 'decision' as const, chat: 'PO - ABC-1' };
  const mine = o.registry.register({ runId: 'ask-9', step: 'ask', repos: [], key: 'ABC-1', title: 'Proceed?', message: 'c', ask });
  assert.match(await invokeGuarded(tool, { runId: 'ask-9', gateId: mine.gate.gateId, choice: 'Yes', [CHAT_TITLE_INPUT]: 'PO - ABC-2' }, po), /^Not answered: in PO mode.*another chat/);
  assert.match(await invokeGuarded(tool, { runId: 'ask-9', gateId: mine.gate.gateId, choice: 'Yes', [CHAT_TITLE_INPUT]: 'PO - ABC-1' }, po), /The person answered "Proceed\?"/);
});

test('A yes to a POST question is refused from a chat nobody has open and the question stays open; a decline or send-back is taken; a chat the person has open may answer', async () => {
  const registry = new GateRegistry();
  setGateRegistry(registry);
  const vias: string[] = [];
  registry.subscribe({ onClose: (_g, _a, via) => void vias.push(via ?? '') });
  const ask = { context: 'the comment', question: 'Post the refinement on ABC-1?', options: [{ id: 'post', label: 'Post it', does: 'posts it', recommended: true }, { id: 'skip', label: 'Do not post it', does: 'no' }, { id: 'change', label: 'Change it', does: 'back' }], select: 'one' as const, kind: 'decision' as const, purpose: 'refine-post' as const };
  const q = () => registry.register({ runId: `ask-${Math.random()}`, step: 'ask', repos: [], key: 'ABC-1', title: 'Post?', message: 'c', ask });
  const bg = q();
  const d = deps(registry);
  assert.match(await invokeGuarded(tool, { runId: bg.gate.runId, gateId: bg.gate.gateId, choice: 'Post it' }, d), /^Not answered: only the person can say yes to this/);
  assert.match(await invokeGuarded(tool, { runId: bg.gate.runId, gateId: bg.gate.gateId, options: ['post'], [PRESENT_INPUT]: false }, d), /^Not answered: only the person/);
  assert.equal(registry.pending().length, 1, 'the question stays open on the card');
  assert.match(await invokeGuarded(tool, { runId: bg.gate.runId, gateId: bg.gate.gateId, choice: 'Change it' }, d), /wants it changed before it is posted/);
  assert.equal(vias[0], 'the agent (background chat)', 'recorded as the agent, not as the person');
  const bg2 = q();
  assert.match(await invokeGuarded(tool, { runId: bg2.gate.runId, gateId: bg2.gate.gateId, action: 'decline' }, d), /chose not to post it/);
  const present = q();
  assert.match(await invokeGuarded(tool, { runId: present.gate.runId, gateId: present.gate.gateId, choice: 'Post it', [PRESENT_INPUT]: true }, d), /chose to post it \(the chat\)/);
  setGateRegistry(undefined as never);
});

test('A live-action gate is answered like the others, names the action, and never follows a pipeline run', async () => {
  const registry = new GateRegistry();
  setGateRegistry(registry);
  const raise = () => registry.register({ runId: 'live-abc', key: 'ABC-1', step: 'live', title: 'AWS action needs you: aws s3 rb s3://old', message: 'm', repos: [{ repo: 'AWS', files: [] }] }).gate;
  let followed = 0;
  const d = { ...deps(registry), followPipeline: async () => (followed++, 'next') };
  const a = raise();
  assert.match(tool.confirmation!({ runId: 'live-abc', gateId: a.gateId, action: 'decline' }).message, /will not take this action: AWS action needs you: aws s3 rb s3:\/\/old/);
  assert.match(await invokeGuarded(tool, { runId: 'live-abc', gateId: a.gateId, action: 'approve' }, d), /^Approved: AWS action needs you: aws s3 rb s3:\/\/old\. Call the same tool again with the SAME input now/);
  const b = raise();
  assert.match(await invokeGuarded(tool, { runId: 'live-abc', gateId: b.gateId, action: 'revise', instructions: 'keep the bucket' }, d), /wants it changed: keep the bucket/);
  const c = raise();
  assert.match(await invokeGuarded(tool, { runId: 'live-abc', gateId: c.gateId, action: 'decline' }, d), /^Refused: AWS action needs you/);
  assert.equal(followed, 0);
  setGateRegistry(undefined);
});

test('The label the person picked is the answer; J.O.B.S maps it, whatever action the chat guessed', async () => {
  const registry = new GateRegistry(() => 1);
  setGateRegistry(registry);
  const ask = () => registry.register({ runId: 'r1', step: 'tests', repos: [{ repo: 'api', files: [] }], key: 'ABC-1', title: 'The writer says there is nothing more to change for the failing validation check of ABC-1', message: 'ACC-2 is not met: x' });
  const one = ask();
  await invokeGuarded(tool, { runId: 'r1', gateId: one.gate.gateId, choice: 'Go on, not verified', action: 'decline' }, deps(registry));
  assert.equal((await one.answer).action, 'approve');
  const two = ask();
  await invokeGuarded(tool, { runId: 'r1', gateId: two.gate.gateId, choice: 'check again' }, deps(registry));
  assert.equal((await two.answer).action, 'recheck');
  const three = ask();
  assert.match(await invokeGuarded(tool, { runId: 'r1', gateId: three.gate.gateId, choice: 'Run the tests again' }, deps(registry)), /is not an option of this question\. Its options: "Verified externally", "Check again"/);
  assert.match(await invokeGuarded(tool, { runId: 'r1', gateId: three.gate.gateId, choice: 'Send back with instructions' }, deps(registry)), /needs the person's words/);
  await invokeGuarded(tool, { runId: 'r1', gateId: three.gate.gateId, choice: 'Stop' }, deps(registry));
  assert.equal((await three.answer).action, 'decline');
  setGateRegistry(undefined as never);
});

test('An agent\'s own question (jobsAsk) is answered by the option(s) picked, by label or id, or by the person\'s words; nothing is followed after', async () => {
  const registry = new GateRegistry();
  setGateRegistry(registry);
  const ask = { context: 'c', question: 'Which rollout?', options: [{ id: 'flag', label: 'Behind a flag', does: 'd', recommended: true }, { id: 'all', label: 'To everyone', does: 'd' }], select: 'one' as const, kind: 'decision' as const, chat: 'PO - ABC-1' };
  const a = registry.register({ runId: 'ask-1', step: 'ask', repos: [], key: 'ABC-1', title: 'Which rollout?', message: 'c', ask });
  let followed = false;
  const d = { ...deps(registry, 'po'), followPipeline: async () => ((followed = true), 'next') };
  assert.match(await invokeGuarded(tool, { [CHAT_TITLE_INPUT]: 'PO - ABC-1', runId: 'ask-1', gateId: a.gate.gateId, choice: 'Nope' }, d), /^Not answered: "Nope" is not an option of this question\. Its options: "Behind a flag" \(flag\), "To everyone" \(all\)/);
  const out = await invokeGuarded(tool, { [CHAT_TITLE_INPUT]: 'PO - ABC-1', runId: 'ask-1', gateId: a.gate.gateId, choice: 'to everyone' }, d);
  assert.match(out, /The person answered "Which rollout\?" \(the chat\): "To everyone" \(all\)\. Act on it now/);
  assert.equal(followed, false, 'an agent\'s question is no pipeline step');
  const b = registry.register({ runId: 'ask-2', step: 'ask', repos: [], key: 'ABC-1', title: 'q', message: 'c', ask });
  assert.match(await invokeGuarded(tool, { [CHAT_TITLE_INPUT]: 'PO - ABC-1', runId: 'ask-2', gateId: b.gate.gateId, instructions: 'staff first' }, d), /in their own words \(the chat\): "staff first"/);
  const c = registry.register({ runId: 'ask-3', step: 'ask', repos: [], key: 'ABC-1', title: 'q', message: 'c', ask: { ...ask, select: 'many' as const } });
  assert.match(await invokeGuarded(tool, { [CHAT_TITLE_INPUT]: 'PO - ABC-1', runId: 'ask-3', gateId: c.gate.gateId, options: ['flag', 'all'] }, d), /"Behind a flag" \(flag\), "To everyone" \(all\)/);
});

test('jobsAsk checks its question, context and 2 to 8 options (one recommended at most), then hands J.O.B.S the question and where it was asked from', async () => {
  const ask = LM_TOOLS.find((t) => t.name === 'jobs_ask')!;
  assert.equal(ask.mode, 'any');
  assert.equal(ask.costsModelCall, false);
  const got: AskRequest[] = [];
  const d = { ...deps(new GateRegistry()), ask: async (r: AskRequest) => (got.push(r), 'asked') };
  assert.match(await invokeGuarded(ask, { context: 'c', options: ['a', 'b'] }, d), /^Needs question/);
  assert.match(await invokeGuarded(ask, { question: 'q?', context: 'c', options: ['only one'] }, d), /^Needs options: 2 to 8/);
  assert.match(await invokeGuarded(ask, { question: 'q?', options: ['a', 'b'] }, d), /^Needs context/);
  assert.equal(await invokeGuarded(ask, { question: 'Which?', context: 'c', options: [{ label: 'Keep it', recommended: true }, { label: 'Keep it', does: 'twice', recommended: true }, 'Drop'], select: 'many', [CHAT_TITLE_INPUT]: 'Dev - ABC-1', [PRESENT_INPUT]: true }, d), 'asked');
  const r = got[0]!;
  assert.deepEqual(r.spec!.options.map((o) => [o.id, !!o.recommended]), [['keep-it', true], ['keep-it-2', false], ['drop', false]], 'unique ids; one recommended');
  assert.deepEqual([r.spec!.select, r.spec!.kind, r.present, r.chatTitle], ['many', 'decision', true, 'Dev - ABC-1']);
  assert.equal(await invokeGuarded(ask, { gateId: 'g3' }, d), 'asked', 'following an open question needs only its id');
  assert.deepEqual([got[1]!.gateId, got[1]!.present], ['g3', false], 'no presence given: a background call');
  assert.deepEqual(askOptionsOf(Array.from({ length: 9 }, (_, n) => `o${n}`)), undefined, 'at most 8');
});
