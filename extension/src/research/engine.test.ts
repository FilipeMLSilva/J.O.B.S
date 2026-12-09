// C5: docs generate shows its cost before every model call. The sidecar's own
// gate is covered in Rust (research_rpc.rs); here the extension side proves it
// quotes first, asks, and only sends `confirmedPlan` after an explicit yes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScriptedSidecar } from '../inbox/fakePorts.js';
import { ResearchEngine } from './engine.js';
import { FakeResearchUi } from './fakePorts.js';
import { formatArchive, formatCost, formatDocsStatus, PRICE_LINE } from './format.js';
import type { ArchiveAnswer, GenerateCost } from './ports.js';

const cost: GenerateCost = { modelRequests: 1, inputChars: 12345, outputChars: null, price: 'unavailable', files: ['a.ts', 'b.tsx'], filesSkippedForSecrets: 0 };
const quote = { status: 'needs_confirmation', modelCalls: 0, planId: 'plan-1', cost };
const generated = {
  status: 'generated',
  modelCalls: 1,
  planId: 'plan-1',
  cost: { ...cost, outputChars: 900 },
  markdown: '# Generated documentation\n\n## Technical\n\nT\n\n## Non-technical\n\nN\n',
};

function build(answers: Record<string, unknown>, ui: { confirm?: boolean; text?: string } = {}, root: string | null = '/ws', maxContextChars?: () => number | undefined) {
  const events: string[] = [];
  const base = new ScriptedSidecar(answers);
  // Log every request into the same ordered event list as the confirmation.
  const sidecar = {
    calls: base.calls,
    async request<T = unknown>(method: string, params: unknown): Promise<T> {
      const p = params as { confirmedPlan?: string };
      events.push(method === 'docs/generate' ? (p.confirmedPlan ? 'generate(confirmed)' : 'generate(quote)') : method);
      return base.request<T>(method, params);
    },
  };
  const fake = new FakeResearchUi(events, ui);
  const engine = new ResearchEngine({
    sidecar,
    degraded: () => undefined,
    ui: fake,
    storagePath: '/store',
    workspaceRoot: () => root ?? undefined,
    limits: () => ({ maxModelRequestsPerRun: 25, maxModelRequestsPerDay: 300 }),
    maxContextChars,
  });
  return { engine, sidecar, events, ui: fake };
}

test('the cost is shown, and confirmed, before any generate call that could reach the model', async () => {
  const { engine, events, ui, sidecar } = build({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? generated : quote) }, { confirm: true });
  const r = await engine.generateDocs();
  assert.deepEqual(r, { kind: 'generated', modelCalls: 1 });
  assert.deepEqual(events, ['generate(quote)', 'confirmCost', 'generate(confirmed)']);
  // the cost text shown is the quote's own figures, in counted units
  assert.match(ui.costs[0], /1 model request/);
  assert.match(ui.costs[0], /12,345 characters/);
  assert.match(ui.costs[0], /2 files/);
  assert.ok(ui.costs[0].includes(PRICE_LINE));
  // the confirmation echoes exactly the quoted plan id
  const confirmedCall = sidecar.calls[1].params as { confirmedPlan: string };
  assert.equal(confirmedCall.confirmedPlan, 'plan-1');
  assert.equal(ui.shown.length, 1);
  assert.ok(ui.shown[0].includes('## Technical') && ui.shown[0].includes('## Non-technical'));
  console.log('docs generate (extension): cost shown before 1/1 confirmed generate calls');
});

test('declining the cost sends nothing: no confirmed generate call is ever made', async () => {
  const { engine, events, ui } = build({ 'docs/generate': quote }, { confirm: false });
  assert.deepEqual(await engine.generateDocs(), { kind: 'declined' });
  assert.deepEqual(events, ['generate(quote)', 'confirmCost']);
  assert.equal(ui.shown.length, 0);
});

test('a sidecar that skips the quote is not trusted: no confirmation prompt, nothing shown as generated', async () => {
  const { engine, events, ui } = build({ 'docs/generate': generated }, { confirm: true });
  const r = await engine.generateDocs();
  assert.equal(r.kind, 'not_generated');
  assert.deepEqual(events, ['generate(quote)']);
  assert.equal(ui.shown.length, 0);
});

test('files that changed after the quote end with a warning and no document', async () => {
  const { engine, ui } = build({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? { ...quote, changedSinceQuote: true } : quote) }, { confirm: true });
  const r = await engine.generateDocs();
  assert.equal(r.kind, 'not_generated');
  assert.equal(ui.shown.length, 0);
  assert.match(ui.messages.at(-1)?.text ?? '', /changed after the cost was shown/);
});

test('budget, model and unreadable endings each say why and write nothing', async () => {
  for (const status of ['budget_stopped', 'model_unavailable', 'unreadable', 'refused']) {
    const { engine, ui } = build(
      { 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? { status, message: 'm', budget: { reason: 'per-day limit' } } : quote) },
      { confirm: true },
    );
    const r = await engine.generateDocs();
    assert.equal(r.kind, 'not_generated', status);
    assert.equal(ui.shown.length, 0, status);
  }
});

test('no workspace and a degraded sidecar both stop before any request', async () => {
  const a = build({}, {}, null);
  assert.equal((await a.engine.generateDocs()).kind, 'refused');
  assert.equal(a.sidecar.calls.length, 0);

  const events: string[] = [];
  const sidecar = new ScriptedSidecar({});
  const engine = new ResearchEngine({
    sidecar,
    degraded: () => ({ refusalFor: () => 'The sidecar is not running.' }),
    ui: new FakeResearchUi(events),
    storagePath: '/s',
    workspaceRoot: () => '/ws',
    limits: () => ({ maxModelRequestsPerRun: 1, maxModelRequestsPerDay: 1 }),
  });
  assert.deepEqual(await engine.generateDocs(), { kind: 'refused', reason: 'The sidecar is not running.' });
  assert.equal(sidecar.calls.length, 0);
});

test('the cost text never invents a price, and a missing quote reads unavailable', () => {
  assert.ok(!/[$€£]\s?\d/.test(formatCost(cost)));
  assert.match(formatCost(undefined), /unavailable/);
  assert.match(formatCost({ ...cost, filesSkippedForSecrets: 2 }), /2 files were left out because of a probable secret/);
  assert.match(formatCost({ ...cost, modelRequests: 2, files: ['a'] }), /2 model requests.*1 file\./);
});

const archive: ArchiveAnswer = {
  query: 'limiter',
  searched: 9,
  totalHits: 2,
  hits: [
    { source: 'ledger', ticketId: 'ABC-1', runId: null, at: 1_700_000_000_000, score: 1, title: 'decision: option:1', snippet: 'limiter looked right' },
    { source: 'trace', ticketId: null, runId: 'run-1', at: null, score: 1, title: 'run run-1', snippet: 'limiter rewrite' },
  ],
  tickets: [{ ticketId: 'ABC-1', hitCount: 1, sources: ['ledger'], lastAt: 1_700_000_000_000 }],
  notes: ['trace x could not be read'],
};

test('archive search asks the sidecar, shows the report and names unreadable sources', async () => {
  const { engine, ui, sidecar } = build({ 'research/archive': archive });
  const answer = await engine.searchArchive('  limiter ');
  assert.equal(answer?.totalHits, 2);
  assert.deepEqual(sidecar.calls[0], { method: 'research/archive', params: { storagePath: '/store', query: 'limiter' } });
  assert.match(ui.shown[0], /ABC-1/);
  assert.match(ui.shown[0], /Note: trace x could not be read/);
  assert.match(formatArchive({ ...archive, totalHits: 0, hits: [], tickets: [], notes: [] }), /Nothing in the archive matches/);
});

test('a dismissed or empty search box searches nothing', async () => {
  const a = build({ 'research/archive': archive }, { text: undefined });
  assert.equal(await a.engine.searchArchive(), undefined);
  const b = build({ 'research/archive': archive }, { text: '   ' });
  assert.equal(await b.engine.searchArchive(), undefined);
  assert.equal(a.sidecar.calls.length + b.sidecar.calls.length, 0);
});

test('docs status shows the index status and the verify result, and warns when verify finds drift', async () => {
  const status = { lastIndexed: '2026-10-01T09:00:00Z', fileCount: 3, chunkCount: 10, staleCount: 0 };
  const ok = build({ 'docs/status': status, 'docs/verify': { ok: true, summary: 'The docs index is consistent: 3 file(s) checked.' } });
  await ok.engine.docsStatus();
  assert.equal(ok.ui.messages[0].level, 'info');
  assert.match(ok.ui.messages[0].text, /3 files, 10 chunks, last indexed 2026-10-01T09:00:00Z, 0 stale/);

  const drift = build({ 'docs/status': { ...status, staleCount: 2 }, 'docs/verify': { ok: false, summary: 'needs attention' } });
  await drift.engine.docsStatus();
  assert.equal(drift.ui.messages[0].level, 'warn');

  const down = build({ 'docs/status': new Error('sidecar down'), 'docs/verify': new Error('sidecar down') });
  await down.engine.docsStatus();
  assert.equal(down.ui.messages[0].level, 'warn');
  assert.match(down.ui.messages[0].text, /unavailable/);
  assert.match(formatDocsStatus(undefined, undefined), /unavailable/);
});

test('D7/D5: both generate calls carry the budget limits and the context cap', async () => {
  const { engine, sidecar } = build(
    { 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? generated : quote) },
    { confirm: true },
    '/ws',
    () => 6000,
  );
  await engine.generateDocs();
  for (const call of sidecar.calls) {
    const p = call.params as Record<string, unknown>;
    assert.equal(p.maxContextChars, 6000);
    assert.equal(p.maxModelRequestsPerRun, 25);
    assert.equal(p.maxModelRequestsPerDay, 300);
  }
});

test('with no cap setting nothing is sent, so the sidecar default applies', async () => {
  const { engine, sidecar } = build({ 'docs/generate': quote }, { confirm: false });
  await engine.generateDocs();
  assert.equal('maxContextChars' in (sidecar.calls[0].params as object), false);
});

// ---- R9: docs for the files a pipeline run touched

function forFiles(answers: Record<string, unknown>, yes: boolean) {
  const { engine, sidecar, events } = build(answers, { confirm: true });
  const asked: GenerateCost[] = [];
  const run = () =>
    engine.generateForFiles({
      files: ['src/a.ts'],
      workspaceRoot: '/wt',
      confirm: async (c) => {
        events.push('confirm');
        asked.push(c);
        return yes;
      },
    });
  return { run, events, sidecar, asked };
}

test('R9: generateForFiles quotes with the files, asks with the quoted cost, and only then sends the plan id', async () => {
  const t = forFiles({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? generated : quote) }, true);
  const r = await t.run();
  assert.equal(r.kind, 'generated');
  assert.equal(r.kind === 'generated' ? r.markdown : '', generated.markdown);
  assert.deepEqual(t.events, ['generate(quote)', 'confirm', 'generate(confirmed)']);
  assert.deepEqual(t.asked, [cost]);
  const calls = t.sidecar.calls.filter((c) => c.method === 'docs/generate').map((c) => c.params as { files?: string[]; workspaceRoot?: string; confirmedPlan?: string });
  assert.deepEqual(calls.map((c) => c.files), [['src/a.ts'], ['src/a.ts']]);
  assert.ok(calls.every((c) => c.workspaceRoot === '/wt'));
  assert.equal(calls[1]!.confirmedPlan, 'plan-1');
});

test('R9: a decline sends no confirmed call; no_sources never asks', async () => {
  const no = forFiles({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? generated : quote) }, false);
  assert.equal((await no.run()).kind, 'declined');
  assert.deepEqual(no.events, ['generate(quote)', 'confirm']);
  const none = forFiles({ 'docs/generate': { status: 'no_sources', modelCalls: 0 } }, true);
  assert.equal((await none.run()).kind, 'no_sources');
  assert.deepEqual(none.events, ['generate(quote)']);
});

test('R9: a sidecar that skips the quote is not trusted, and an ending that is not generated says why', async () => {
  const skip = forFiles({ 'docs/generate': generated }, true);
  const r = await skip.run();
  assert.equal(r.kind, 'not_generated');
  assert.ok(!skip.events.includes('confirm'));
  const stopped = forFiles({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? { status: 'budget_stopped', modelCalls: 0, budget: { reason: 'cap' } } : quote) }, true);
  const s = await stopped.run();
  assert.equal(s.kind, 'not_generated');
  assert.match(s.kind === 'not_generated' ? s.message : '', /cap/);
});

// ---- R9: the existing generator, one plan per touched file

function each(answers: Record<string, unknown>, yes = true) {
  const { engine, sidecar, events } = build(answers, { confirm: true });
  const asked: { files: string[]; modelRequests: number; inputChars: number }[] = [];
  const run = (files: string[]) =>
    engine.generateEach({ files, workspaceRoot: '/wt', confirm: async (c) => (events.push('confirm'), asked.push(c), yes) });
  const docCalls = () => sidecar.calls.filter((c) => c.method === 'docs/generate').map((c) => c.params as { files?: string[]; confirmedPlan?: string });
  return { run, events, asked, docCalls };
}
const planFor = (p: unknown) => `plan-${(p as { files: string[] }).files[0]}`;
const quoteEach = (p: unknown) => ((p as { files: string[] }).files[0] === 'gone.ts' ? { status: 'no_sources', modelCalls: 0 } : { status: 'needs_confirmation', modelCalls: 0, planId: planFor(p), cost: { ...cost, files: (p as { files: string[] }).files, inputChars: 100 } });

test('R9 each: every file is quoted on its own, the person is asked ONCE with the sum, and only a yes sends each plan id back', async () => {
  const t = each({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? { ...generated, markdown: `# doc for ${(p as { files: string[] }).files[0]}` } : quoteEach(p)) });
  const r = await t.run(['a.ts', 'gone.ts', 'b.ts']);
  assert.equal(r.kind, 'done');
  assert.deepEqual(t.asked, [{ files: ['a.ts', 'b.ts'], modelRequests: 2, inputChars: 200 }], 'gone.ts costs nothing and is left out');
  assert.deepEqual(t.events, ['generate(quote)', 'generate(quote)', 'generate(quote)', 'confirm', 'generate(confirmed)', 'generate(confirmed)']);
  assert.deepEqual(t.docCalls().filter((c) => c.confirmedPlan).map((c) => [c.files, c.confirmedPlan]), [[['a.ts'], 'plan-a.ts'], [['b.ts'], 'plan-b.ts']]);
  assert.deepEqual(r.kind === 'done' ? r.docs.map((d) => d.file) : [], ['a.ts', 'b.ts']);
  assert.equal(r.kind === 'done' ? r.docs[1]!.markdown : '', '# doc for b.ts');
});

test('each: a file the sidecar had to cut is reported on its document (shown and total characters), the others carry no cut', async () => {
  const cutOf = (f: string) => (f === 'big.ts' ? [{ file: 'big.ts', shownChars: 45_000, totalChars: 150_000 }] : []);
  const t = each({
    'docs/generate': (p: unknown) => {
      const f = (p as { files: string[] }).files[0]!;
      return (p as { confirmedPlan?: string }).confirmedPlan ? { ...generated, cost: { ...cost, files: [f], outputChars: 9, cut: cutOf(f) }, markdown: `# doc for ${f}` } : { ...quoteEach(p), cost: { ...cost, files: [f], cut: cutOf(f) } };
    },
  });
  const r = await t.run(['a.ts', 'big.ts']);
  assert.deepEqual(r.kind === 'done' ? r.docs.map((d) => [d.file, d.cut]) : r, [['a.ts', undefined], ['big.ts', { shownChars: 45_000, totalChars: 150_000 }]]);
});

test('R9 each: a decline sends no confirmed call; nothing documentable never asks; one failing file does not stop the others; a budget stop marks the rest', async () => {
  const no = each({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? generated : quoteEach(p)) }, false);
  assert.equal((await no.run(['a.ts'])).kind, 'declined');
  assert.equal(no.docCalls().filter((c) => c.confirmedPlan).length, 0);
  const none = each({ 'docs/generate': { status: 'no_sources', modelCalls: 0 } });
  assert.equal((await none.run(['gone.ts'])).kind, 'no_sources');
  assert.deepEqual(none.events, ['generate(quote)']);
  const flaky = each({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? ((p as { files: string[] }).files[0] === 'a.ts' ? { status: 'unreadable', message: 'bad answer' } : generated) : quoteEach(p)) });
  const r = await flaky.run(['a.ts', 'b.ts']);
  assert.deepEqual(r.kind === 'done' ? r.docs.map((d) => [d.file, Boolean(d.markdown), d.message]) : [], [['a.ts', false, 'bad answer'], ['b.ts', true, undefined]]);
  const budget = each({ 'docs/generate': (p: unknown) => ((p as { confirmedPlan?: string }).confirmedPlan ? { status: 'budget_stopped', modelCalls: 0, budget: { reason: 'cap' } } : quoteEach(p)) });
  const b = await budget.run(['a.ts', 'b.ts']);
  assert.deepEqual(b.kind === 'done' ? b.docs.map((d) => d.file) : [], ['a.ts', 'b.ts']);
  assert.match(b.kind === 'done' ? (b.docs[1]!.message ?? '') : '', /budget stopped/);
  assert.equal(budget.docCalls().filter((c) => c.confirmedPlan).length, 1, 'no request after the stop');
});
