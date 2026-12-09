// The double-check (items 14-17). Every port is a fake or a spy; the pass must never throw and never write.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { firstJsonObject } from '../viewers/modelAsk.js';
import {
  MemoryDoubleCheckCache,
  areasOf,
  defaultTestLine,
  keywordsOf,
  lookAtRepo,
  promptVars,
  questionsCommentOf,
  rankFiles,
  runDoubleCheck,
  storyHash,
  summarize,
  untestableReason,
  type DoubleCheckPorts,
  type DoubleCheckStory,
  type Finding,
  type ModelAnswer,
} from './doubleCheck.js';
import type { AccItem } from './extract.js';

const crit = (...texts: string[]): AccItem[] => texts.map((text, i) => ({ id: `c${i + 1}`, text }));

function story(over: Partial<DoubleCheckStory> = {}): DoubleCheckStory {
  return {
    key: 'ABC-1',
    summary: 'Add retries to the sync client',
    description: 'The syncClient must retry when the server is down.',
    criteria: crit('Retries three times with a pause between', 'Logs each retry to the audit log'),
    relatedPrs: [],
    ...over,
  };
}

interface Rig {
  ports: DoubleCheckPorts;
  calls: { checker: number; code: number; model: number; report: string[] };
}

function rig(opts: { checker?: { prompt: string; kind: string }[] | undefined | 'throw' | 'none'; code?: { files: string[]; areas: string[] } | undefined | 'none'; model?: ModelAnswer | 'throw' | 'none'; cache?: boolean } = {}): Rig {
  const calls = { checker: 0, code: 0, model: 0, report: [] as string[] };
  const ports: DoubleCheckPorts = { json: firstJsonObject, now: () => 5000, report: (r) => { calls.report.push(r); } };
  if (opts.checker !== 'none') {
    ports.checker = {
      async find() {
        calls.checker += 1;
        if (opts.checker === 'throw') throw new Error('checker down');
        return opts.checker === undefined && 'checker' in opts ? undefined : (opts.checker as { prompt: string; kind: string }[] | undefined) ?? [];
      },
    };
  }
  if (opts.code !== 'none') {
    ports.code = {
      async look() {
        calls.code += 1;
        return 'code' in opts ? (opts.code as { files: string[]; areas: string[] } | undefined) : { files: ['src/sync/client.ts'], areas: ['src/sync'] };
      },
    };
  }
  if (opts.model !== 'none') {
    ports.model = {
      async ask() {
        calls.model += 1;
        if (opts.model === 'throw') throw new Error('model exploded');
        return (opts.model as ModelAnswer | undefined) ?? { ok: true, text: '{}' };
      },
    };
  }
  if (opts.cache !== false) ports.cache = new MemoryDoubleCheckCache();
  return { ports, calls };
}

const ok = (o: unknown): ModelAnswer => ({ ok: true, text: JSON.stringify(o) });
const total = (c: Rig['calls']): number => c.checker + c.code + c.model;

// --- 14. The cache ---------------------------------------------------------------------------------------------------------

test('a second call returns fromCache and calls NO port; a changed story misses; force bypasses', async () => {
  const r = rig({ model: ok({ findings: [{ text: 'What is a pause?', kind: 'ambiguity', criterion: 1 }] }) });
  const first = await runDoubleCheck(story(), r.ports);
  assert.equal(first.fromCache, undefined);
  const used = total(r.calls);
  assert.ok(used >= 3);
  const second = await runDoubleCheck(story(), r.ports);
  assert.equal(second.fromCache, true);
  assert.equal(total(r.calls), used, 'the cached answer called no port');
  assert.equal(second.at, first.at);

  await runDoubleCheck(story({ description: 'A different description' }), r.ports);
  assert.ok(total(r.calls) > used, 'a changed description misses the cache');
  const afterDesc = total(r.calls);
  await runDoubleCheck(story({ description: 'A different description', criteria: crit('Another criterion entirely') }), r.ports);
  assert.ok(total(r.calls) > afterDesc, 'changed criteria miss the cache');

  const before = total(r.calls);
  const forced = await runDoubleCheck(story({ description: 'A different description', criteria: crit('Another criterion entirely') }), r.ports, { force: true });
  assert.ok(total(r.calls) > before, 'force asks again');
  assert.equal(forced.fromCache, undefined);
});

test('storyHash follows the summary, the description (whitespace aside) and the criteria', () => {
  const a = storyHash(story());
  assert.equal(storyHash(story({ description: '  The syncClient must   retry when the server is down. ' })), a);
  assert.notEqual(storyHash(story({ summary: 'Other' })), a);
  assert.notEqual(storyHash(story({ criteria: crit('x') })), a);
});

test('the cache is per ticket: two tickets with the same text do not share an answer', async () => {
  const r = rig({ model: ok({}) });
  await runDoubleCheck(story({ key: 'ABC-1' }), r.ports);
  const used = total(r.calls);
  const other = await runDoubleCheck(story({ key: 'ABC-2' }), r.ports);
  assert.equal(other.fromCache, undefined);
  assert.ok(total(r.calls) > used);
});

// --- 15. Degradation -------------------------------------------------------------------------------------------------------

const DEGRADED: [string, Rig, RegExp, string][] = [
  ['the model answers ok:false', rig({ model: { ok: false, message: 'quota is spent' } }), /model did not answer \(quota is spent\)/, 'model'],
  ['the model throws', rig({ model: 'throw' }), /model call failed \(model exploded\)/, 'model'],
  ['the model answers unreadable JSON', rig({ model: { ok: true, text: 'sorry, no json here' } }), /could not be read/, 'model'],
  ['there is no model', rig({ model: 'none' }), /no model was available/, 'model'],
  ['the checker cannot run (undefined)', rig({ checker: undefined, model: ok({}) }), /story checker could not run/, 'checker'],
  ['the checker throws', rig({ checker: 'throw', model: ok({}) }), /story checker could not run/, 'checker'],
  ['the code look finds no repository', rig({ code: undefined, model: ok({}) }), /no repository to look at/, ''],
];

for (const [name, r, why, reasons] of DEGRADED) {
  test(`degraded: ${name} - a result, never a throw, start anyway, template test lines, no cache`, async () => {
    const s = story({ criteria: crit('Retries three times with a pause between', 'It loads fast for everyone') });
    const result = await runDoubleCheck(s, r.ports);
    assert.match(result.degraded ?? '', why);
    assert.equal(result.startAnyway, true);
    assert.deepEqual(result.testPlan.map((t) => t.line), ['Check that Retries three times with a pause between', 'Check that It loads fast for everyone'], 'the template lines');
    assert.deepEqual(result.preview.untestable.map((u) => [u.criterionId, /"fast" cannot be measured/.test(u.why)]), [['c2', true]], 'the rules\' untestable list');
    assert.equal(r.calls.report.length, reasons ? 1 : 0, 'one report, or none when only the code look failed');
    if (reasons) assert.match(r.calls.report[0]!, new RegExp(`^${reasons}$`));
    const used = total(r.calls);
    const again = await runDoubleCheck(s, r.ports);
    assert.equal(again.fromCache, undefined, 'a degraded result is not cached');
    assert.ok(total(r.calls) > used, 'the next click asks again');
  });
}

test('both the checker and the model failing report once with only closed reasons', async () => {
  const r = rig({ checker: 'throw', model: 'throw' });
  const result = await runDoubleCheck(story(), r.ports);
  assert.deepEqual(r.calls.report, ['checker+model']);
  assert.ok(!r.calls.report.join().includes('exploded'), 'no error text in the report');
  assert.equal(result.summary.level, 'clear');
});

test('a report that throws never changes the answer', async () => {
  const r = rig({ model: 'throw' });
  r.ports.report = () => { throw new Error('disk full'); };
  const result = await runDoubleCheck(story(), r.ports);
  assert.match(result.degraded ?? '', /model call failed/);
});

test('a healthy run is not degraded, reports nothing and is cached', async () => {
  const r = rig({ model: ok({}) });
  const result = await runDoubleCheck(story(), r.ports);
  assert.equal(result.degraded, undefined);
  assert.deepEqual(r.calls.report, []);
  assert.equal((await runDoubleCheck(story(), r.ports)).fromCache, true);
});

// --- 16. Findings ----------------------------------------------------------------------------------------------------------

test('findings: the checker\'s questions first, then the model\'s, de-duplicated by normalised text', async () => {
  const r = rig({
    checker: [{ prompt: 'Which   server is "down"?', kind: 'term' }, { prompt: 'Add acceptance criteria for timeouts', kind: 'acceptance_criteria' }],
    model: ok({ findings: [{ text: 'which server is down', kind: 'edge-case' }, { text: 'What about a timeout?', kind: 'edge-case', criterion: 1 }, { text: 'Contradiction between 1 and 2', kind: 'contradiction' }] }),
  });
  const result = await runDoubleCheck(story(), r.ports);
  assert.deepEqual(result.findings.map((f) => [f.from, f.kind, f.criterionId]), [
    ['checker', 'undefined-term', undefined],
    ['checker', 'missing-criterion', undefined],
    ['model', 'edge-case', 'c1'],
    ['model', 'contradiction', undefined],
  ]);
  assert.equal(result.summary.open, 4);
});

test('an out-of-range or non-integer criterion becomes a general finding; an unknown kind becomes an ambiguity', async () => {
  const r = rig({
    model: ok({ findings: [
      { text: 'zero', criterion: 0 }, { text: 'three', criterion: 3 }, { text: 'fraction', criterion: 1.5 }, { text: 'string', criterion: '1' }, { text: 'good', criterion: 2, kind: 'edge-case' }, { text: 'weird kind', kind: 'poetry' },
    ] }),
  });
  const result = await runDoubleCheck(story(), r.ports);
  assert.deepEqual(result.findings.map((f) => [f.text, f.criterionId, f.kind]), [
    ['zero', undefined, 'ambiguity'],
    ['three', undefined, 'ambiguity'],
    ['fraction', undefined, 'ambiguity'],
    ['string', undefined, 'ambiguity'],
    ['good', 'c2', 'edge-case'],
    ['weird kind', undefined, 'ambiguity'],
  ]);
});

test('the caps: 12 findings from the model and 8 untestable lines', async () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ text: `Question number ${i}`, kind: 'ambiguity' }));
  const crits = crit(...Array.from({ length: 12 }, (_, i) => `Criterion text number ${i}`));
  const r = rig({ model: ok({ findings: many, untestable: crits.map((_, i) => ({ criterion: i + 1, why: 'vague' })) }) });
  const result = await runDoubleCheck(story({ criteria: crits }), r.ports);
  assert.equal(result.findings.length, 12);
  assert.equal(result.preview.untestable.length, 8);
});

test('the model\'s plan and untestable list win over the template and the rules; a missing line falls back per criterion', async () => {
  const r = rig({ model: ok({ plan: [{ criterion: 1, line: 'Kill the server and watch three attempts' }, { criterion: 1, line: 'duplicate ignored' }], untestable: [{ criterion: 2, why: 'which log?' }], areas: ['src/sync', 'docs'] }) });
  const result = await runDoubleCheck(story(), r.ports);
  assert.deepEqual(result.testPlan, [{ criterionId: 'c1', line: 'Kill the server and watch three attempts' }, { criterionId: 'c2', line: 'Check that Logs each retry to the audit log' }]);
  assert.deepEqual(result.preview.untestable, [{ criterionId: 'c2', text: 'Logs each retry to the audit log', why: 'which log?' }]);
  assert.deepEqual(result.preview.areas, ['src/sync', 'docs'], 'code areas first (deduped with the model\'s)');
  assert.deepEqual(result.preview.files, ['src/sync/client.ts']);
});

test('summarize: 0 is "Clear to start" small and green; 1 is "1 open question" large and warn; 2 is plural', () => {
  assert.deepEqual(summarize(0), { open: 0, level: 'clear', label: 'Clear to start', weight: 'small', tone: 'good' });
  assert.deepEqual(summarize(1), { open: 1, level: 'questions', label: '1 open question', weight: 'large', tone: 'warn' });
  assert.equal(summarize(2).label, '2 open questions');
});

test('the summary counts the checker\'s findings, not only the model\'s', async () => {
  const r = rig({ checker: [{ prompt: 'Only the checker asks this', kind: 'vague' }], model: ok({}) });
  const result = await runDoubleCheck(story(), r.ports);
  assert.equal(result.summary.open, 1);
  assert.equal(result.summary.label, '1 open question');
  assert.match(result.questionsComment, /Only the checker asks this/);
});

test('a clear story has an empty comment, startAnyway, and writes nothing (no port has a write)', async () => {
  const r = rig({ model: ok({}) });
  const result = await runDoubleCheck(story(), r.ports);
  assert.deepEqual([result.summary.level, result.questionsComment, result.startAnyway], ['clear', '', true]);
});

// --- 17. The pure helpers --------------------------------------------------------------------------------------------------

test('questionsCommentOf numbers criteria and is empty with no findings', () => {
  const c = crit('one', 'two');
  assert.equal(questionsCommentOf([], c), '');
  const f: Finding[] = [{ kind: 'ambiguity', criterionId: 'c2', text: 'What is two?', from: 'model' }, { kind: 'edge-case', text: 'Edge?', from: 'checker' }, { kind: 'ambiguity', criterionId: 'zzz', text: 'Gone', from: 'model' }];
  assert.equal(
    questionsCommentOf(f, c),
    ['Before this story goes into development, a check of the story and its acceptance criteria against the code left 3 points open. Could you answer them here, or update the story, so it can be built as you intend?', '', '**Open questions**', '', '1. (criterion 2) What is two?', '2. Edge?', '3. Gone'].join('\n'),
  );
});

test('defaultTestLine: Gherkin runs the scenario, plain text becomes a check, the modal verb is dropped', () => {
  assert.equal(defaultTestLine({ id: 'a', text: 'Given a user\nWhen they log in\nThen they see home' }), 'Run the scenario: Given a user, When they log in, Then they see home');
  assert.equal(defaultTestLine({ id: 'a', text: 'The system should retry three times.' }), 'Check that retry three times');
  assert.equal(defaultTestLine({ id: 'a', text: 'Logs each retry' }), 'Check that Logs each retry');
  assert.ok(defaultTestLine({ id: 'a', text: 'x'.repeat(500) }).length <= 200);
});

test('untestableReason flags vague words, "etc." and very short text; clear text gives undefined', () => {
  assert.match(untestableReason('The page loads fast for everyone')!, /"fast" cannot be measured/);
  assert.match(untestableReason('Supports csv, json, etc.')!, /"etc" cannot be measured/);
  assert.match(untestableReason('short')!, /too short/);
  assert.equal(untestableReason('Returns HTTP 429 after 100 requests per minute'), undefined);
});

test('keywordsOf ranks identifiers first, drops stopwords and short words', () => {
  const k = keywordsOf({ summary: 'The user should see the syncClient retry', description: 'because there is a retry_count and Dashboard widgets', criteria: crit('Uses sync.client always') });
  assert.deepEqual(k.slice(0, 3).sort(), ['retry_count', 'sync.client', 'syncclient']);
  assert.ok(!k.includes('should') && !k.includes('because') && !k.includes('user'));
  assert.ok(k.indexOf('dashboard') > 2, 'plain words rank after identifiers');
  assert.ok(keywordsOf({ summary: 'aaaa bbbbbb cccccc dddddd eeeeee ffffff gggggg hhhhhh', description: '', criteria: [] }).length <= 6);
});

test('rankFiles weights path hits 2 and grep hits 1, and skips node_modules, lockfiles and images', () => {
  const paths = ['src/sync/client.ts', 'src/other.ts', 'node_modules/sync/index.js', 'package-lock.json', 'docs/sync.png', 'src/sync/util.ts'];
  const hits = new Map([['sync', ['src/other.ts', 'node_modules/x.js', 'package-lock.json', 'src/sync/client.ts']]]);
  const ranked = rankFiles(paths, hits, ['sync']);
  assert.deepEqual(ranked, ['src/sync/client.ts', 'src/sync/util.ts', 'src/other.ts']);
  assert.equal(rankFiles(paths, new Map(), ['sync'], 1).length, 1);
});

test('areasOf groups by the first two folders, most files first', () => {
  assert.deepEqual(areasOf(['src/sync/a.ts', 'src/sync/b.ts', 'src/ui/x.ts', 'README.md', 'src/sync/deep/c.ts']), ['src/sync', '(repository root)', 'src/ui']);
  assert.deepEqual(areasOf(['a/x.ts']), ['a']);
});

test('lookAtRepo: no terms gives empty lists, an empty repo gives undefined, a failing grep is skipped', async () => {
  const repo = { files: async () => ['src/sync/client.ts'], grep: async (t: string): Promise<string[]> => { if (t === 'bad') throw new Error('x'); return ['src/sync/client.ts']; } };
  assert.deepEqual(await lookAtRepo(repo, []), { files: [], areas: [] });
  assert.equal(await lookAtRepo({ files: async () => [], grep: async () => [] }, ['sync']), undefined);
  assert.deepEqual(await lookAtRepo(repo, ['bad', 'client']), { files: ['src/sync/client.ts'], areas: ['src/sync'] });
});

test('promptVars numbers criteria 1..n in the same order the parser maps them back', async () => {
  const s = story({ criteria: crit('First', 'Second\nwith a second line'), relatedPrs: [{ number: 7, title: 'WIP', repo: 'acme/widget-api' }] });
  const vars = promptVars(s, [{ prompt: 'Q one', kind: 'term' }], { files: ['src/a.ts'], areas: ['src'] });
  assert.equal(vars.CRITERIA_BLOCK, '1. First\n2. Second / with a second line');
  assert.match(vars.CHECKER_BLOCK!, /- Q one/);
  assert.match(vars.CODE_BLOCK!, /- src\/a\.ts/);
  assert.match(vars.CODE_BLOCK!, /- #7 WIP \(acme\/widget-api\)/);
  assert.equal(promptVars(story({ criteria: [] }), [], undefined).CRITERIA_BLOCK, '(none written down)');
  // Round trip: the model says "criterion 2" and the finding points at the second criterion's id.
  const r = rig({ model: ok({ findings: [{ text: 'About the second', criterion: 2 }] }) });
  const result = await runDoubleCheck(s, r.ports);
  assert.equal(result.findings[0]!.criterionId, 'c2');
});
