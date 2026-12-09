//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, restIssue } from '../../jira/fakeJira.js';
import { markWrite } from '../../provenance/marker.js';
import type { AcChecker } from '../../research/po/acChecker.js';
import { definitionOfReady } from '../../research/po/readiness.js';
import { incompleteItems, missingOf } from './incomplete.js';
import { buildTracker } from './model.js';
import { TRACKER_FIELDS } from './jira.js';
import type { TrackerIssue } from './types.js';
import { readWatching } from './watching.js';

const FULL = '## What\nCustomers can return an order for a refund to the original payment card.\n\n## Why\nSupport spends hours a week on manual refunds for returned orders.\n\n## Edge cases\n- Guest buyers have no account to refund to\n\n## Acceptance Criteria\n- A refund appears on the order within 14 days of the return';
const THIN = 'make returns better';

const ctx = { me: { name: 'pat', displayName: 'Pat' }, now: () => 1_000_000, priorities: ['Highest', 'High', 'Medium', 'Low'] } as never;
const vague: AcChecker = { vague: async (ac) => (/fast/.test(ac) ? ['fast'] : []) };

async function backlog(descriptions: Record<string, string>, extra: Record<string, Record<string, unknown>> = {}): Promise<{ issues: TrackerIssue[]; jira: FakeJira }> {
  const jira = new FakeJira({ search: () => Object.entries(descriptions).map(([key, description]) => restIssue(key, { description, project: { key: 'SHOP' }, status: { name: 'To Do' }, components: [{ name: 'returns' }], ...(extra[key] ?? {}) })) });
  const issues = await readWatching({ jira, projects: ['SHOP'], ctx, hiddenTypes: () => [], textFields: async () => ({ acFields: ['customfield_10200'], lifecycleLabels: ['refine-by-devs', 'po-check', 'backlog-ready'] }) });
  return { issues, jira };
}
const deps = (over: Partial<Parameters<typeof incompleteItems>[1]> = {}) => ({ createdKeys: new Set<string>(), passedLabels: ['backlog-ready'], acChecker: vague, ...over });

test('a thin ticket from outside is raised ONCE with what is missing in plain words; a complete one is not', async () => {
  const { issues } = await backlog({ 'SHOP-1': THIN, 'SHOP-2': FULL });
  const items = await incompleteItems(issues, deps());
  assert.deepEqual(items.map((i) => i.key), ['SHOP-1']);
  const i = items[0]!;
  assert.equal(i.kind, 'incomplete');
  assert.equal(i.group, 'needs-you');
  assert.equal(i.pill, 'Refine');
  assert.ok(i.missing!.length >= 3, JSON.stringify(i.missing));
  assert.match(i.missing!.join(' | '), /Why is missing or too thin/);
  assert.match(i.missing!.join(' | '), /No acceptance criteria are written/);
  assert.match(i.missing!.join(' | '), /No edge cases are written/);
  assert.match(i.detail, /^Why is missing/);
});

test('the story checker judges each criterion: a vague one is named; a testable one passes', async () => {
  const fast = FULL.replace('A refund appears on the order within 14 days of the return', 'The refund page is fast');
  const { issues } = await backlog({ 'SHOP-3': fast, 'SHOP-4': FULL });
  const items = await incompleteItems(issues, deps());
  assert.deepEqual(items.map((i) => i.key), ['SHOP-3']);
  assert.match(items[0]!.missing!.join(' '), /a criterion is vague and cannot be tested: criterion 1 \(fast\)/);
  assert.deepEqual(await missingOf(issues.find((x) => x.key === 'SHOP-4')!, { acChecker: vague }), []);
});

test('classification counts: no epic, component or label is open; a component closes it', async () => {
  const jira = new FakeJira({ search: () => [restIssue('SHOP-5', { description: FULL, project: { key: 'SHOP' }, status: { name: 'To Do' } })] });
  const issues = await readWatching({ jira, projects: ['SHOP'], ctx, hiddenTypes: () => [], textFields: async () => ({ acFields: [], lifecycleLabels: ['backlog-ready'] }) });
  assert.match((await missingOf(issues[0]!)).join(' '), /Pick the priority, epic, labels and components/);
});

test('never raised: made through J.O.B.S (the marker, or the creation book), or already passed by the PO (backlog-ready)', async () => {
  const marked = markWrite(FULL.replace(/## Why[\s\S]*?\n\n/, ''), 'run-1', 'jira');
  const { issues } = await backlog({ 'SHOP-6': marked, 'SHOP-7': THIN, 'SHOP-8': THIN }, { 'SHOP-8': { labels: ['backlog-ready'] } });
  assert.equal(issues.find((i) => i.key === 'SHOP-6')?.viaJobs, true, 'the provenance marker says it was written through J.O.B.S');
  const items = await incompleteItems(issues, deps({ createdKeys: new Set(['SHOP-7']) }));
  assert.deepEqual(items, [], 'marker, creation book and backlog-ready each keep a ticket out');
  const raised = await incompleteItems(issues, deps());
  assert.deepEqual(raised.map((i) => i.key), ['SHOP-7'], 'without the creation book entry, only the passed and the marked stay out');
});

test('it clears by itself when the ticket meets the lines (the next read raises nothing), and it shares the Definition of Ready\'s own lines', async () => {
  const before = await backlog({ 'SHOP-9': THIN });
  assert.equal((await incompleteItems(before.issues, deps())).length, 1);
  const after = await backlog({ 'SHOP-9': FULL });
  assert.equal((await incompleteItems(after.issues, deps())).length, 0);
  const r = definitionOfReady({ text: after.issues[0]!.text!, overrules: [] });
  assert.deepEqual(r.lines.filter((l) => ['intent', 'testable', 'edge-cases', 'classification'].includes(l.id)).map((l) => l.state), ['ok', 'ok', 'ok', 'ok']);
});

test('the request budget: the Watching read asks the same searches as before (the description, components and parent ride along), never one request per ticket', async () => {
  const many = Object.fromEntries(Array.from({ length: 40 }, (_, n) => [`SHOP-${100 + n}`, THIN]));
  const { jira } = await backlog(many);
  const searches = jira.of('searchAll');
  assert.equal(searches.length, 1, 'one search for the project');
  assert.equal(jira.of('issue').length, 0, 'no per-ticket read');
  const fields = (searches[0]!.args['q'] as { fields?: string[] } | undefined)?.fields ?? (searches[0]!.args['fields'] as string[] | undefined) ?? [];
  for (const f of [...TRACKER_FIELDS, 'description', 'components', 'parent', 'customfield_10200']) assert.ok(fields.includes(f), f);
  assert.equal(jira.writes().length, 0, 'nothing is written');
});

test('in the tracker: ONE row per ticket (another reason leads, this rides along), never a second row in Watching; no incomplete read, no incomplete row', async () => {
  const { issues } = await backlog({ 'SHOP-11': THIN, 'SHOP-12': THIN });
  const incomplete = await incompleteItems(issues, deps());
  const lead = { id: 'needs-you:SHOP-11', group: 'needs-you' as const, kind: 'comment' as const, key: 'SHOP-11', project: 'SHOP', title: 't', pill: 'Reply' as const, tone: 'yellow' as const, detail: 'd', priority: 0.1, since: 1, updatedAt: 1 };
  const view = buildTracker({ jira: [lead], agents: [], creations: [], backlog: issues, incomplete });
  assert.deepEqual(view.needsYou.map((i) => [i.key, i.kind, i.also ?? []]), [['SHOP-11', 'comment', ['incomplete']], ['SHOP-12', 'incomplete', []]]);
  assert.equal(view.watching.length, 0);
  const none = buildTracker({ jira: [], agents: [], creations: [], backlog: issues });
  assert.equal(none.needsYou.length, 0);
});
