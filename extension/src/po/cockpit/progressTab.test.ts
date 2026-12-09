// The PO page's Progress tab: one component, a Research chip (the 5 places of the run) and a Refinement chip (phases J.O.B.S noted), each two-way.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PoLocalState } from '../actions/state.js';
import { REFINE_PHASES } from '../actions/types.js';
import { RefineEngine } from '../engine.js';
import { degradedWith, FakePoSidecar, FakePoUi } from '../fakePorts.js';
import type { PoState } from '../types.js';
import { optionsFor } from '../tracker/options.js';
import { demoResearchDetail, demoQuestionDetail, DEMO_DETAILS, demoTracker } from './demo.js';
import { renderDraftPlaces } from '../create/render.js';
import { poProgressOf } from './progressView.js';
import { renderPoFocus } from './render.js';
import type { PoDetail } from './types.js';

const memento = () => {
  const m = new Map<string, unknown>();
  return { get: <T,>(k: string) => m.get(k) as T | undefined, update: async (k: string, v: unknown) => void m.set(k, v) } as never;
};
const item = demoTracker().needsYou[0]!;
const page = (d: PoDetail, over: Record<string, unknown> = {}): string => renderPoFocus({ item, detail: d, tab: 'progress', options: optionsFor(item), ...over });
const count = (s: string, re: RegExp): number => [...s.matchAll(re)].length;
const tones = (s: string): string[] => [...s.matchAll(/<div class="phase tone-(\w+)">/g)].map((m) => m[1]!);

test('a research run in mixed states: Research chip, 5 rows once each, right count, and no old place list on the page', () => {
  const d = demoResearchDetail(); // 3 done, 1 now, 1 next
  const html = page(d);
  assert.match(html, /class="pchip on cur[^"]*" data-act="po-pstep" data-data="research"[^>]*>Research 3\/5</);
  assert.equal(count(html, /<div class="phase /g), 5);
  assert.deepEqual(tones(html), ['green', 'green', 'green', 'blue', 'grey']);
  for (const label of ['Code history', 'Codebase', 'Repo docs', 'Confluence', 'Jira']) assert.equal(count(html, new RegExp(`<span class="pl">${label}</span>`, 'g')), 1, `${label} listed exactly once`);
  assert.equal(count(html, /class="phases"/g), 1, 'exactly one place list');
  assert.doesNotMatch(html, /<div class="phase"><i/, 'the old row form is gone');
  const activity = page(d, { tab: 'activity' });
  assert.equal(count(activity, /<div class="phase/g), 0, 'the default tab carries no rows');
  assert.match(activity, /Progress <span class="muted">3\/5<\/span>/);
});

test('a failed place is red, and the shared chips post po-pstep (never the Dev cockpit pstep)', () => {
  const d = demoResearchDetail();
  d.research!.places[3]!.state = 'failed';
  const html = page(d);
  assert.deepEqual(tones(html), ['green', 'green', 'green', 'red', 'grey']);
  assert.doesNotMatch(html, /data-act="pstep"/);
});

test('a ticket with neither run shows no Progress tab', () => {
  assert.doesNotMatch(page(demoQuestionDetail(), { tab: 'activity' }), />Progress</);
  assert.equal(poProgressOf(demoQuestionDetail()), undefined);
});

// Driven in the order production runs it: the refine command, its sidecar stops, the answers, the finished story; the engine reports to the PO state the page reads.
async function refine(storyText: string, key?: string): Promise<PoLocalState> {
  const state = new PoLocalState(memento());
  const awaiting = (n: number): PoState => ({ status: 'awaiting_answer', sessionId: 's1', progress: { answered: n, total: 2 }, question: { id: `q${n}`, prompt: '?', context: '', options: [{ label: 'a', recommended: true, citation: null }] } });
  const states: PoState[] = [awaiting(0), awaiting(1), { status: 'complete', sessionId: 's1', progress: { answered: 2, total: 2 }, storyText, logMarkdown: '', storyPath: '/s', logPath: '/l' }];
  let next = 0;
  const sidecar = new FakePoSidecar((m) => (m === 'mode/init' ? { mode: 'po' } : m === 'control/status' ? { stopped: false } : m === 'po/refineList' ? { sessions: [] } : states[next++]));
  const ui = new FakePoUi({ story: 'As a x', answers: [{ kind: 'chosen', option: 1, why: null }, { kind: 'chosen', option: 1, why: null }] });
  await new RefineEngine({ sidecar, degraded: degradedWith(undefined), ui, storagePath: '/st', workspaceRoot: () => '/ws', phases: state }).refineStory(key ? { key } : {});
  return state;
}
const withRefinement = (state: PoLocalState, key: string): PoDetail => ({ ...demoQuestionDetail(), refinement: state.refinePhases(key) });

test('a refinement that reached ACCs: read, draft, edge cases, ACCs done; consent to write queued; each ended phase is an Activity line', async () => {
  const state = await refine('## Edge cases\n- x\n## Acceptance criteria\n- Given a, when b, then c\n', 'bill-14');
  const html = page(withRefinement(state, 'BILL-14'));
  assert.match(html, /data-data="refinement"[^>]*>Refinement 4\/5</);
  assert.deepEqual(tones(html), ['green', 'green', 'green', 'green', 'grey']);
  assert.deepEqual([...html.matchAll(/<span class="pl">([^<]+)<\/span>/g)].map((m) => m[1]), REFINE_PHASES.map((p) => p.label));
  assert.match(state.activity('BILL-14', 10).map((a) => a.text).join('|'), /Refinement: Read the story done\|Refinement: Draft done[^|]*\|Refinement: Edge cases done\|Refinement: ACCs done/);
});

test('a story with no sections: edge cases and ACCs stay queued (a phase is done only when its section is there)', async () => {
  const state = await refine('As a x\nI want y\n', 'BILL-14');
  assert.deepEqual(tones(page(withRefinement(state, 'BILL-14'))), ['green', 'green', 'grey', 'grey', 'grey']);
});

test('no ticket key given: nothing is written, so no tab (the palette flow has no ticket to hang rows on)', async () => {
  const state = await refine('## Edge cases\n- x\n', undefined);
  assert.deepEqual(state.refinePhases('BILL-14'), []);
});

test('research and refinement together: two chips; every demo detail still renders', async () => {
  const state = await refine('## Edge cases\n- x\n', 'SHOP-47');
  const html = page({ ...demoResearchDetail(), refinement: state.refinePhases('SHOP-47') }, { progressStep: 'refinement' });
  assert.equal(count(html, /class="pchip[ "]/g), 2);
  assert.deepEqual(tones(html), ['green', 'green', 'green', 'grey', 'grey']);
  for (const make of Object.values(DEMO_DETAILS)) assert.ok(page(make(), { tab: 'activity' }).includes('class="focus"'));
});

// ---- 2.5.1 (M4-fix) ----------------------------------------------------------------------------------------------------------------------------

const complete = (storyText: string, total = 2): PoState => ({ status: 'complete', sessionId: 's1', progress: { answered: total, total }, storyText, logMarkdown: '', storyPath: '/s', logPath: '/l' });
const asking = (n: number, total = 3): PoState => ({ status: 'awaiting_answer', sessionId: 's1', progress: { answered: n, total }, question: { id: `q${n}`, prompt: '?', context: '', options: [{ label: 'a', recommended: true, citation: null }] } });
const sidecarOf = (states: PoState[]) => { let next = 0; return new FakePoSidecar((m) => (m === 'mode/init' ? { mode: 'po' } : m === 'control/status' ? { stopped: false } : m === 'po/refineList' ? { sessions: [] } : states[Math.min(next++, states.length - 1)])); };

test('the trail: one move per phase change, in the shape the cockpit draws; a repeated note of one phase is no move; forward green, the last blue while a phase runs', async () => {
  const state = await refine('## Edge cases\n- x\n## Acceptance criteria\n- Given a, when b, then c\n', 'bill-14');
  assert.deepEqual(state.refineTrail('BILL-14').map((m) => `${m.from}>${m.to}${m.back ? ' back' : ''}`), ['Read the story>Draft', 'Draft>Edge cases', 'Edge cases>ACCs']);
  assert.ok(state.refineTrail('BILL-14').every((m) => typeof m.at === 'number'));
  const html = page({ ...withRefinement(state, 'BILL-14'), refinementTrail: state.refineTrail('BILL-14') });
  assert.deepEqual([...html.matchAll(/<span class="chip ptrail tone-(\w+)">([^<]+)<\/span>/g)].map((m) => `${m[2]}|${m[1]}`), ['Read the story to Draft|green', 'Draft to Edge cases|green', 'Edge cases to ACCs|green']);
  const live = new PoLocalState(memento());
  live.noteRefinePhase('X-1', 'read', 'done');
  live.noteRefinePhase('X-1', 'draft', 'running', 'question 1 of 3');
  const v = poProgressOf({ ...demoQuestionDetail(), refinement: live.refinePhases('X-1'), refinementTrail: live.refineTrail('X-1') })!;
  assert.deepEqual(v.trail.map((c) => `${c.label}|${c.tone}`), ['Read the story to Draft|blue']);
  live.noteRefinePhase('X-1', 'read', 'done'); // a move back
  assert.equal(live.refineTrail('X-1').at(-1)!.back, true);
  assert.equal(poProgressOf({ ...demoQuestionDetail(), refinement: live.refinePhases('X-1'), refinementTrail: live.refineTrail('X-1') })!.trail.at(-1)!.tone, 'red');
});

test('a paused refinement: the draft row says it is paused at question N of M, not a bare "question N" running', async () => {
  const state = new PoLocalState(memento());
  const ui = new FakePoUi({ story: 'As a x', answers: [{ kind: 'chosen', option: 1, why: null }, undefined] });
  const r = await new RefineEngine({ sidecar: sidecarOf([asking(0), asking(1)]), degraded: degradedWith(undefined), ui, storagePath: '/st', workspaceRoot: () => '/ws', phases: state }).refineStory({ key: 'BILL-14' });
  assert.equal(r.kind, 'paused');
  const draft = state.refinePhases('BILL-14').find((p) => p.id === 'draft')!;
  assert.deepEqual([draft.status, draft.detail], ['running', 'paused at question 2 of 3']);
});

test('a second refinement of the same ticket starts clean: the first one\'s edge and ACC rows (and its trail) are gone once the new read starts', async () => {
  const state = await refine('## Edge cases\n- x\n## Acceptance criteria\n- Given a\n', 'BILL-14');
  assert.equal(state.refinePhases('BILL-14').length, 4);
  const ui = new FakePoUi({ story: 'As a x', answers: [undefined] });
  await new RefineEngine({ sidecar: sidecarOf([asking(0)]), degraded: degradedWith(undefined), ui, storagePath: '/st', workspaceRoot: () => '/ws', phases: state }).refineStory({ key: 'BILL-14' });
  assert.deepEqual(state.refinePhases('BILL-14').map((p) => p.id).sort(), ['draft', 'read'], 'no stale edge/accs rows');
  assert.deepEqual(state.refineTrail('BILL-14').map((m) => `${m.from}>${m.to}`), ['Read the story>Draft'], 'the old trail is gone too');
});

test('a second call while one runs is refused and leaves the first one\'s key and rows intact', async () => {
  const state = new PoLocalState(memento());
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const ui = new FakePoUi({ story: 'As a x', answers: [{ kind: 'chosen', option: 1, why: null }, { kind: 'chosen', option: 1, why: null }] });
  ui.pickStory = async () => { await gate; return 'As a x'; };
  const engine = new RefineEngine({ sidecar: sidecarOf([asking(0, 2), asking(1, 2), complete('## Edge cases\n- x\n')]), degraded: degradedWith(undefined), ui, storagePath: '/st', workspaceRoot: () => '/ws', phases: state });
  const first = engine.refineStory({ key: 'AAA-1' });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await engine.refineStory({ key: 'BBB-2' })).kind, 'refused');
  assert.equal((await engine.refineStory()).kind, 'refused');
  release();
  assert.equal((await first).kind, 'complete');
  assert.deepEqual(state.refinePhases('AAA-1').map((p) => `${p.id}:${p.status}`), ['read:done', 'draft:done', 'edge:done'], 'every row landed on the first ticket');
  assert.deepEqual(state.refinePhases('BBB-2'), [], 'the refused call wrote nothing on its own key');
});

test('a draft Research chip is inert: no po-pstep act (a draft has no tabs to switch to), the rows still draw', () => {
  const html = renderDraftPlaces(demoResearchDetail().research!);
  assert.doesNotMatch(html, /data-act="/);
  assert.match(html, /<button type="button" class="pchip on cur[^"]*" disabled aria-pressed/);
  assert.equal(count(html, /<div class="phase /g), 5);
});
