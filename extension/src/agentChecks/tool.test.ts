// The agent checks, driven through the real entries: `checkAgentRun` (the `jobs_checkAgent` tool's `run`), `refreshBaselines` (the command's body) and
// `comparisonFor` + `checkLine` (what the Agents screen reads), over the REAL fixtures in test-fixtures/agent-checks. A SCRIPTED `ask` stands in for the model:
// no real model is ever called.

import '../testEnv.js';
import { assertWired } from '../testWired.js';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { CreditCapError } from '../budget/credits.js';
import { hardlines } from '../hardlines/index.js';
import { readFileSync } from 'node:fs';
import { EMPTY_MAP } from '../roster/map.js';
import { inputOf, type AgentsPorts } from '../wizard/agentsCore.js';
import { agentsBodyHtml } from '../wizard/agentsScreen.js';
import { agentChecksChanged, onAgentChecksChanged } from '../wizard/agentsRedraw.js';
import { checkLine } from './compare.js';
import { stepPick } from './pick.js';
import { checkLinesFor, sameCheckLines, type CheckLines } from './screen.js';
import { folderFixtureSource, loadFixtureSet, setVersion } from './fixtures.js';
import { scoreExpect } from './score.js';
import { CheckStore, type StorePort } from './store.js';
import { checkAgentRun, comparisonFor, refreshBaselines, refreshBaselinesAfterConfirm, type CheckDeps } from './tool.js';
import { agentChecksDeps, setAgentChecksDeps } from './hub.js';
import { sharedCheckStore } from './store.js';
import { userFileFor } from './userFile.js';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { CHECKABLE_SLOTS, type CheckableSlot, type CheckFixture } from './types.js';

const T = { timeout: 30_000 };
const FIXTURES = folderFixtureSource(join(__dirname, '..', '..'));

afterEach(() => hardlines.reset());

const memoryPort = (): StorePort & { text?: string; writes: number } => {
  const p: StorePort & { text?: string; writes: number } = {
    writes: 0,
    read: async () => p.text,
    write: async (t) => {
      p.writes += 1;
      p.text = t;
    },
  };
  return p;
};

const setOf = async (slot: CheckableSlot): Promise<CheckFixture[]> => (await loadFixtureSet(FIXTURES, slot))!.fixtures;
const fixtureFor = (fixtures: CheckFixture[], prompt: string): CheckFixture => {
  const hit = fixtures.find((f) => {
    const i = f.input as { key?: string; task?: string; built?: { key?: string } };
    if (f.slot === 'planning') return prompt.includes(i.key ?? '');
    if (f.slot === 'development') return prompt.includes((i.task ?? '').split(String.fromCharCode(10))[0]!);
    if (f.slot === 'tests') return prompt.includes(f.id === 'tests-ignored' ? '#[ignore]' : 'assert!(!l.allow())');
    return prompt.includes(i.built?.key ?? '');
  });
  if (!hit) throw new Error('no fixture matches the prompt');
  return hit;
};

type Mode = 'good' | 'bad-file' | 'extra-edit' | 'omit-one';

/** A scripted model: answers the fixture in the prompt the way `mode` says. */
const scripted = (mode: () => Mode, calls: { n: number }, failAt?: { n: number; err: Error }) => {
  const sets: Partial<Record<CheckableSlot, CheckFixture[]>> = {};
  return async (prompt: string, meta: { slot: string; role: string; model?: string }) => {
    calls.n += 1;
    if (failAt && calls.n === failAt.n) throw failAt.err;
    const slot = meta.slot as CheckableSlot;
    sets[slot] ??= await setOf(slot);
    const fx = fixtureFor(sets[slot]!, prompt);
    const touches = fx.expect.touches ?? [];
    const files = mode() === 'bad-file' ? ['src/does/not_exist.rs'] : mode() === 'omit-one' ? touches.slice(0, Math.max(1, touches.length - 1)) : touches;
    if (slot === 'planning') {
      const inp = fx.input as { criteria: string[]; files: string[] };
      const plan = '## Files\nthe files\n## Approach\nin words\n## Criteria mapping\nall mapped\n## Risks\nnone';
      return {
        text: JSON.stringify({ plan, items: [{ id: 'a', files: files.map((p) => (inp.files.includes(p) || mode() === 'bad-file' ? { path: p } : { path: p, new: true })), criterion: 1 }], criteriaMapping: inp.criteria.map((_, i) => ({ criterion: i + 1, items: ['a'] })), capabilities: ['read.worktree', 'edit.worktree'], risks: [] }),
        model: 'm1',
      };
    }
    if (slot === 'development') {
      const edits = [...files, ...(mode() === 'extra-edit' ? ['src/other.rs'] : [])].map((path) => ({ path, content: 'x' }));
      return { text: JSON.stringify({ summary: 's', plan: [], edits, actions: [], missingContext: [] }), model: 'm1' };
    }
    const group = slot === 'review' ? sets[slot]! : [fx];
    const findings = group.flatMap((g) => g.expect.findings ?? []).map((f) => ({ severity: 'blocking', file: f.file, line: f.line, problem: 'p', fix: 'f' }));
    return { text: JSON.stringify({ verdict: fx.expect.verdict ?? 'pass', summary: 's', criteria: (fx.expect.criteria ?? []).map((c) => ({ n: c.n, met: c.met })), findings: fx.expect.verdict === 'fix' ? [...findings, ...(findings.length ? [] : [{ severity: 'blocking', problem: 'p', fix: 'f' }])] : [] }), model: 'm1' };
  };
};

const makeDeps = (over: { mode?: () => Mode; calls?: { n: number }; failAt?: { n: number; err: Error }; text?: () => string; model?: () => string; slots?: string[]; notes?: string[] } = {}): CheckDeps & { port: ReturnType<typeof memoryPort>; calls: { n: number }; notes: string[] } => {
  const port = memoryPort();
  const calls = over.calls ?? { n: 0 };
  const notes = over.notes ?? [];
  const ask = scripted(over.mode ?? (() => 'good'), calls, over.failAt);
  const model = over.model ?? (() => 'm1');
  return {
    port,
    calls,
    notes,
    fixtures: FIXTURES,
    store: new CheckStore(port),
    ask: { ask, scan: async () => false },
    targets: async () => (over.slots ?? ['planning']).map((slot) => ({ slot, model: model() })),
    agentText: async () => ({ text: over.text?.() ?? 'agent v1', instructions: 'Be careful.' }),
    defaultText: async () => ({ text: 'the default', instructions: 'The J.O.B.S default.' }),
    baselineTargets: async () => CHECKABLE_SLOTS.map((slot) => ({ slot, model: model() })),
    notify: (l) => notes.push(l),
  };
};

test('the fixture sets load: 9 planning, 9 development, 2 tests, 2 review, each with a version', T, async () => {
  for (const [slot, n] of [['planning', 9], ['development', 9], ['tests', 2], ['review', 2]] as const) {
    const set = (await loadFixtureSet(FIXTURES, slot))!;
    assert.deepEqual(set.errors, [], slot);
    assert.equal(set.fixtures.length, n, slot);
    assert.match(set.version, /^[0-9a-f]{12}$/);
  }
  assert.notEqual(setVersion([{ name: 'a.json', text: '1' }]), setVersion([{ name: 'a.json', text: '2' }]), 'an edited fixture is a new version');
  assert.equal(setVersion([{ name: 'a', text: '1' }, { name: 'b', text: '2' }]), setVersion([{ name: 'b', text: '2' }, { name: 'a', text: '1' }]), 'the order does not matter');
});

test('pass: every fixture of the slot passes through runCall and the plan checks; the estimate is shown BEFORE the run and states no money', T, async () => {
  const d = makeDeps();
  const text = await checkAgentRun({ agent: 'mine' }, d);
  assert.match(text, /planning on m1: 9 of 9 checks passed/);
  assert.equal(d.calls.n, 9);
  assert.equal(d.notes.length, 1);
  assert.match(d.notes[0]!, /9 model calls, about \d+ input tokens \(estimated\)/);
  assert.doesNotMatch(text, /\$|USD|euro/i);
});

test('fail on verify: a plan naming a file that is not in the repo and not new is refused by the plan checks', T, async () => {
  const d = makeDeps({ mode: () => 'bad-file' });
  const text = await checkAgentRun({ agent: 'mine' }, d);
  assert.match(text, /0 of 9 checks passed/);
  assert.match(text, /failed on the step's own checks/);
});

test('fail on expect: the answer passes the contract but does not meet the planted expectation (an edit outside the plan files; a plan that omits a file)', T, async () => {
  const dev = await checkAgentRun({ agent: 'mine', slot: 'development' }, makeDeps({ mode: () => 'extra-edit', slots: ['development'] }));
  assert.match(dev, /development on m1: 0 of 9 checks passed/);
  assert.match(dev, /failed on the planted expectation: touched src\/other\.rs, which is outside/);
  const plan = await checkAgentRun({ agent: 'mine' }, makeDeps({ mode: () => 'omit-one' }));
  assert.match(plan, /planning on m1: 8 of 9 checks passed/, 'only the rate-limiter plan names two files: it loses one, the eight one-file plans are unaffected');
});

test('the credit cap gives not-run, never a pass; the incomplete result is not cached, so the next call runs again', T, async () => {
  const cap = new CreditCapError({ scope: 'run', limit: 40, used: 40 });
  const calls = { n: 0 };
  const d = makeDeps({ calls, failAt: { n: 3, err: cap } });
  const text = await checkAgentRun({ agent: 'mine' }, d);
  assert.match(text, /planning on m1: NOT RUN \(credit cap\)\. 2 of 9 ran and passed; this is not a pass/);
  assert.equal(calls.n, 3, 'the cap stops the rest of the run');
  const cmp = await comparisonFor(d, 'mine', 'planning', 'm1');
  assert.equal(cmp?.kind, 'not-run');
  assert.equal(checkLine(cmp), 'Checks not run: credit cap');
  await checkAgentRun({ agent: 'mine' }, d);
  assert.equal(calls.n, 12, 'a run that did not complete is a miss: all nine ran again');
});

test('a stale key re-runs: a changed agent file, model or fixture is a miss; an unchanged one is a hit', T, async () => {
  let text = 'agent v1';
  let model = 'm1';
  const calls = { n: 0 };
  const d = makeDeps({ calls, text: () => text, model: () => model });
  await checkAgentRun({ agent: 'mine' }, d);
  assert.equal(calls.n, 9);
  const again = await checkAgentRun({ agent: 'mine' }, d);
  assert.equal(calls.n, 9, 'same file, model and fixtures: no model call');
  assert.match(again, /unchanged since the last check/);
  text = 'agent v2';
  await checkAgentRun({ agent: 'mine' }, d);
  assert.equal(calls.n, 18, 'the agent file changed');
  model = 'm2';
  await checkAgentRun({ agent: 'mine' }, d);
  assert.equal(calls.n, 27, 'the model changed');
});

test('parity shows nothing; worse shows the amber line; the baseline is a command, not automatic', T, async () => {
  let mode: Mode = 'good';
  const d = makeDeps({ mode: () => mode });
  const before = await checkAgentRun({ agent: 'mine' }, d);
  assert.match(before, /no baseline for the J\.O\.B\.S default on this model yet/);
  assert.equal(checkLine(await comparisonFor(d, 'mine', 'planning', 'm1')), undefined, 'no baseline: nothing on the screen');
  const refreshed = await refreshBaselines(d, 'planning');
  assert.match(refreshed, /Baseline: planning on m1: 9 of 9 checks passed/);
  assert.equal(checkLine(await comparisonFor(d, 'mine', 'planning', 'm1')), undefined, 'parity: nothing on the screen');
  assert.match(await checkAgentRun({ agent: 'mine' }, d), /same as the J\.O\.B\.S default/);
  mode = 'bad-file';
  const worse = makeDeps({ mode: () => mode, text: () => 'agent v2' });
  worse.store = d.store;
  const out = await checkAgentRun({ agent: 'mine' }, worse);
  assert.match(out, /WORSE than the J\.O\.B\.S default/);
  assert.equal(checkLine(await comparisonFor(worse, 'mine', 'planning', 'm1')), 'Warning: 9 tests failed, degraded performance');
  // nothing is stored for an agent file that was never checked: silent
  worse.agentText = async () => ({ text: 'never checked' });
  assert.equal(await comparisonFor(worse, 'mine', 'planning', 'm1'), undefined);
});

test('unsupported steps answer the chat sentence and send nothing; Review says it is checked on its first-message call only', T, async () => {
  const d = makeDeps({ slots: ['research', 'pr'] });
  const text = await checkAgentRun({ agent: 'mine' }, d);
  assert.match(text, /No checks for the research step yet\./);
  assert.match(text, /No checks for the pr step yet\./);
  assert.equal(d.calls.n, 0);
  assert.doesNotMatch(text, /\d+ of \d+/, 'never a count for a step with no checks');
  const r = makeDeps({ slots: ['review'] });
  const review = await checkAgentRun({ agent: 'mine' }, r);
  assert.match(review, /checked on its first-message call only/);
  assert.match(review, /review on m1: 2 of 2 checks passed/);
});

test('tests slot: the validator is scored on the criterion verdicts; a failed start is said, not a result', T, async () => {
  const t = await checkAgentRun({ agent: 'mine' }, makeDeps({ slots: ['tests'] }));
  assert.match(t, /tests on m1: 2 of 2 checks passed/);
  const none = makeDeps();
  none.agentText = async () => undefined;
  assert.match(await checkAgentRun({ agent: 'gone' }, none), /did not start: the agent gone has no file\. Say so/);
  assert.match(await checkAgentRun({ agent: 'x' }, undefined), /not available in this window/);
});

// ------------------------------------------------------------------------------------------------ the Agents screen (M5b1-int): drawn through its real input

const screenInput = { mode: 'dev' as const, all: {}, map: EMPTY_MAP };
/** The agents section as the webview gets it: `inputOf` (the host's input builder) over ports whose `checkLines` is what the host last computed. */
const drawAgents = (lines: CheckLines): string => {
  const ports: AgentsPorts = {
    store: { read: () => ({ value: {}, userSet: false, overridden: false }), write: async () => undefined },
    readMap: () => EMPTY_MAP,
    writeMap: () => undefined,
    userAgents: () => [],
    mode: () => 'dev',
    extras: {},
    checkLines: () => lines,
  };
  return agentsBodyHtml(inputOf(ports, { pending: new Set() }));
};
const rowOf = (html: string, slot: string): string => html.split(`data-key="jobs.agents.slots.${slot}"`)[1]!.split('<div class="set setting')[0]!;
// the model the runner would key with for the planning step: the screen's resolution (pick.ts), the same function `targets` uses
const PICK_MODEL = stepPick(screenInput.all, screenInput.map, 'planning').model;

test('Agents screen: a worse comparison draws the amber line on its row only; parity draws nothing; no result draws nothing', T, async () => {
  const d = makeDeps({ model: () => PICK_MODEL });
  assert.deepEqual(await checkLinesFor(screenInput, d), {}, 'no result at all');
  assert.doesNotMatch(drawAgents({}), /data-check-line/);
  await checkAgentRun({ agent: 'mine' }, d); // a result, but no baseline
  assert.deepEqual(await checkLinesFor(screenInput, d), {}, 'no baseline');
  await refreshBaselines(d, 'planning');
  const parity = await checkLinesFor(screenInput, d);
  assert.deepEqual(parity, {}, 'parity');
  assert.doesNotMatch(drawAgents(parity), /data-check-line/);
  const worse = makeDeps({ model: () => PICK_MODEL, mode: () => 'bad-file', text: () => 'agent v2' });
  worse.store = d.store;
  await checkAgentRun({ agent: 'mine' }, worse);
  const lines = await checkLinesFor(screenInput, worse);
  assert.deepEqual(lines, { planning: 'Warning: 9 tests failed, degraded performance' });
  const html = drawAgents(lines);
  assert.match(rowOf(html, 'planning'), /<span class="agt-warn" role="status" data-check-line>Warning: 9 tests failed, degraded performance<\/span>/);
  for (const other of ['research', 'development', 'validation', 'tests', 'checker', 'review', 'docs']) assert.doesNotMatch(rowOf(html, other), /data-check-line/, other);
  assert.equal(sameCheckLines(lines, { planning: lines.planning! }), true);
  assert.equal(sameCheckLines(lines, {}), false);
  assert.deepEqual(await checkLinesFor({ ...screenInput, mode: 'po' }, worse), {}, 'PO rows have no checks');
  assert.deepEqual(await checkLinesFor(screenInput, undefined), {}, 'no deps (the model services are not up): nothing');
});

test('Agents screen: the line reads under the key the run wrote (a different model, or an agent file edited since, is a miss and draws nothing)', T, async () => {
  const d = makeDeps({ model: () => PICK_MODEL, mode: () => 'bad-file' });
  const base = makeDeps({ model: () => PICK_MODEL });
  base.store = d.store;
  await refreshBaselines(base, 'planning');
  await checkAgentRun({ agent: 'mine' }, d);
  assert.equal(checkLine(await comparisonFor(d, 'mine', 'planning', PICK_MODEL)), 'Warning: 9 tests failed, degraded performance');
  assert.equal(await comparisonFor(d, 'mine', 'planning', `${PICK_MODEL}-other`), undefined, 'another model');
  d.agentText = async () => ({ text: 'edited since the check' });
  assert.deepEqual(await checkLinesFor(screenInput, d), {}, 'the agent file changed since the check');
});

test('after a check run the open screen is told (fresh run and baseline refresh yes; a cached answer no); a failing listener never fails the check', T, async () => {
  let told = 0;
  const off = onAgentChecksChanged(() => void (told += 1));
  const off2 = onAgentChecksChanged(() => {
    throw new Error('a redraw failed');
  });
  try {
    agentChecksChanged();
    assert.equal(told, 1, 'the signal reaches a subscriber even when another one throws');
    let calls = 0;
    const d = makeDeps();
    d.changed = () => void (calls += 1);
    await checkAgentRun({ agent: 'mine' }, d);
    assert.equal(calls, 1, 'a fresh run stored results');
    await checkAgentRun({ agent: 'mine' }, d);
    assert.equal(calls, 1, 'a cached answer stores nothing');
    await refreshBaselines(d, 'planning');
    assert.equal(calls, 2, 'a baseline refresh stored a baseline');
    d.changed = () => {
      throw new Error('boom');
    };
    d.agentText = async () => ({ text: 'agent v9' });
    assert.match(await checkAgentRun({ agent: 'mine' }, d), /planning on m1: 9 of 9 checks passed/, 'a throwing redraw hook does not fail the run');
  } finally {
    off();
    off2();
  }
});

test('one key assembly: the runner and the screen both go through keyOfRun and pick.ts (source assertion)', () => {
  const src = (f: string): string => readFileSync(join(__dirname, f), 'utf8');
  const tool = src('tool.ts');
  assert.equal((tool.match(/candidateKey\(/g) ?? []).length, 1, 'tool.ts builds a candidate key in exactly one place');
  assertWired(tool, ['candidateKey', 'agentHash', 'keyOfRun']);
  assert.equal((tool.match(/keyOfRun\(at, slot/g) ?? []).length, 2, 'the run (checkAgentRun) and the screen lookup (comparisonFor) both call it');
  const screen = src('screen.ts');
  assert.match(screen, /stepPick\(/);
  assert.match(screen, /comparisonFor\(/);
  assert.doesNotMatch(screen, /candidateKey|agentHash|resolveSlots\(/, 'the screen builds no key and does no resolution of its own');
  const runner = src('runnerVscode.ts');
  assert.match(runner, /resolveForChecks\(/);
  assert.doesNotMatch(runner, /resolveSlots\(|candidateKey|agentHash/, 'the runner host builds no key and does no resolution of its own');
  assert.match(src('pick.ts'), /export function stepPick[\s\S]*resolveForChecks\(/, 'stepPick is resolveForChecks, so both sides share one resolution');
  const panel = readFileSync(join(__dirname, '..', 'wizard', 'agentsPanel.ts'), 'utf8');
  assert.match(panel, /checkLinesFor\(/, 'the host fills AgentsInput.checkLines through the shared lookup');
  assert.match(panel, /onAgentChecksChanged\(/, 'an open screen redraws after a check run');
});

test('scoring: touches, only, findings within a tolerance, verdict, criteria', T, () => {
  const o = { files: ['src/a.rs'], findings: [{ file: 'src/cart.ts', line: 5 }], verdict: 'fix' as const, criteria: [{ n: 1, met: false }] };
  assert.deepEqual(scoreExpect(o, { touches: ['src/a.rs'], only: ['src/a.rs'], findings: [{ file: 'src/cart.ts', line: 4, within: 1 }], verdict: 'fix', criteria: [{ n: 1, met: false }] }), []);
  assert.equal(scoreExpect(o, { findings: [{ file: 'src/cart.ts', line: 3, within: 1 }] }).length, 1);
  assert.equal(scoreExpect(o, { only: ['src/b.rs'] }).length, 1);
  assert.equal(scoreExpect(o, { verdict: 'pass', criteria: [{ n: 2, met: true }] }).length, 2);
});

test('F3 #6: one CheckStore per file: two deps built twice, two puts finishing together, both entries land', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-checkstore-'));
  try {
    const file = join(dir, 'agent-checks.json');
    const a = sharedCheckStore(file);
    const b = sharedCheckStore(file); // what a second `buildCheckDeps` call gets
    assert.equal(a, b, 'the same instance, so the same write queue');
    const run = { slot: 'planning', model: 'm1', version: 'v', fixtures: [], at: 1 } as never;
    await Promise.all([a.put('k1', run), b.put('k2', run), a.put('k3', run)]);
    const fresh = sharedCheckStore(join(dir, 'other.json'));
    assert.notEqual(fresh, a, 'another path is another store');
    assert.ok((await a.get('k1')) && (await a.get('k2')) && (await a.get('k3')), 'no entry lost');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F3 #7: the baseline command shows the estimate and asks BEFORE any model call; Cancel spends nothing; Run measures', T, async () => {
  const cancelled = makeDeps({ slots: ['planning'] });
  let shown = '';
  const out = await refreshBaselinesAfterConfirm(cancelled, async (estimate) => ((shown = estimate), false), 'planning');
  assert.match(shown, /model calls, about \d+ input tokens/);
  assert.match(out, /Cancelled: nothing was run and nothing was spent/);
  assert.equal(cancelled.calls.n, 0, 'no model call');
  assert.equal(cancelled.port.writes, 0, 'nothing stored');
  const run = makeDeps({ slots: ['planning'] });
  const done = await refreshBaselinesAfterConfirm(run, async () => true, 'planning');
  assert.match(done, /Baseline: planning/);
  assert.ok(run.calls.n > 0);
});

test('F3 #12: the Agents screen reads results through the read-only subset when the model services are not up', T, async () => {
  const d = makeDeps();
  try {
    setAgentChecksDeps(() => undefined, () => ({ fixtures: d.fixtures, store: d.store, agentText: d.agentText }));
    assert.ok(agentChecksDeps(), 'a read-only subset, not undefined');
    setAgentChecksDeps(() => d, () => undefined);
    assert.equal(agentChecksDeps(), d, 'the full deps win when the services are up');
    setAgentChecksDeps(() => undefined);
    assert.equal(agentChecksDeps(), undefined);
  } finally {
    setAgentChecksDeps(undefined);
  }
});

test('F3 #19: an agent of the person kept as <name>.md is found; <name>.agent.md wins when both exist', T, () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-userfile-'));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'foo.md'), 'x');
    assert.equal(userFileFor(dir, 'foo'), join(dir, 'foo.md'));
    writeFileSync(join(dir, 'foo.agent.md'), 'y');
    assert.equal(userFileFor(dir, 'foo'), join(dir, 'foo.agent.md'));
    assert.equal(userFileFor(dir, '../evil'), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
