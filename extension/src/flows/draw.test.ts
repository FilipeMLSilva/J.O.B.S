// Where the blocks of a flow stand, how a wire goes, and the words on a block.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { briefOf, drawCanvas, H, layout, modelName, quickField, W, wire, type Spots } from './draw.js';
import { addStep } from './edit.js';
import { checkFlow } from './file.js';
import { BASICS, partsOf } from './lines.js';
import { READY_MADE } from './page.js';
import { STEPS, stepDef } from './steps.js';
import type { FlowFile } from './types.js';

const ALL = [...Object.values(BASICS), ...READY_MADE];
const linksOf = (f: FlowFile) => checkFlow(f, stepDef).links;
const onEachOther = (at: Spots): string[] => {
  const ids = Object.keys(at);
  return ids.flatMap((a, i) => ids.slice(i + 1).filter((b) => Math.abs(at[a]!.x - at[b]!.x) < W && Math.abs(at[a]!.y - at[b]!.y) < H).map((b) => `${a}+${b}`));
};

test('no block stands on another, at any width, and the next one is never before the one it comes from', () => {
  for (const f of ALL)
    for (const width of [480, 900, 1400, 2400]) {
      const at = layout(f, linksOf(f), width);
      assert.deepEqual(Object.keys(at).sort(), Object.keys(f.steps).sort());
      assert.deepEqual(onEachOther(at), [], `${f.id} at ${width}`);
      for (const l of linksOf(f)) assert.ok(at[l.to]!.x > at[l.from]!.x || at[l.to]!.y > at[l.from]!.y, `${f.id}: ${l.from} -> ${l.to} at ${width}`);
    }
});

test('a block a person moved stays there; one that is new beside it stands after the one it comes from, and on none', () => {
  const f = READY_MADE.find((x) => x.id === 'spikes')!;
  const ids = Object.keys(f.steps);
  const at = Object.fromEntries(ids.map((id, i) => [id, [i * (W + 40), 300] as const]));
  for (const l of linksOf(f)) {
    const more = addStep({ ...f, at }, 'tell.inbox', { after: l.from, way: l.way, to: l.to });
    const placed = { ...more.flow, at };
    const spots = layout(placed, linksOf(placed), 1400);
    for (const id of ids) assert.deepEqual(spots[id], { x: at[id]![0], y: 300 }, `${id} stays`);
    assert.deepEqual(onEachOther(spots), [], `between ${l.from} and ${l.to}`);
  }
});

test('a wire begins at the block it leaves and ends at the one it enters, also when the line folds', () => {
  for (const f of ALL)
    for (const width of [480, 1400]) {
      const at = layout(f, linksOf(f), width);
      for (const l of linksOf(f)) {
        const w = wire(f, at, l);
        assert.ok(w.d.startsWith(`M${at[l.from]!.x + W},`) && w.d.endsWith(`L${at[l.to]!.x},${at[l.to]!.y + H / 2}`), `${f.id}: ${w.d}`);
        assert.ok([...w.mid, ...w.word].every(Number.isFinite));
      }
    }
});

test('each block says something under its name, and the model it really uses', () => {
  for (const d of [...STEPS, ...partsOf('dev'), ...partsOf('review'), ...partsOf('refine')]) assert.ok(briefOf({ use: d.id }, () => undefined).trim(), d.id);
  const set = { 'dev.tests': { model: 'claude-opus-5.5', agent: 'Acme Tester' } };
  assert.equal(briefOf({ use: 'dev.tests' }, () => undefined, set), 'Acme Tester, Opus 5.5');
  assert.equal(briefOf({ use: 'dev.tests', with: { model: 'Claude Haiku 5.5' } }, () => undefined, set), 'Acme Tester, Haiku 5.5', 'its own choice comes first');
  assert.equal(modelName('claude-sonnet-5.5'), 'Sonnet 5.5');
  assert.equal(briefOf({ use: 'if.ticket', with: { if: ['title contains [SPIKE]', 'priority is Low'], match: 'any' } }, () => undefined), 'Has [SPIKE] or priority is Low');
  assert.deepEqual([quickField({ use: 'dev.tests' }), quickField({ use: 'on.tag' }), quickField({ use: 'write.move' }), quickField({ use: 'on.time' })], ['model', 'tags', 'to', undefined]);
});

test('what a person typed is never markup on the canvas', () => {
  const f: FlowFile = { jobsFlow: 1, id: 'x', name: 'x', steps: { start: { use: 'on.tag', with: { tags: ['ready'] } }, ask: { use: 'ask.go-on', with: { question: '<img src=x onerror=1>' } } }, links: ['start -> ask'], limits: { again: 'skip', runsPerHour: 1 } };
  const html = drawCanvas({ flow: f, links: linksOf(f), at: layout(f, linksOf(f)), sel: [], flowName: () => '<b>' } as unknown as Parameters<typeof drawCanvas>[0]);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /&lt;img src=x/);
});
