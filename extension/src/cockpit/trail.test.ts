// B8d D3: the milestone states (grey / yellow / blue / green / red), the reset to grey on a return to Development, the red-then-grey
// sequence, and the coloured trail of transitions on the Progress tab. Headless: state, class and token assertions only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue } from '../queue/states.js';
import { HARNESS_THEMES, HARNESS_UI, harnessPage } from '../ui/harness.js';
import { THEMES, sharedCss } from '../ui/theme.js';
import { barOf, buildFocus, progressOf, renderFocus } from './focus.js';
import { MemoryLedgerStore, WorkLedger, type RunStep, type WorkRecord } from './ledger.js';
import { COCKPIT_CSS, renderCockpit, type CockpitViewState } from './render.js';

const T0 = Date.parse('2026-11-22T10:00:00Z');
// The Validation question ends Checks
const ids: RunStep['id'][] = ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr'];
const LABEL: Record<string, string> = { research: 'Research', planning: 'Planning', development: 'Development', 'self-review': 'Self-Review', validation: 'Validation', tests: 'Tests', checks: 'Checks', docs: 'Documentation', 'commit-push': 'Commit & Push', pr: 'PR' };
const steps: RunStep[] = ids.map((id) => ({ id, label: LABEL[id]! }));

function run(): { l: WorkLedger; rec: () => WorkRecord } {
  const l = new WorkLedger(new MemoryLedgerStore(), () => T0);
  l.startRun('ABC-1', 'A run');
  l.patchRun('ABC-1', { steps });
  return { l, rec: () => l.list().find((r) => r.key === 'ABC-1')! };
}
const step = (l: WorkLedger, id: string): void => l.noteLine('ABC-1', `[jobs-devagent] step ${id}`);
const states = (r: WorkRecord): string[] => barOf(r)!.map((b) => `${b.name}:${b.state}`);

test('D3 trail: each stage change is one move, in order, forward or back, with one Activity line each', () => {
  const { l, rec } = run();
  for (const s of ['research', 'planning', 'development', 'self-review']) step(l, s);
  l.noteLine('ABC-1', '[jobs-devagent] self-review sent the change back to Development');
  step(l, 'self-review');
  step(l, 'validation');
  const r = rec();
  assert.deepEqual(r.trail?.map((m) => `${m.from}>${m.to}${m.back ? ' back' : ''}`), ['Research>Planning', 'Planning>Development', 'Development>Self-Review', 'Self-Review>Development back', 'Development>Self-Review', 'Self-Review>Checks']);
  const moves = (r.log ?? '').split('\n').filter((x) => /moved: /.test(x));
  assert.equal(moves.length, 6, 'one Activity line per transition');
  assert.match(moves[3]!, /moved: Self-Review to Development \(back\)/);
});

test('D3 states: a return to Development resets it and every later step to grey; earlier steps keep green', () => {
  const { l, rec } = run();
  for (const s of ['research', 'planning', 'development', 'tests', 'self-review', 'checks']) step(l, s);
  assert.deepEqual(states(rec()).slice(0, 8), ['Research:done', 'Planning:done', 'Development:done', 'Tests:done', 'Self-Review:done', 'Checks:current', 'Documentation:todo', 'Commit & Push:todo']);
  l.noteLine('ABC-1', '[jobs-devagent] rewind: back to development');
  // one render: the failing step (Checks) is red, Development is working, the rest is grey, Research and Planning keep green
  assert.deepEqual(states(rec()), ['Research:done', 'Planning:done', 'Development:current', 'Tests:todo', 'Self-Review:todo', 'Checks:failed', 'Documentation:todo', 'Commit & Push:todo', 'PR:todo']);
});

test('D3 states: red for one render, then grey on the next write', () => {
  const { l, rec } = run();
  for (const s of ['research', 'planning', 'development', 'self-review']) step(l, s);
  l.noteLine('ABC-1', '[jobs-devagent] self-review sent the change back to Development');
  assert.equal(barOf(rec())!.find((b) => b.id === 'self-review')!.state, 'failed', 'red');
  assert.equal(rec().backFrom, 'self-review');
  l.noteLine('ABC-1', '[jobs-devagent] step development');
  assert.equal(rec().backFrom, undefined);
  assert.equal(barOf(rec())!.find((b) => b.id === 'self-review')!.state, 'todo', 'then grey');
});

test('D4 states (reverses D3): a step behind the run with open phases is yellow (Needs you), never green; no "unconfirmed" state name', () => {
  const r: WorkRecord = { id: 'x', kind: 'run', key: 'ABC-1', title: 't', status: 'running', stage: 'Validation', startedAt: T0, updatedAt: T0, steps, progress: [{ step: 'self-review', phases: [{ id: 'a', label: 'Review', status: 'sent-back', round: 1 }] }] };
  const bar = barOf(r)!;
  assert.equal(bar.find((b) => b.id === 'self-review')!.state, 'waiting');
  assert.equal(barOf({ ...r, confirmedSteps: ['self-review'] })!.find((b) => b.id === 'self-review')!.state, 'done');
  assert.ok(!bar.some((b) => (b.state as string) === 'unconfirmed'));
});

test('D3 states: a step that waits is yellow, the working one blue, a failed run red', () => {
  const base: WorkRecord = { id: 'x', kind: 'run', key: 'ABC-1', title: 't', status: 'waiting', stage: 'Validation', startedAt: T0, updatedAt: T0, steps };
  assert.equal(barOf(base)!.find((b) => b.id === 'checks')!.state, 'waiting');
  assert.equal(barOf({ ...base, status: 'running' })!.find((b) => b.id === 'checks')!.state, 'current');
  assert.equal(barOf({ ...base, status: 'failed' })!.find((b) => b.id === 'checks')!.state, 'failed');
});

const item = buildQueue({ now: T0, me: { github: 'a', jira: 'a' }, runs: [{ key: 'ABC-1', title: 'A run', status: 'running', stage: 'Checks' }] }).items.find((i) => i.key === 'ABC-1')!;
function trailRecord(): WorkRecord {
  const { l, rec } = run();
  for (const s of ['research', 'planning', 'development', 'tests', 'self-review', 'checks']) step(l, s);
  l.noteLine('ABC-1', '[jobs-devagent] rewind: back to development');
  step(l, 'self-review');
  return { ...rec(), progress: [{ step: 'development', phases: [{ id: 'p', label: 'Client', status: 'done' }] }] };
}

// The trail is the steps in order (was one "A to B" chip per move); a step reached by going back is yellow with a back arrow
test('D3 trail: the Progress tab flow is in order, green passed, blue the step at work, with no glyphs; a step run again is one chip with its rounds, and a step that runs again later is grey', () => {
  const p = progressOf(trailRecord())!;
  assert.deepEqual(p.trail.map((c) => `${c.label}|${c.tone}`), [
    'Research|green', 'Planning|green', 'Development ×2|green', 'Tests|green', 'Self-Review ×2|blue', 'Checks|grey',
  ]);
  assert.match(p.health!.text, /^Regressing: back at Self-Review after reaching Checks \(1 move\(s\) back since/);
  const html = renderFocus(buildFocus({ item, now: T0, record: trailRecord(), tab: 'progress' }));
  assert.match(html, /<span class="psep" aria-hidden="true">→<\/span><span class="chip ptrail tone-green"[^>]*>Development ×2<\/span>/);
  assert.match(html, /<span class="chip ptrail tone-grey"[^>]*>Checks<\/span>/);
  assert.match(html, /<span class="chip ptrail tone-green"[^>]*>Research<\/span>/);
  assert.match(html, /<span class="chip ptrail tone-blue"[^>]*>Self-Review ×2<\/span>/);
  assert.match(html, /<div class="phealth tone-yellow">/);
  const row = /<div class="ptrails">([\s\S]*?)<\/div>/.exec(html)![1]!;
  assert.doesNotMatch(row, /[✓✗✔✘]/, 'no tick or cross glyphs');
});

test('D3 trail: the chips use the Tests tab tokens, and those hold in both themes', () => {
  // the Tests tab's own chip rule (a summary chip) and the trail chip are the same declaration: colour from --tone, 14% mix on the background
  const css = COCKPIT_CSS;
  const tests = /\.tgroup > summary \.chip \{([^}]*)\}/.exec(css)![1]!.trim();
  const trail = /\.ptrail \{([^}]*)\}/.exec(css)![1]!.trim();
  assert.equal(trail, tests);
  for (const tone of ['red', 'green', 'blue']) assert.match(css, new RegExp(`\\.tone-${tone} \\{ --tone: var\\(--(state-fault|queue-green|queue-blue)\\)`));
  const queue = buildQueue({ now: T0, me: { github: 'a', jira: 'a' }, runs: [{ key: 'ABC-1', title: 'A run', status: 'running', stage: 'Checks' }] });
  const view: CockpitViewState = { queue, filter: 'all', query: '', showIgnored: false, selected: item.id, now: T0, focus: buildFocus({ item, now: T0, record: trailRecord(), tab: 'progress' }), top: { mode: 'dev', sidecar: 'up', autonomous: false, unread: 0, version: '2.5.0', running: 1, credits: '', context: { text: '', pct: 0 } } as unknown as CockpitViewState['top'] };
  const html = renderCockpit(view, HARNESS_UI);
  for (const theme of HARNESS_THEMES) {
    const page = harnessPage({ id: 'trail', html, messages: [] }, theme);
    assert.ok(page.includes(`vscode-${theme}`));
    for (const cls of ['tone-grey', 'tone-green', 'tone-blue']) assert.match(page, new RegExp(`class="chip ptrail ${cls}"`), `${theme} ${cls}`);
    assert.match(page, /\.ptrail \{/);
  }
  // each theme defines the three tokens the tones resolve to (queue-green, queue-blue, state-fault)
  const shared = sharedCss(HARNESS_UI);
  for (const t of THEMES.filter((x) => /vscode-(dark|light)\b/.test(x.selector))) {
    const block = new RegExp(`${t.selector.replace(/[.[\]()>:*/]/g, '\\$&')} \\{([^}]*)\\}`).exec(shared)![1]!;
    for (const token of ['queue-green', 'queue-blue', 'state-fault']) assert.match(block, new RegExp(`--${token}:`), `${t.selector} ${token}`);
  }
});

test('D3: a step with open items blocks as yellow; "Approve as it is" (confirmSteps) logs one Activity line and the step reads green', () => {
  const { l, rec } = run();
  for (const s of ['research', 'planning', 'development', 'self-review']) step(l, s);
  l.gate('ABC-1', 'hitl', 'Validate the change');
  l.noteLine('ABC-1', '[jobs-devagent] step validation');
  assert.equal(barOf(rec())!.find((b) => b.id === 'checks')!.state, 'waiting', 'Needs you is yellow');
  assert.equal(l.confirmSteps('ABC-1', ['self-review'], 'approved Validation with Self-Review (round 1: sent back)'), true);
  assert.equal((rec().log ?? '').split('\n').filter((x) => /confirmed done by you/.test(x)).length, 1);
  assert.equal(barOf(rec())!.find((b) => b.id === 'self-review')!.state, 'done', 'green after Approve as it is');
});

test('Each step is one chip with its rounds; three rounds with nothing past them is Looping (red); a restart is said on its step', async () => {
  const { flowOf } = await import('./focus.js');
  const order = ['Research', 'Planning', 'Development', 'Self-Review', 'Validation', 'Tests', 'Checks'];
  const mv = (from: string, to: string, back = false, restart = false) => ({ from, to, back, at: T0, ...(restart ? { restart } : {}) });
  const loop = [mv('Planning', 'Development'), mv('Development', 'Self-Review'), mv('Self-Review', 'Development', true), mv('Development', 'Self-Review'), mv('Self-Review', 'Development', true), mv('Development', 'Self-Review'), mv('Self-Review', 'Development', true)];
  const f = flowOf(loop, order, 'running');
  assert.deepEqual(f.trail.map((c) => `${c.label}|${c.tone}`), ['Planning|green', 'Development ×4|blue', 'Self-Review ×3|grey'], 'the step that runs again after the current one is grey');
  assert.match(f.health!.text, /^Looping: Self-Review ⇄ Development 3 times/);
  assert.equal(f.health!.tone, 'red');
  const on = flowOf([...loop.slice(0, 4), mv('Self-Review', 'Validation'), mv('Validation', 'Tests')], order, 'running');
  assert.deepEqual(on.trail.map((c) => `${c.label}|${c.tone}`), ['Planning|green', 'Development ×2|green', 'Self-Review ×2|green', 'Validation|green', 'Tests|blue']);
  assert.match(on.health!.text, /^Progressing: at Tests \(step 6 of 7\), 1 move\(s\) back on the way/);
  // Development, Tests and Self-Review each ran twice; one chip each, no repeat of the chain
  const field = flowOf([mv('Research', 'Planning'), mv('Planning', 'Development'), mv('Development', 'Tests'), mv('Tests', 'Self-Review'), mv('Self-Review', 'Development', true), mv('Development', 'Tests'), mv('Tests', 'Self-Review'), mv('Self-Review', 'Checks')], ['Research', 'Planning', 'Development', 'Tests', 'Self-Review', 'Checks'], 'running');
  assert.deepEqual(field.trail.map((c) => c.label), ['Research', 'Planning', 'Development ×2', 'Tests ×2', 'Self-Review ×2', 'Checks']);
  // The run working on a review's findings is Reworking, not Regressing
  const once = flowOf(loop.slice(0, 3), order, 'running');
  assert.deepEqual(once.trail.map((c) => `${c.label}|${c.tone}`), ['Planning|green', 'Development ×2|blue', 'Self-Review|grey']);
  assert.equal(once.health!.text, 'Reworking: back at Development for Self-Review (round 1)');
  assert.deepEqual(flowOf(loop.slice(0, 2), order, 'running').trail.map((c) => c.label), ['Planning', 'Development', 'Self-Review'], 'forward moves are their own chips');
  const again = flowOf([mv('Checks', 'Development', true), mv('Development', 'Checks', false, true), mv('Checks', 'Validation')], order, 'waiting');
  assert.ok(again.trail.some((c) => c.label === 'Checks ×2' && /started again here/.test(c.title ?? '')), JSON.stringify(again.trail));
  assert.equal(again.health!.tone, 'yellow');
  assert.match(again.health!.text, /^Waiting for you at Validation/);
});

test('A run recorded in the old order is drawn in today\'s (no Validation step)', () => {
  const old: WorkRecord = { id: 'x', kind: 'run', key: 'ABC-1', title: 't', status: 'waiting', stage: 'Checks', startedAt: T0, updatedAt: T0, steps: [
    { id: 'research', label: 'Research' }, { id: 'planning', label: 'Planning' }, { id: 'development', label: 'Development' }, { id: 'self-review', label: 'Self-Review' },
    { id: 'tests', label: 'Tests' }, { id: 'checks', label: 'Checks' }, { id: 'docs', label: 'Documentation' }, { id: 'commit-push', label: 'Commit & Push' }, { id: 'pr', label: 'PR' },
  ] };
  const bar = barOf(old)!;
  assert.deepEqual(bar.map((b) => `${b.name}:${b.state}`), ['Research:done', 'Planning:done', 'Development:done', 'Tests:done', 'Self-Review:done', 'Checks:waiting', 'Documentation:todo', 'Commit & Push:todo', 'PR:todo']);
});
