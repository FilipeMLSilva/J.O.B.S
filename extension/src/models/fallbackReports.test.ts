// the design notes F5 (r04): a mechanical fallback writes a report even though the fallback worked.
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { NO_REPORTS, setResilienceSink, type ResilienceEvent } from '../resilience/report.js';
import { lightPrescreen } from './prescreen.js';
import { EventSummarizer } from './summarize.js';

afterEach(() => setResilienceSink(NO_REPORTS));

test('the summary falls back to the template and a summary_template report is written, for a refusal and for a throw', async () => {
  const seen: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void seen.push(e) });
  const events = [{ type: 'approved', item: 'o/r#7', title: 'Fix', summary: 'PR 7 was approved', tone: 'good_news' }] as never[];
  const refused = new EventSummarizer({ maxChars: () => 4000, log: () => undefined, ask: { ask: async () => ({ ok: false, status: 'failed', message: 'No summarize model is available in Copilot (tried claude-haiku-5.5, claude-haiku-4.5).' }) } } as never);
  assert.deepEqual(await refused.apply(events), events);
  const thrown = new EventSummarizer({ maxChars: () => 4000, log: () => undefined, ask: { ask: async () => { throw new Error('boom'); } } } as never);
  assert.deepEqual(await thrown.apply(events), events);
  assert.equal(seen.length, 2);
  assert.deepEqual([seen[0]!.kind, seen[0]!.outcome, seen[0]!.via], ['summary_template', 'fell-back', 'template']);
  assert.match(seen[0]!.sample ?? '', /No summarize model is available/);
});

test('a failed light pre-screen is skipped and reported', async () => {
  const seen: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void seen.push(e) });
  const screen = lightPrescreen({ log: () => undefined, ask: { ask: async () => { throw new Error('offline'); } } as never });
  assert.equal(await screen.run({ prTitle: 't', commentsBlock: '', changesBlock: '', ids: [1] }), undefined);
  assert.deepEqual([seen[0]!.kind, seen[0]!.via], ['prescreen_skipped', 'skip']);
});
