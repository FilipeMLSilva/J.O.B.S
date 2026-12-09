// The summarize and light tasks. One request per poll batch, a capped context, a cache by event-set hash, no call
// for nothing, and a logged fallback to the deterministic path on any failure. J13/J14: nothing is extracted from nothing.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FeedEvent } from '../inbox/feedTypes.js';
import type { AskResult } from '../viewers/modelAsk.js';
import type { RoleAsk, RolePromptId } from './ask.js';
import { lightPrescreen, parsePrescreen } from './prescreen.js';
import { buildEventsBlock, EventSummarizer, parseSummaries } from './summarize.js';

function ev(over: Partial<FeedEvent> = {}): FeedEvent {
  return {
    kind: 'pr',
    item: 'ghe.example.test/acme/widget-api#7',
    type: 'ci_failed',
    title: 'Add request logging',
    url: 'https://ghe.example.test/acme/widget-api/pull/7',
    actor: null,
    tone: 'needs_you',
    count: null,
    from: null,
    to: null,
    commits: [],
    files: [],
    additions: 0,
    deletions: 0,
    compared: false,
    summary: 'CI failed on #7 Add request logging: lint.',
    ...over,
  };
}

class FakeAsk implements RoleAsk {
  calls: { prompt: RolePromptId; vars: Record<string, string>; maxValueChars?: number }[] = [];
  constructor(private readonly answer: (vars: Record<string, string>) => AskResult | Promise<AskResult>) {}
  async ask(prompt: RolePromptId, vars: Record<string, string>, opts?: { maxValueChars?: number }): Promise<AskResult> {
    this.calls.push({ prompt, vars, ...(opts?.maxValueChars ? { maxValueChars: opts.maxValueChars } : {}) });
    return this.answer(vars);
  }
}

const good = (n: number, urgency = 'needs_you'): AskResult => ({
  ok: true,
  text: JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ id: i + 1, name: 'CI failed on lint', summary: `#7 failed the lint check (${i + 1}).`, urgency })) }),
});

function rig(answer: (vars: Record<string, string>) => AskResult | Promise<AskResult>, maxChars = 4000) {
  const ask = new FakeAsk(answer);
  const logs: string[] = [];
  const summarizer = new EventSummarizer({ ask, maxChars: () => maxChars, log: (m) => logs.push(m) });
  return { ask, logs, summarizer };
}

test('one request for a whole poll batch, on the event-summary prompt, with the context cap passed down', async () => {
  const r = rig(() => good(3));
  const out = await r.summarizer.apply([ev(), ev({ type: 'approved', tone: 'good_news', summary: 'Approved.' }), ev({ type: 'new_comment', tone: 'info', summary: 'A comment.' })]);
  assert.equal(r.ask.calls.length, 1);
  assert.equal(r.ask.calls[0]!.prompt, 'event-summary');
  assert.equal(r.ask.calls[0]!.maxValueChars, 4000);
  assert.match(r.ask.calls[0]!.vars.EVENTS_BLOCK!, /^\[1\] ci_failed ghe\.example\.test\/acme\/widget-api#7 "Add request logging" \| CI failed on #7/);
  assert.equal(out[0]!.summary, '#7 failed the lint check (1).');
  assert.equal(out[0]!.name, 'CI failed on lint');
});

test('no events means no request, and summaries switch off at 0 characters', async () => {
  const r = rig(() => good(1));
  assert.deepEqual(await r.summarizer.apply([]), []);
  assert.equal(r.ask.calls.length, 0);
  const off = rig(() => good(1), 0);
  const e = ev();
  assert.deepEqual(await off.summarizer.apply([e]), [e]);
  assert.equal(off.ask.calls.length, 0);
});

test('the context is capped: events past the cap keep their template, and the block never exceeds the cap', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ev({ item: `h/o/r#${i + 1}`, summary: `CI failed on #${i + 1}: lint, with a long explanation that fills the line a good deal more.` }));
  const { block, count } = buildEventsBlock(many, 600);
  assert.ok(block.length <= 600, `${block.length}`);
  assert.ok(count > 1 && count < 40);
  const r = rig((v) => good(v.EVENTS_BLOCK!.split('\n').length), 600);
  const out = await r.summarizer.apply(many);
  assert.equal(r.ask.calls.length, 1);
  assert.ok(r.ask.calls[0]!.vars.EVENTS_BLOCK!.length <= 600);
  assert.equal(out[0]!.summary.startsWith('#7 failed'), true);
  assert.equal(out[39]!.summary, many[39]!.summary, 'beyond the cap: the template');
  assert.ok(r.logs.some((l) => /beyond the 600-character context keep their template/.test(l)));
});

test('the same event set is a cache hit: no second request', async () => {
  const r = rig(() => good(2));
  const events = [ev(), ev({ type: 'approved', tone: 'good_news' })];
  const first = await r.summarizer.apply(events);
  const again = await r.summarizer.apply(events.map((e) => ({ ...e, at: 999 })));
  assert.equal(r.ask.calls.length, 1);
  assert.equal(again[0]!.summary, first[0]!.summary);
  assert.ok(r.logs.some((l) => /no request/.test(l)));
  await r.summarizer.apply([ev({ item: 'other#1' })]);
  assert.equal(r.ask.calls.length, 2, 'a different set asks again');
});

test('a refused, failed or unreadable answer falls back to the template and says why', async () => {
  const events = [ev()];
  for (const [answer, why] of [
    [{ ok: false, status: 'budget_stopped', message: 'the model-request budget stopped this request' } as AskResult, /budget_stopped/],
    [{ ok: false, status: 'model_unavailable', message: 'No summarize model is available in Copilot (tried claude-haiku-5.5, claude-haiku-4.5).' } as AskResult, /No summarize model/],
    [{ ok: true, text: 'Sure! Here is a summary of your events.' } as AskResult, /not the JSON/],
    [{ ok: true, text: '' } as AskResult, /not the JSON/],
    [{ ok: true, text: '{"items": []}' } as AskResult, /not the JSON/],
  ] as const) {
    const r = rig(() => answer);
    assert.deepEqual(await r.summarizer.apply(events), events);
    assert.ok(r.logs.some((l) => /template used/.test(l) && why.test(l)), r.logs.join('|'));
  }
  const throwing = rig(() => Promise.reject(new Error('sidecar gone')));
  assert.deepEqual(await throwing.summarizer.apply(events), events);
  assert.ok(throwing.logs.some((l) => /template used \(sidecar gone\)/.test(l)));
});

test('the schema check keeps well-formed items and drops the rest; each dropped one keeps its template', () => {
  const text = JSON.stringify({
    items: [
      { id: 1, name: 'ok', summary: 'Fine.', urgency: 'needs_you' },
      { id: 2, name: 'x', summary: '', urgency: 'info' },
      { id: 3, name: 'x', summary: 'y'.repeat(300), urgency: 'info' },
      { id: 9, name: 'x', summary: 'out of range', urgency: 'info' },
      { id: 4, name: 'x', summary: 'bad urgency', urgency: 'panic' },
      { id: 1, name: 'dup', summary: 'duplicate id', urgency: 'info' },
      'junk',
    ],
  });
  const got = parseSummaries(`Here you go: ${text}`, 4)!;
  assert.deepEqual([...got.keys()], [1]);
  assert.equal(parseSummaries('{"items": "no"}', 4), undefined);
  assert.equal(parseSummaries('', 4), undefined);
});

test('the model can raise an info event but never lowers a tone the diff set', async () => {
  const r = rig(() => good(3, 'info'));
  const out = await r.summarizer.apply([ev({ tone: 'needs_you' }), ev({ tone: 'good_news', type: 'approved' }), ev({ tone: 'info', type: 'new_comment' })]);
  assert.deepEqual(out.map((e) => e.tone), ['needs_you', 'good_news', 'info']);
  const up = rig(() => good(2, 'needs_you'));
  const raised = await up.summarizer.apply([ev({ tone: 'info', type: 'mentioned' }), ev({ tone: 'good_news', type: 'approved' })]);
  assert.deepEqual(raised.map((e) => e.tone), ['needs_you', 'good_news']);
});

// ---- the addressed pre-screen --------------------------------------------------------------------------------------

test('the pre-screen keeps only verdicts for the comments asked about, with a one-line reason', () => {
  const text = '```json\n{"summary":"s","items":[{"id":11,"verdict":"Not addressed","evidence":"No change\\nto the file"},{"id":12,"verdict":"partly","evidence":"x"},{"id":99,"verdict":"addressed","evidence":"stray"},{"id":13,"verdict":"maybe","evidence":"?"}]}\n```';
  const got = parsePrescreen(text, [11, 12, 13])!;
  assert.deepEqual([...got.entries()], [[11, { verdict: 'not', evidence: 'No change to the file' }], [12, { verdict: 'partly', evidence: 'x' }]]);
  assert.equal(parsePrescreen('nothing', [1]), undefined);
});

test('the pre-screen falls back to the deterministic path, logged, when the light model cannot answer', async () => {
  const logs: string[] = [];
  const input = { prTitle: 't', commentsBlock: 'c', changesBlock: 'd', ids: [1] };
  const refused = lightPrescreen({ ask: new FakeAsk(() => ({ ok: false, status: 'model_unavailable', message: 'No light model is available in Copilot (tried claude-haiku-4.5).' })), log: (m) => logs.push(m) });
  assert.equal(await refused.run(input), undefined);
  const garbage = lightPrescreen({ ask: new FakeAsk(() => ({ ok: true, text: 'I think so' })), log: (m) => logs.push(m) });
  assert.equal(await garbage.run(input), undefined);
  assert.equal(logs.filter((l) => /deterministic path is used/.test(l)).length, 2);
  const asked = new FakeAsk(() => ({ ok: true, text: '{"items":[{"id":1,"verdict":"addressed","evidence":"renamed it"}]}' }));
  const fine = await lightPrescreen({ ask: asked, log: () => undefined }).run(input);
  assert.equal(fine?.get(1)?.verdict, 'addressed');
  assert.equal(asked.calls[0]!.prompt, 'addressed-check');
  assert.deepEqual(Object.keys(asked.calls[0]!.vars).sort(), ['CHANGES_BLOCK', 'COMMENTS_BLOCK', 'PR_TITLE']);
});
