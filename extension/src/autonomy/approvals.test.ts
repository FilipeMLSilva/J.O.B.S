// Stage H1: the one approval port. Autonomous mode is decided here and nowhere else; guards and merges are never answered.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GateRegistry, type PendingGate } from '../devagent/pipeline/gates.js';
import { APPROVAL_ACTIONS, createApprovalPort, type ApprovalAction, type AutonomousRecord } from './approvals.js';

function rig(opts: { autonomous?: boolean; allow?: boolean; suspended?: string; answer?: boolean } = {}) {
  const asked: string[] = [];
  const traced: string[] = [];
  const records: AutonomousRecord[] = [];
  const state = { autonomous: opts.autonomous ?? false, allow: opts.allow ?? false, suspended: opts.suspended };
  const port = createApprovalPort({
    ask: async (title) => (asked.push(title), opts.answer ?? true),
    autonomous: () => state.autonomous,
    allowPushAndPr: () => state.allow,
    suspended: () => state.suspended,
    trace: (l) => traced.push(l),
    onAutonomous: (r) => records.push(r),
  });
  return { port, asked, traced, records, state };
}
const req = (action: ApprovalAction, extra: object = {}) => ({ action, title: `t-${action}`, detail: 'd', label: 'Go', ...extra });

test('off: every action asks, and the answer is the person\'s', async () => {
  for (const answer of [true, false]) {
    const r = rig({ answer });
    for (const a of APPROVAL_ACTIONS) assert.deepEqual(await r.port.request(req(a)), { approved: answer, how: 'asked' });
    assert.equal(r.asked.length, APPROVAL_ACTIONS.length);
    assert.equal(r.port.decisions().length, 0);
  }
});

test('autonomous: every action but the repo choice and the tests that could not run is approved without asking, traced and recorded', async () => {
  const r = rig({ autonomous: true });
  // `dispute` joins the questions that are always asked: it is the person's own tie-break and it teaches RLCD, so no mode answers it.
  // Self-Review's open findings (`review-open`) and a step left open behind the run (`steps-open`) are always the person's too; So is a question they put in their flow.
  const approvals = APPROVAL_ACTIONS.filter((a) => a !== 'choose-repo' && a !== 'tests-env' && a !== 'dispute' && a !== 'review-open' && a !== 'steps-open' && a !== 'own-question');
  for (const a of approvals) assert.deepEqual(await r.port.request(req(a, { subject: 'ABC-1' })), { approved: true, how: 'autonomous' });
  assert.equal(r.asked.length, 0);
  assert.equal(r.records.length, approvals.length);
  assert.equal(r.port.decisions().length, approvals.length);
  assert.ok(r.traced.every((l) => l.includes('autonomous') && l.includes('ABC-1')));
});

// Approving "tests that could not run" only runs them again; autonomous mode would loop on it, so the person is always asked.
test('autonomous: the tests that could not run are still asked', async () => {
  const r = rig({ autonomous: true });
  assert.deepEqual(await r.port.request(req('tests-env', { subject: 'ABC-1' })), { approved: true, how: 'asked' });
  assert.equal(r.asked.length, 1);
});

// C1: which repository a ticket changes is a choice, not an approval: autonomous mode never makes it for the person.
test('autonomous: the repo choice is still asked', async () => {
  const r = rig({ autonomous: true });
  assert.deepEqual(await r.port.request(req('choose-repo', { subject: 'ABC-1' })), { approved: true, how: 'asked' });
  assert.equal(r.asked.length, 1);
  assert.equal(r.records.length, 0);
});

test('the allow-all setting covers push, pr and the docs commit only, and keeps working', async () => {
  const r = rig({ allow: true });
  assert.equal((await r.port.request(req('push'))).how, 'auto-allowed by setting');
  assert.equal((await r.port.request(req('pr'))).how, 'auto-allowed by setting');
  assert.equal((await r.port.request(req('docs-commit'))).how, 'auto-allowed by setting');
  assert.equal((await r.port.request(req('git-commit'))).how, 'asked');
  assert.equal((await r.port.request(req('review-post'))).how, 'asked');
  assert.equal(r.records.length, 0, 'the setting is not an autonomous decision');
});

test('C2: a merge is refused by the approval port in every mode (the Merge button never passes through it), and so is an unknown step', async () => {
  for (const autonomous of [false, true]) {
    const r = rig({ autonomous, allow: true });
    for (const action of ['merge', 'pr-merge', 'force-push', 'nonsense']) {
      assert.deepEqual(await r.port.request({ ...req('pr'), action: action as ApprovalAction }), { approved: false, how: 'refused' });
    }
    assert.equal(r.asked.length, 0);
  }
});

test('a guard on the question is never answered for the person', async () => {
  const r = rig({ autonomous: true, allow: true, answer: false });
  const d = await r.port.request(req('edit', { guard: 'probable secrets in the diff' }));
  assert.deepEqual(d, { approved: false, how: 'asked' });
  assert.equal(r.asked.length, 1);
  assert.equal(r.records.length, 0);
});

test('the kill switch (suspended) turns autonomous off at once', async () => {
  const r = rig({ autonomous: true });
  assert.equal(r.port.autonomousOn(), true);
  r.state.suspended = 'kill switch engaged';
  assert.equal(r.port.autonomousOn(), false);
  assert.equal((await r.port.request(req('git-commit'))).how, 'asked');
});

test('ui(): confirm with meta goes through the port; without meta it always asks', async () => {
  const r = rig({ autonomous: true });
  const inner = { confirm: async (t: string, _d?: string, _l?: string, _m?: unknown) => (r.asked.push(t), true), info: () => undefined };
  const ui = r.port.ui(inner);
  assert.equal(await ui.confirm('commit?', 'd', 'Commit', { action: 'git-commit', subject: 'ABC-1' }), true);
  assert.equal(r.asked.length, 0);
  assert.equal(await ui.confirm('plain?', 'd', 'Ok'), true);
  assert.deepEqual(r.asked, ['plain?']);
  assert.equal(typeof ui.info, 'function');
});

// ---- Stage Q: a pipeline question is a GATE; "Answer in chat" leaves it pending, popup and chat resolve the same gate

const GATE = { runId: 'run-ABC-1', step: 'push' as const, repos: [{ repo: 'api', files: ['a'] }, { repo: 'web', files: ['b'] }] };

function gateRig(popup: (allowChat: boolean | undefined) => Promise<boolean | 'chat'>, opts: { autonomous?: boolean; suspended?: string } = {}) {
  const gates = new GateRegistry();
  const chats: PendingGate[] = [];
  const asked: { title: string; allowChat: boolean | undefined }[] = [];
  const port = createApprovalPort({
    ask: async (title, _d, _l, allowChat) => (asked.push({ title, allowChat }), popup(allowChat)),
    autonomous: () => opts.autonomous ?? false,
    allowPushAndPr: () => false,
    suspended: () => opts.suspended,
    gates,
    openChat: (g) => void chats.push(g),
  });
  return { port, gates, chats, asked };
}
const gateReq = { action: 'push' as const, title: 'push both?', detail: 'd', label: 'Push', subject: 'ABC-1', gate: GATE };

test('Q2: a gate question is registered, the popup gets the third choice, and Yes resolves the gate', async () => {
  const r = gateRig(async () => true);
  const d = await r.port.request(gateReq);
  assert.deepEqual(d, { approved: true, how: 'asked' });
  assert.deepEqual(r.asked, [{ title: 'push both?', allowChat: true }]);
  assert.equal(r.gates.pending().length, 0, 'answered gates are not pending');
  assert.equal(r.chats.length, 0);
});

test('Q2: No resolves the gate as declined', async () => {
  const r = gateRig(async () => false);
  assert.deepEqual(await r.port.request(gateReq), { approved: false, how: 'asked' });
});

test('Q2: "Answer in chat" leaves the gate pending, opens the chat with it, and the question waits until the chat answers', async () => {
  const r = gateRig(async () => 'chat');
  let settled = false;
  const pending = r.port.request(gateReq).then((d) => ((settled = true), d));
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(settled, false, 'still waiting');
  assert.equal(r.gates.pending().length, 1, 'the gate is pending (the row stays Needs you)');
  assert.deepEqual(r.chats.map((g) => [g.key, g.step, g.repos.map((x) => x.repo)]), [['ABC-1', 'push', ['api', 'web']]], 'the chat is opened with this question');
  const g = r.gates.pending()[0]!;
  assert.equal(r.gates.answer('run-ABC-1', g.gateId, { action: 'approve-subset', repos: ['api'] }).ok, true);
  assert.deepEqual(await pending, { approved: true, how: 'asked', answer: { action: 'approve-subset', repos: ['api'] } });
  assert.equal(r.gates.pending().length, 0);
});

test('Q2: a decline and a revise from the chat come back as the answer (a revise is not an approval)', async () => {
  for (const answer of [{ action: 'decline' } as const, { action: 'revise', instructions: 'change X' } as const]) {
    const r = gateRig(async () => 'chat');
    const pending = r.port.request(gateReq);
    await new Promise((res) => setTimeout(res, 10));
    r.gates.answer('run-ABC-1', r.gates.pending()[0]!.gateId, answer);
    const d = await pending;
    assert.equal(d.approved, false);
    assert.deepEqual(d.answer, answer.action === 'decline' ? undefined : answer);
  }
});

test('Q2: the first answer wins when the chat answers while the popup is still open; the popup late Yes cannot change it', async () => {
  let release!: (v: boolean) => void;
  const r = gateRig(() => new Promise<boolean>((res) => (release = res)));
  const pending = r.port.request(gateReq);
  await new Promise((res) => setTimeout(res, 10));
  const id = r.gates.pending()[0]!.gateId;
  assert.equal(r.gates.answer('run-ABC-1', id, { action: 'decline' }).ok, true);
  release(true);
  assert.equal((await pending).approved, false, 'the chat answered first');
});

test('Q2: when the popup answers first, the chat is told the question was already answered', async () => {
  const r = gateRig(async () => true);
  await r.port.request(gateReq);
  const late = r.gates.answer('run-ABC-1', 'g1', { action: 'decline' });
  assert.equal(late.ok, false);
  assert.match(late.ok ? '' : late.message, /already answered \(approved via the popup\)/);
});

test('Q2: autonomous mode and the kill switch never open a gate; a question without a gate asks as before, with no third choice', async () => {
  const auto = gateRig(async () => assert.fail('not asked'), { autonomous: true });
  assert.deepEqual(await auto.port.request(gateReq), { approved: true, how: 'autonomous' });
  assert.equal(auto.gates.pending().length, 0);
  const killed = gateRig(async () => false, { suspended: 'J.O.B.S is stopped' });
  assert.equal((await killed.port.request(gateReq)).approved, false);
  assert.equal(killed.gates.pending().length, 0, 'no gate is left pending while the kill switch is engaged');
  const plain = gateRig(async () => true);
  await plain.port.request({ action: 'push', title: 'p', detail: 'd', label: 'Push' });
  assert.deepEqual(plain.asked, [{ title: 'p', allowChat: undefined }]);
});

test('Q2: ui.confirmGate gives the structured answer; ui.confirm still answers a plain boolean', async () => {
  const r = gateRig(async () => 'chat');
  const ui = r.port.ui({ confirm: async (_t: string, _d: string, _l: string) => false, info() {}, warn() {}, error() {} });
  const meta = { action: 'git-commit' as const, subject: 'ABC-1', gate: { ...GATE, step: 'git-commit' as const } };
  const answer = ui.confirmGate!('commit?', 'd', 'Commit', meta);
  await new Promise((res) => setTimeout(res, 10));
  r.gates.answer('run-ABC-1', r.gates.pending()[0]!.gateId, { action: 'revise', instructions: 'again' });
  assert.deepEqual(await answer, { action: 'revise', instructions: 'again' });
  assert.equal(await ui.confirm('x', 'd', 'Go'), false, 'no meta: the inner confirm');
});

test('A question with choices: autonomous mode answers with the first (J.O.B.S\'s) and records it; the person picks any, or none', async () => {
  const choices = [{ label: 'Request changes and post', value: 'request-changes' }, { label: 'Approve and post', value: 'approve' }];
  const records: AutonomousRecord[] = [];
  const auto = createApprovalPort({ ask: async () => { throw new Error('not asked'); }, autonomous: () => true, allowPushAndPr: () => false, onAutonomous: (r) => void records.push(r) });
  assert.deepEqual(await auto.request({ ...req('review-post'), choices }), { approved: true, how: 'autonomous', choice: 'request-changes' });
  assert.equal(records.length, 1);
  const labels: string[][] = [];
  const asked = (pick: number | undefined) =>
    createApprovalPort({ ask: async () => { throw new Error('choose is used'); }, choose: async (_t, _d, l) => (labels.push([...l]), pick), autonomous: () => false, allowPushAndPr: () => false });
  assert.deepEqual(await asked(1).request({ ...req('review-post'), choices }), { approved: true, how: 'asked', choice: 'approve' }, 'the person overrides');
  assert.deepEqual(labels[0], ['Request changes and post', 'Approve and post']);
  assert.deepEqual(await asked(undefined).request({ ...req('review-post'), choices }), { approved: false, how: 'asked' });
  // A guard is still always asked, autonomous mode or not, with its choices.
  const guarded = createApprovalPort({ ask: async () => true, choose: async () => 0, autonomous: () => true, allowPushAndPr: () => false });
  assert.deepEqual(await guarded.request({ ...req('review-post'), choices, guard: 'the person picks' }), { approved: true, how: 'asked', choice: 'request-changes' });
  // No chooser (a terminal host): the plain ask with the first choice.
  const plain = createApprovalPort({ ask: async (_t, _d, label) => label === 'Request changes and post', autonomous: () => false, allowPushAndPr: () => false });
  assert.deepEqual(await plain.request({ ...req('review-post'), choices }), { approved: true, how: 'asked', choice: 'request-changes' });
});

import { GateRegistry as Gates } from '../devagent/pipeline/gates.js';
import { clipForPopup, POPUP_DETAIL_CHARS } from './approvals.js';

test('A gate of a run its chat follows asks no popup; the chat (or the cockpit) answers it; other runs keep the popup', async () => {
  const gates = new Gates();
  const popups: string[] = [];
  const port = createApprovalPort({ ask: async (t: string) => (popups.push(t), true), gates, chatOwns: (k) => k === 'ABC-1', autonomous: () => false, allowPushAndPr: () => false, cardSteps: ['planning'] });
  const gate = { runId: 'run-1', step: 'planning' as const, repos: [{ repo: 'api', files: ['the plan'] }] };
  const asked = port.request({ action: 'plan-approve', title: 'approve the plan?', detail: 'THE WHOLE PLAN', label: 'Approve plan', subject: 'ABC-1', gate });
  await Promise.resolve();
  const pending = gates.pendingFor('ABC-1');
  assert.equal(pending.length, 1);
  assert.equal(pending[0]!.message, 'THE WHOLE PLAN', 'the chat gets the full text');
  gates.answer('run-1', pending[0]!.gateId, { action: 'approve' }, 'the chat');
  assert.deepEqual(await asked, { approved: true, how: 'asked' });
  assert.deepEqual(popups, [], 'no popup');
  const plan2 = port.request({ action: 'plan-approve', title: 'approve the other plan?', detail: 'x', label: 'Approve plan', subject: 'XYZ-9', gate: { ...gate, runId: 'run-2' } });
  await Promise.resolve();
  const card = gates.pendingFor('XYZ-9')[0]!;
  gates.answer('run-2', card.gateId, { action: 'approve' }, 'the cockpit');
  assert.deepEqual(await plan2, { approved: true, how: 'asked' });
  assert.deepEqual(popups, [], 'no popup for a plan');
  const other = port.request({ action: 'push', title: 'push it?', detail: 'x', label: 'Push', subject: 'XYZ-9', gate: { ...gate, step: 'push' as never, runId: 'run-3' } });
  await other;
  assert.deepEqual(popups, ['push it?'], 'another step of a run nobody follows in a chat keeps its popup');
  const terminal: string[] = [];
  const headless = createApprovalPort({ ask: async (t: string) => (terminal.push(t), true), gates, autonomous: () => false, allowPushAndPr: () => false });
  assert.deepEqual(await headless.request({ action: 'plan-approve', title: 'plan in a terminal?', detail: 'x', label: 'Approve plan', subject: 'XYZ-8', gate: { ...gate, runId: 'run-4' } }), { approved: true, how: 'asked' });
  assert.deepEqual(terminal, ['plan in a terminal?'], 'with no card (headless) the plan is still asked');
});

test('A popup shows the start of a long text and says where the rest is, so its buttons stay on the screen', () => {
  assert.equal(clipForPopup('short'), 'short');
  const plan = Array.from({ length: 400 }, (_, i) => `Step ${i}: do a thing`).join('\n');
  const out = clipForPopup(plan);
  assert.ok(out.length < POPUP_DETAIL_CHARS + 200, String(out.length));
  assert.match(out, /^Step 0: do a thing/);
  assert.match(out, /\[\.\.\. \d+ more characters: the full text is in the item's chat \(Answer in chat\) and in the cockpit\.\]$/);
  assert.doesNotMatch(out.split('\n\n[...')[0]!, /Step \d+: do a$/, 'cut at a line, not mid-line');
});

import { choiceOf, RESOLVE_FIRST, START_ANYWAY } from './approvals.js';

test('With "let the agent decide" on, a choice is decided by the agent and recorded; what it cannot decide is asked, even in autonomous mode; off, nothing changes', async () => {
  const repoGate = { runId: 'run-1', step: 'repo' as const, repos: [{ repo: 'acme/api', files: ['the title names api'] }, { repo: 'acme/web', files: ['a past ticket'] }] };
  const repoReq = { action: 'choose-repo' as const, title: 'Which repository does ABC-1 change?', detail: 'd', label: 'Use', subject: 'ABC-1', gate: repoGate };
  assert.deepEqual(choiceOf(repoReq)!.options.map((o) => o.name), ['acme/api', 'acme/web']);
  const asked: string[] = [];
  const records: AutonomousRecord[] = [];
  const port = (decision: 'api' | 'resolve' | 'human', on = true, autonomous = false) =>
    createApprovalPort({
      ask: async (t) => (asked.push(t), true),
      agentDecides: () => on,
      decide: async (q) =>
        decision === 'human' ? { kind: 'human', why: 'a business call', tries: 3 } : { kind: 'pick', picks: [decision === 'api' ? q.options[0]!.name : RESOLVE_FIRST], why: 'evidence', tries: 1 },
      autonomous: () => autonomous,
      allowPushAndPr: () => false,
      onAutonomous: (r) => void records.push(r),
    });
  assert.deepEqual(await port('api').request(repoReq), { approved: true, how: 'autonomous', answer: { action: 'approve-subset', repos: ['acme/api'] } });
  assert.match(records[0]!.title, /the agent picked acme\/api: evidence/);
  const startReq = { action: 'start-with-ambiguities' as const, title: 'ABC-1 has 2 open', detail: '- a\n- b', label: START_ANYWAY, subject: 'ABC-1' };
  assert.deepEqual(await port('resolve').request(startReq), { approved: false, how: 'autonomous' }, 'the agent chose Resolve first');
  assert.deepEqual(asked, [], 'nobody was asked');
  assert.deepEqual(await port('human', true, true).request(startReq), { approved: true, how: 'asked' }, 'left to the person: asked, although autonomous mode would have said yes');
  assert.deepEqual(asked, ['ABC-1 has 2 open']);
  let called = false;
  const off = createApprovalPort({ ask: async () => true, agentDecides: () => false, decide: async () => ((called = true), { kind: 'human', why: '', tries: 0 }), autonomous: () => false, allowPushAndPr: () => false });
  await off.request(repoReq);
  assert.equal(called, false, 'switch off: the agent is not asked');
});

test('The plan question has a surface: the card while a cockpit is open and visible, the popup otherwise (never nothing on screen)', async () => {
  const gate = { runId: 'run-1', step: 'planning' as const, repos: [{ repo: 'api', files: ['the plan'] }] };
  const plan = (subject: string, runId: string) => ({ action: 'plan-approve' as const, title: 'approve the plan?', detail: 'THE PLAN', label: 'Approve plan', subject, gate: { ...gate, runId } });
  for (const visible of [true, false]) {
    const gates = new Gates();
    const popups: string[] = [];
    const port = createApprovalPort({ ask: async (t: string) => (popups.push(t), true), gates, autonomous: () => false, allowPushAndPr: () => false, cardSteps: ['planning'], cardVisible: () => visible });
    const asked = port.request(plan('ABC-5', 'run-5'));
    await new Promise((r) => setImmediate(r));
    if (visible) {
      assert.deepEqual(popups, [], 'the card is open: no popup');
      const g = gates.pendingFor('ABC-5')[0]!;
      gates.answer('run-5', g.gateId, { action: 'approve' }, 'the cockpit');
      assert.deepEqual(await asked, { approved: true, how: 'asked' });
    } else {
      assert.deepEqual(popups, ['approve the plan?'], 'no cockpit open: the popup, as before 2.4.4');
      assert.deepEqual(await asked, { approved: true, how: 'asked' });
    }
  }
});

test('re-raise: a plan question on the card is raised as a popup when the cockpit closes or hides while it waits; answered first, no popup', async () => {
  const gate = { runId: 'run-1', step: 'planning' as const, repos: [{ repo: 'api', files: ['the plan'] }] };
  const plan = (subject: string, runId: string) => ({ action: 'plan-approve' as const, title: 'approve the plan?', detail: 'THE PLAN', label: 'Approve plan', subject, gate: { ...gate, runId } });
  const rigFor = (answerPopup: boolean | 'chat' = true) => {
    const gates = new Gates();
    const popups: string[] = [];
    const listeners = new Set<() => void>();
    const port = createApprovalPort({
      ask: async (t: string) => (popups.push(t), answerPopup),
      gates,
      autonomous: () => false,
      allowPushAndPr: () => false,
      cardSteps: ['planning'],
      cardVisible: () => true,
      onCardHidden: (cb) => (listeners.add(cb), () => void listeners.delete(cb)),
    });
    return { gates, popups, port, hide: () => [...listeners].forEach((cb) => cb()), listeners };
  };

  // The cockpit hides while the plan waits: the question appears on screen as the popup, and its answer stands.
  const a = rigFor(true);
  const asked = a.port.request(plan('ABC-5', 'run-5'));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(a.popups, [], 'the card is up: nothing else yet');
  a.hide();
  assert.deepEqual(await asked, { approved: true, how: 'asked' });
  assert.deepEqual(a.popups, ['approve the plan?'], 'hidden or closed: the question was raised again, never left with nothing on screen');
  assert.equal(a.listeners.size, 0, 'the hide listener is released');

  // Answered on the card first: no popup, listener released.
  const b = rigFor(true);
  const asked2 = b.port.request(plan('ABC-6', 'run-6'));
  await new Promise((r) => setImmediate(r));
  b.gates.answer('run-6', b.gates.pendingFor('ABC-6')[0]!.gateId, { action: 'approve' }, 'the cockpit');
  assert.deepEqual(await asked2, { approved: true, how: 'asked' });
  b.hide();
  assert.deepEqual(b.popups, [], 'a hide after the answer raises nothing');
  assert.equal(b.listeners.size, 0);
});

test('A merely HIDDEN cockpit raises a Needs you toast with an Open button and the question keeps waiting on the card; a CLOSED or disposed one raises the popup', async () => {
  const gate = { runId: 'run-1', step: 'planning' as const, repos: [{ repo: 'api', files: ['the plan'] }] };
  const plan = (subject: string, runId: string) => ({ action: 'plan-approve' as const, title: 'approve the plan?', detail: 'THE PLAN', label: 'Approve plan', subject, gate: { ...gate, runId } });
  const rigFor = () => {
    const gates = new Gates();
    const popups: string[] = [];
    const toasts: { key: string; title: string }[] = [];
    const listeners = new Set<(reason?: 'hidden' | 'closed') => void>();
    const port = createApprovalPort({
      ask: async (t: string) => (popups.push(t), true),
      gates,
      autonomous: () => false,
      allowPushAndPr: () => false,
      cardSteps: ['planning'],
      cardVisible: () => true,
      onCardHidden: (cb: (reason?: 'hidden' | 'closed') => void) => (listeners.add(cb), () => void listeners.delete(cb)),
      onCardHiddenNotice: (n: { key: string; title: string }) => void toasts.push({ key: n.key, title: n.title }),
    } as never);
    return { gates, popups, toasts, port, fire: (r: 'hidden' | 'closed') => [...listeners].forEach((cb) => cb(r)), listeners };
  };

  // Hidden: a toast (once per hide), no popup, the question still waits on the card and its answer stands.
  const a = rigFor();
  const asked = a.port.request(plan('ABC-7', 'run-7'));
  await new Promise((r) => setImmediate(r));
  a.fire('hidden');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(a.toasts, [{ key: 'ABC-7', title: 'approve the plan?' }], 'a Needs you toast for the hidden cockpit');
  assert.deepEqual(a.popups, [], 'no popup: the cockpit is only hidden');
  a.gates.answer('run-7', a.gates.pendingFor('ABC-7')[0]!.gateId, { action: 'approve' }, 'the cockpit');
  assert.deepEqual(await asked, { approved: true, how: 'asked' });
  assert.deepEqual(a.popups, []);
  assert.equal(a.listeners.size, 0, 'the listener is released');

  // Closed or disposed: the popup, no toast.
  const b = rigFor();
  const asked2 = b.port.request(plan('ABC-8', 'run-8'));
  await new Promise((r) => setImmediate(r));
  b.fire('closed');
  assert.deepEqual(await asked2, { approved: true, how: 'asked' });
  assert.deepEqual(b.popups, ['approve the plan?']);
  assert.deepEqual(b.toasts, [], 'no toast for a closed cockpit');
});

// The tests question (tests-env) must tell the person's "Go on, not verified" from a question that was closed for them.
const TESTS_META = { action: 'tests-env' as const, subject: 'ABC-1', gate: { ...GATE, step: 'tests' as const } };
const UI_INNER = { confirm: async () => false, info() {}, warn() {}, error() {} };

test('B2: with the kill switch engaged the tests question is declined WITHOUT byPerson (the run stops, nobody said "go on")', async () => {
  const r = gateRig(async () => false, { suspended: 'J.O.B.S is stopped' });
  const a = await r.port.ui(UI_INNER).confirmGate!('tests?', 'd', 'Run again', TESTS_META);
  assert.deepEqual(a, { action: 'decline', dismissed: true }, 'nobody answered it');
  assert.equal(r.gates.pending().length, 0);
});

test('B2: a popup No on the tests question is a plain decline (not byPerson): a dismissal cannot be told from No', async () => {
  const r = gateRig(async () => false);
  const a = await r.port.ui(UI_INNER).confirmGate!('tests?', 'd', 'Run again', TESTS_META);
  assert.deepEqual(a, { action: 'decline' });
});

test('B2: the person\'s decline from the cockpit card or the chat reaches the session with byPerson', async () => {
  for (const via of ['the cockpit', 'the chat']) {
    const r = gateRig(async () => 'chat');
    const asking = r.port.ui(UI_INNER).confirmGate!('tests?', 'd', 'Run again', TESTS_META);
    await new Promise((res) => setTimeout(res, 20));
    const g = r.gates.pending()[0]!;
    assert.equal(r.gates.answer(g.runId, g.gateId, { action: 'decline' }, via).ok, true);
    assert.deepEqual(await asking, { action: 'decline', byPerson: true }, via);
  }
});

test('A guarded pipeline question is still a gate, never answered by autonomy', async () => {
  const r = gateRig(async () => 'chat', { autonomous: true });
  const pending = r.port.request({ ...gateReq, guard: 'your words were not applied to the change' });
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(r.gates.pending().length, 1, 'registered: the card and the chat show it with its options');
  const g = r.gates.pending()[0]!;
  assert.equal(r.gates.answer('run-ABC-1', g.gateId, { action: 'approve' }).ok, true);
  assert.deepEqual(await pending, { approved: true, how: 'asked' });
});

test('Self-Review\'s open findings and a step left open behind the run are asked whatever the mode, as gates', async () => {
  for (const action of ['review-open', 'steps-open', 'own-question'] as const) {
    const r = gateRig(async () => 'chat', { autonomous: true });
    const pending = r.port.request({ ...gateReq, action });
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(r.gates.pending().length, 1, action);
    r.gates.answer('run-ABC-1', r.gates.pending()[0]!.gateId, { action: 'decline', byPerson: true });
    assert.equal((await pending).approved, false);
  }
});

