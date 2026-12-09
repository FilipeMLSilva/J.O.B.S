import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentsmdEngine, summarizePlan } from './engine.js';
import { FakeAgentsmdPrompter, FakeAgentsmdSidecar } from './fakePorts.js';

function build() {
  const sidecar = new FakeAgentsmdSidecar();
  const prompter = new FakeAgentsmdPrompter();
  return { sidecar, prompter, engine: new AgentsmdEngine({ sidecar, prompter }) };
}

test('nothing is written until the user approves: plan, ask, then apply with approved true', async () => {
  const { sidecar, prompter, engine } = build();
  const written = await engine.generate();
  assert.deepEqual(
    sidecar.calls.map((c) => c.method),
    ['agentsmd/plan', 'agentsmd/apply'],
  );
  assert.deepEqual(sidecar.calls[1].params, { repoPath: '/repo', approved: true });
  assert.equal(prompter.confirmations.length, 1);
  assert.deepEqual(written, ['AGENTS.md', '.github/copilot-instructions.md']);
  assert.equal(prompter.results[0].written.length, 2);
});

test('the prompt says an existing hand-written file is merged, not replaced', async () => {
  const { prompter, engine } = build();
  await engine.generate();
  assert.match(prompter.confirmations[0], /copilot-instructions\.md: add to the end of your existing file \(nothing of yours changes\)/);
  assert.match(prompter.confirmations[0], /\+ ## Project/);
});

test('declining writes nothing', async () => {
  const { sidecar, prompter, engine } = build();
  prompter.answer = false;
  assert.equal(await engine.generate(), undefined);
  assert.deepEqual(sidecar.calls.map((c) => c.method), ['agentsmd/plan']);
});

test('an up-to-date repo is reported and never prompts', async () => {
  const { sidecar, prompter, engine } = build();
  sidecar.plan = {
    files: sidecar.plan.files.map((f) => ({ ...f, action: 'unchanged' as const, diff: [] })),
    anyChanges: false,
    anyConflicts: false,
  };
  assert.deepEqual(await engine.generate('/other'), []);
  assert.equal(prompter.upToDate, 1);
  assert.equal(prompter.confirmations.length, 0);
  assert.equal((sidecar.calls[0].params as { repoPath: string }).repoPath, '/other');
});

test('a hand-edited block is a conflict: reported, never in the prompt as a write', async () => {
  const { sidecar, prompter, engine } = build();
  sidecar.plan = {
    files: [
      { path: 'AGENTS.md', action: 'conflict', reason: 'the managed block was edited by hand', stale: false, lint: [], diff: [] },
      { path: '.github/copilot-instructions.md', action: 'unchanged', reason: 'already current', stale: false, lint: [], diff: [] },
    ],
    anyChanges: false,
    anyConflicts: true,
  };
  await engine.generate();
  assert.equal(prompter.confirmations.length, 0);
  assert.deepEqual(prompter.results[0], { written: [], conflicts: ['AGENTS.md'] });
  assert.match(summarizePlan(sidecar.plan), /AGENTS\.md: NOT touch/);
});

test('a lint failure blocks the write', async () => {
  const { sidecar, prompter, engine } = build();
  sidecar.plan.files[0].lint = ['secret: the block contains something shaped like a credential'];
  assert.equal(await engine.generate(), undefined);
  assert.equal(sidecar.calls.length, 1);
  assert.match(prompter.errors[0], /failed lint, nothing written/);
});

test('no repo picked means nothing happens; a sidecar failure is shown, not thrown', async () => {
  const { sidecar, prompter, engine } = build();
  prompter.repo = undefined;
  assert.equal(await engine.generate(), undefined);
  assert.equal(sidecar.calls.length, 0);
  prompter.repo = '/repo';
  sidecar.failWith = new Error('boom');
  assert.equal(await engine.generate(), undefined);
  assert.match(prompter.errors[0], /Generating repo instructions failed: boom/);
});
