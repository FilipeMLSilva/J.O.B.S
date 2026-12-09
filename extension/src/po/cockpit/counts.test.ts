// The Overview's counts and the fetch policy: configured projects only, one tiny search per bucket, kept for a few minutes, forced by Refresh.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { JiraSearchQuery } from '../../jira/types.js';
import { DEFAULT_PO_LIFECYCLE } from '../actions/lifecycleConfig.js';
import { bucketJql, BUCKETS, COUNTS_TTL_MS, fetchPlan, OverviewCounts, readProjectCounts, type ProjectsRead } from './counts.js';

const jira = (calls: JiraSearchQuery[], fail?: (jql: string) => boolean) => ({
  search: async (q: JiraSearchQuery) => {
    calls.push(q);
    if (fail?.(q.jql)) throw new Error('Jira said no');
    return { startAt: 0, maxResults: 0, total: q.jql.length % 7, issues: [] };
  },
  projects: async () => [{ key: 'SHOP', name: 'checkout' }, { key: 'OTHER', name: 'not configured' }],
});

test('fetch plan: counts for the configured projects only (clean keys, no duplicates); detail only for expanded ones among them', () => {
  assert.deepEqual(fetchPlan(['shop', 'BILL', 'SHOP', 'x y', "A'; DROP"], []), { counts: ['SHOP', 'BILL'], detail: [] });
  assert.deepEqual(fetchPlan(['SHOP', 'BILL'], ['BILL', 'OTHER']), { counts: ['SHOP', 'BILL'], detail: ['BILL'] });
});

test('bucket JQL: five buckets per project, the lifecycle name quoted, a bad key refused', () => {
  const all = BUCKETS.map((b) => bucketJql('SHOP', b, DEFAULT_PO_LIFECYCLE)!);
  assert.ok(all.every((q) => q.startsWith('project = SHOP AND ')));
  assert.match(all[1]!, /labels = "backlog-ready"/);
  assert.match(all[0]!, /labels != "backlog-ready"/);
  assert.match(all[4]!, /resolved >= -30d/);
  // Ready is a status list (the lifecycle's own plus the boards' Ready columns, when known)
  assert.equal(bucketJql('SHOP', 'ready', { mode: 'statuses', backlogReady: 'Ready to Do' }), 'project = SHOP AND status in ("Ready to Do")');
  assert.match(bucketJql('SHOP', 'ready', { ...DEFAULT_PO_LIFECYCLE, readyStatuses: ['Prioritized'] })!, /\(labels = "backlog-ready" OR status in \("Prioritized"\)\) AND statusCategory = "To Do"/);
  assert.match(bucketJql('SHOP', 'backlog', { ...DEFAULT_PO_LIFECYCLE, readyStatuses: ['Prioritized'] })!, /AND status not in \("Prioritized"\)$/);
  assert.equal(bucketJql('SHOP" OR 1=1', 'ready', DEFAULT_PO_LIFECYCLE), undefined);
  assert.match(bucketJql('SHOP', 'ready', { mode: 'labels', backlogReady: 'a"b' })!, /labels = "ab"/);
});

test('read: five count-only searches per configured project; names only for configured projects; a failing project is reported, the others stay', async () => {
  const calls: JiraSearchQuery[] = [];
  const r = await readProjectCounts({ jira: jira(calls, (q) => q.includes('project = BILL')), projects: ['SHOP', 'BILL'], lifecycle: DEFAULT_PO_LIFECYCLE, now: () => 5 });
  assert.equal(calls.length, 10);
  assert.ok(calls.every((c) => c.maxResults === 0), 'no issue bodies are fetched');
  assert.deepEqual(Object.keys(r.counts), ['SHOP']);
  assert.deepEqual(r.names, { SHOP: 'checkout' });
  assert.match(r.failed.BILL!, /Jira said no/);
  const none = await readProjectCounts({ jira: jira(calls), projects: [], lifecycle: DEFAULT_PO_LIFECYCLE, now: () => 5 });
  assert.equal(calls.length, 10, 'no project, no request');
  assert.deepEqual(none.counts, {});
});

test('kept for a few minutes: a second get is free, Refresh (force) or a changed project list re-reads, a read in flight is joined', async () => {
  let n = 0;
  let now = 0;
  const read = (): ProjectsRead => ({ counts: {}, names: {}, at: now, failed: {} });
  const c = new OverviewCounts(async () => (n++, read()), () => now);
  await Promise.all([c.get(['SHOP']), c.get(['SHOP'])]);
  assert.equal(n, 1);
  await c.get(['SHOP']);
  assert.equal(n, 1);
  now = COUNTS_TTL_MS - 1;
  await c.get(['SHOP']);
  assert.equal(n, 1);
  await c.get(['SHOP'], true);
  assert.equal(n, 2);
  await c.get(['SHOP', 'BILL']);
  assert.equal(n, 3);
  now += COUNTS_TTL_MS + 1;
  await c.get(['SHOP', 'BILL']);
  assert.equal(n, 4);
});
