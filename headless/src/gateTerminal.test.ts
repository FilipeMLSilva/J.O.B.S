// The terminal's "Answer in chat": a pending gate is answered by a line shaped like the jobs_answerGate tool input.

import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { GateRegistry } from '../../extension/src/devagent/pipeline/gates.js';
import { TerminalApprovals } from './approvals.js';

function term(lines: string[]) {
  const out: string[] = [];
  return { a: new TerminalApprovals((l) => out.push(l), () => Readable.from(lines.map((l) => `${l}\n`))), out };
}

const ask = { runId: 'run-1', key: 'ABC-1', step: 'push' as const, title: 't', message: 'm', repos: [{ repo: 'api', files: [] }, { repo: 'web', files: [] }] };

test('confirmOrChat: y approves, chat leaves the gate to the chat, anything else declines', async () => {
  for (const [line, want] of [['y', true], ['chat', 'chat'], ['nope', false]] as const) {
    const t = term([line]);
    assert.equal(await t.a.confirmOrChat!('Push?', 'detail', 'Push'), want);
    assert.ok(t.out.some((l) => /push\? type y and Enter to approve; chat to answer in chat/.test(l)), 'the prompt ends the way the sandbox runner expects');
    t.a.dispose();
  }
});

test('answerInChat: a tool-shaped line answers the gate; a bad repo and bad JSON are refused and asked again; a stale answer cannot follow', async () => {
  const reg = new GateRegistry();
  const g = reg.register(ask);
  const t = term(['gate {"action":"approve-subset","repos":["mobile"]}', 'gate {not json', 'gate {"action":"approve-subset","repos":["api"]}']);
  await t.a.answerInChat!(g.gate, reg);
  assert.deepEqual(await g.answer, { action: 'approve-subset', repos: ['api'] });
  assert.ok(t.out.some((l) => /not answered: Unknown repo `mobile`/.test(l)));
  assert.ok(t.out.some((l) => /not answered: the line after "gate" is not JSON/.test(l)));
  assert.equal(reg.pending().length, 0);
  t.a.dispose();
});

test('answerInChat: y approves, other text declines, and the end of input declines', async () => {
  for (const [lines, want] of [[['y'], 'approve'], [['whatever'], 'decline'], [[], 'decline']] as const) {
    const reg = new GateRegistry();
    const g = reg.register(ask);
    const t = term([...lines]);
    await t.a.answerInChat!(g.gate, reg);
    assert.equal((await g.answer).action, want);
    t.a.dispose();
  }
});
