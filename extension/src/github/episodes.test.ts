// EpisodeReporter: one report per topic per episode of trouble, ended by a clean answer (T1 of the 2.0.0 tech-debt tests).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResilienceEvent, ResilienceSink } from '../resilience/report.js';
import { EpisodeReporter } from './episodes.js';

function recorder(): { sink: ResilienceSink; events: ResilienceEvent[] } {
  const events: ResilienceEvent[] = [];
  return { sink: { report: (e) => void events.push(e) }, events };
}

test('the first report of a topic is filed, the same topic again files nothing', () => {
  const { sink, events } = recorder();
  const r = new EpisodeReporter('github', sink);
  assert.equal(r.file('access', { outcome: 'gave-up' }), true);
  assert.equal(r.file('access', { outcome: 'gave-up' }), false);
  assert.equal(r.file('access', { outcome: 'gave-up' }), false);
  assert.equal(events.length, 1);
});

test('settle re-opens every topic: the next trouble is reported again', () => {
  const { sink, events } = recorder();
  const r = new EpisodeReporter('jira', sink);
  r.file('html', { outcome: 'gave-up' });
  r.file('html', { outcome: 'gave-up' });
  r.settle();
  assert.equal(r.file('html', { outcome: 'gave-up' }), true);
  assert.equal(events.length, 2);
});

test('different topics are separate episodes', () => {
  const { sink, events } = recorder();
  const r = new EpisodeReporter('github', sink);
  r.file('access', { outcome: 'gave-up' });
  r.file('html', { outcome: 'gave-up' });
  r.file('transient', { outcome: 'recovered' });
  assert.deepEqual(
    events.map((e) => e.kind),
    ['github_access', 'github_html', 'github_transient'],
  );
});

test('the kind is <service>_<topic> and the rest of the event is passed through', () => {
  const { sink, events } = recorder();
  new EpisodeReporter('jira', sink).file('rate_limit', { outcome: 'gave-up', attempts: 3, sample: 'HTTP 429', stage: 'rate-limit', via: 'none' });
  assert.deepEqual(events, [{ kind: 'jira_rate_limit', outcome: 'gave-up', attempts: 3, sample: 'HTTP 429', stage: 'rate-limit', via: 'none' }]);
});

test('a throwing sink is swallowed, and the episode still counts as open', () => {
  const r = new EpisodeReporter('github', {
    report: () => {
      throw new Error('disk full');
    },
  });
  assert.doesNotThrow(() => r.file('access', { outcome: 'gave-up' }));
  assert.equal(r.file('access', { outcome: 'gave-up' }), false);
});

test('fromHttp: recovered goes via retry, gave-up via none, with the status word and the stage', () => {
  const { sink, events } = recorder();
  const r = new EpisodeReporter('github', sink);
  r.fromHttp({ topic: 'transient', outcome: 'recovered', attempts: 2, sample: 'HTTP 502' });
  r.fromHttp({ topic: 'rate_limit', outcome: 'gave-up', attempts: 1, sample: 'HTTP 429', stage: 'rate-limit' });
  assert.deepEqual(events, [
    { kind: 'github_transient', outcome: 'recovered', attempts: 2, via: 'retry', sample: 'HTTP 502' },
    { kind: 'github_rate_limit', outcome: 'gave-up', attempts: 1, via: 'none', sample: 'HTTP 429', stage: 'rate-limit' },
  ]);
});

test('the two services keep their own episodes', () => {
  const { sink, events } = recorder();
  new EpisodeReporter('jira', sink).file('access', { outcome: 'gave-up' });
  new EpisodeReporter('github', sink).file('access', { outcome: 'gave-up' });
  assert.equal(events.length, 2);
});

test('a Confluence episode is filed under the confluence_* kinds, never jira_*, and every one of the four is a known kind', async () => {
  const { RESILIENCE_KINDS } = await import('../resilience/report.js');
  const { sink, events } = recorder();
  const r = new EpisodeReporter('confluence', sink);
  for (const topic of ['transient', 'rate_limit', 'html', 'access'] as const) r.file(topic, { outcome: 'gave-up' });
  assert.deepEqual(events.map((e) => e.kind), ['confluence_transient', 'confluence_rate_limit', 'confluence_html', 'confluence_access']);
  for (const e of events) assert.ok((RESILIENCE_KINDS as readonly string[]).includes(e.kind), e.kind);
});
