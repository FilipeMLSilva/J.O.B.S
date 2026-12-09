// C1 M2: the pure repo deduction. Invented data only (project ABC, acme/*).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { askText, CO_WINNER_RATIO, decide, deduceRepos, mentionedPaths, MIN_SCORE, type Checkout, type DeduceInput } from './repoDeduce.js';

const co = (name: string, extra: Partial<Checkout> = {}): Checkout => ({ path: `/ws/${name.split('/').pop()}`, name, key: name.toLowerCase(), where: 'child', ...extra });
const WIDGET_API = co('acme/widget-api');
const WIDGET_UI = co('acme/widget-ui');
const BILLING = co('acme/billing-service');

function input(over: Partial<DeduceInput> & { title?: string; description?: string; labels?: string[]; candidates?: Checkout[] } = {}): DeduceInput {
  return {
    ticket: { key: 'ABC-1', title: over.title ?? 'Add a health check', description: over.description ?? '', labels: over.labels ?? [] },
    candidates: over.candidates ?? [WIDGET_API, WIDGET_UI, BILLING],
    blocks: over.blocks ?? [],
    pastRepos: over.pastRepos ?? [],
    exists: over.exists ?? (async () => false),
  };
}

test('a ticket that names one repo in the title gives a single-repo run with reasons', async () => {
  const d = await deduceRepos(input({ title: 'widget-api: add a health check' }));
  assert.equal(d.kind, 'single');
  if (d.kind !== 'single') return;
  assert.equal(d.chosen.checkout.name, 'acme/widget-api');
  assert.ok(d.chosen.reasons.some((r) => /title names widget-api/.test(r)));
  assert.ok(d.chosen.score >= MIN_SCORE);
});

test('the name matches with spaces, underscores and case; not inside a longer word', async () => {
  assert.equal((await deduceRepos(input({ title: 'Add a health check to the Widget API' }))).kind, 'single');
  const longer = await deduceRepos(input({ title: 'Handle widget-apis gracefully' }));
  assert.notEqual(longer.kind, 'single', 'widget-apis is another word');
});

test('a ticket that names two repos gives a multi-repo run', async () => {
  const d = await deduceRepos(input({ title: 'Show the health check in widget-ui from widget-api' }));
  assert.equal(d.kind, 'multi');
  if (d.kind !== 'multi') return;
  assert.deepEqual(d.chosen.map((c) => c.checkout.name).sort(), ['acme/widget-api', 'acme/widget-ui']);
});

test('a repo only mentioned in the description does not join a repo named in the title', async () => {
  const d = await deduceRepos(input({ title: 'widget-api: add a health check', description: 'Style it like widget-ui does.' }));
  assert.equal(d.kind, 'single');
  if (d.kind === 'single') assert.equal(d.chosen.checkout.name, 'acme/widget-api');
  assert.ok(3 / 5 < CO_WINNER_RATIO);
});

test('labels and components name a repo exactly', async () => {
  const d = await deduceRepos(input({ labels: ['backend', 'billing-service'] }));
  assert.equal(d.kind, 'single');
  if (d.kind === 'single') assert.ok(d.chosen.reasons[0]!.includes('label or component'));
});

test('a path the ticket names that exists in one checkout points at it', async () => {
  const exists = async (at: string, rel: string): Promise<boolean> => at === BILLING.path && rel === 'src/invoices/render.ts';
  const d = await deduceRepos(input({ description: 'The bug is in src/invoices/render.ts when the total is zero.', exists }));
  assert.equal(d.kind, 'single');
  if (d.kind === 'single') assert.equal(d.chosen.checkout.name, 'acme/billing-service');
});

test('a TIE gives the question: the same path in two checkouts and no name', async () => {
  const exists = async (_at: string, rel: string): Promise<boolean> => rel === 'src/health.ts';
  const d = await deduceRepos(input({ description: 'Fix src/health.ts', exists, candidates: [WIDGET_API, BILLING] }));
  assert.equal(d.kind, 'ask');
  if (d.kind !== 'ask') return;
  assert.equal(d.candidates.length, 2);
  const q = askText(d.candidates, 'ABC-1', d.why);
  assert.match(q.detail, /widget-api/);
  assert.match(q.detail, /billing-service/);
  assert.match(q.detail, /src\/health\.ts exists here/);
});

test('one name under two owners is a choice, never both', async () => {
  const a = co('acme/widget-api', { path: '/ws/a' });
  const b = co('fork-owner/widget-api', { path: '/ws/b', key: 'fork-owner/widget-api' });
  const d = await deduceRepos(input({ title: 'widget-api: add a health check', candidates: [a, b, BILLING] }));
  assert.equal(d.kind, 'ask');
});

test('nothing matching falls back to the configured repos', async () => {
  const configured = co('acme/widget-api', { configured: true, isDefault: true });
  const d = await deduceRepos(input({ title: 'Something unrelated', candidates: [configured, WIDGET_UI, BILLING] }));
  assert.equal(d.kind, 'fallback');
  if (d.kind === 'fallback') assert.deepEqual(d.chosen.map((c) => c.name), ['acme/widget-api']);
});

test('the workspace checkout comes first in the fallback, then jobs.repo, then the routing entries', () => {
  const ws = co('acme/widget-ui', { isWorkspace: true });
  const def = co('acme/widget-api', { configured: true, isDefault: true });
  const other = co('acme/billing-service', { configured: true });
  const d = decide([], [other, def, ws, co('acme/zzz')]);
  assert.equal(d.kind, 'fallback');
  if (d.kind === 'fallback') assert.deepEqual(d.chosen.map((c) => c.name), ['acme/widget-ui', 'acme/widget-api', 'acme/billing-service']);
});

test('nothing matching and nothing configured asks, listing every candidate with "no evidence"', async () => {
  const d = await deduceRepos(input({ title: 'Something unrelated' }));
  assert.equal(d.kind, 'ask');
  if (d.kind !== 'ask') return;
  assert.equal(d.candidates.length, 3);
  assert.match(askText(d.candidates, 'ABC-1', d.why).detail, /no evidence in the ticket/);
});

test('a repo called "api" is not matched by the word api, only by label or owner/name', async () => {
  const api = co('acme/api');
  const d = await deduceRepos(input({ title: 'The api returns 500', candidates: [api, WIDGET_UI] }));
  assert.notEqual(d.kind === 'single' ? d.chosen.checkout.name : '', 'acme/api');
  assert.equal((await deduceRepos(input({ title: 'x', labels: ['api'], candidates: [api, WIDGET_UI] }))).kind, 'single');
  assert.equal((await deduceRepos(input({ title: 'see acme/api', candidates: [api, WIDGET_UI] }))).kind, 'single');
});

test('weak signals alone (a past ticket) do not decide', async () => {
  const d = await deduceRepos(input({ pastRepos: [{ ticket: 'ABC-9', repos: ['acme/widget-ui'] }], candidates: [{ ...WIDGET_UI, configured: true }, WIDGET_API] }));
  assert.equal(d.kind, 'fallback');
});

test('past tickets and a docs hit together are enough, and are explained', async () => {
  const d = await deduceRepos(
    input({
      pastRepos: [
        { ticket: 'ABC-9', repos: ['acme/billing-service'] },
        { ticket: 'ABC-8', repos: ['acme/billing-service'] },
      ],
      blocks: [{ source: 'docs', text: '', ref: `${BILLING.path}/docs/invoices.md` }],
    }),
  );
  assert.equal(d.kind, 'single');
  if (d.kind === 'single') {
    assert.ok(d.chosen.reasons.some((r) => /earlier ticket ABC-9/.test(r)));
    assert.ok(d.chosen.reasons.some((r) => /docs hit/.test(r)));
  }
});

test('a comment that names a repo counts (research block)', async () => {
  const d = await deduceRepos(input({ blocks: [{ source: 'jira-comments', title: 'Comment by A. Person', text: 'This is in billing-service, not the UI.' }] }));
  assert.equal(d.kind, 'single');
  if (d.kind === 'single') assert.equal(d.chosen.checkout.name, 'acme/billing-service');
});

test('no candidates is "none" with a clear message; one candidate is that one', async () => {
  const none = await deduceRepos(input({ candidates: [] }));
  assert.equal(none.kind, 'none');
  if (none.kind === 'none') assert.match(none.reason, /No git checkout was found/);
  const one = await deduceRepos(input({ candidates: [WIDGET_API] }));
  assert.equal(one.kind, 'single');
});

test('mentionedPaths: paths yes, URLs and dates no', () => {
  assert.deepEqual(mentionedPaths('see src/a/b.ts and ./lib/x.js, https://ghe.example.test/acme/widget-api/blob/main/x.ts on 2026/10/20.'), ['src/a/b.ts', 'lib/x.js']);
});

test('Named only in the description while the title says a word of another checkout\'s name: ask with both, never a silent pick', async () => {
  const mgmt = co('acme/acme-admin');
  const app = co('acme/acme-app');
  const ticket = {
    key: 'ABC-1',
    title: '[Cockpit] Revoked and enabled permissions reflect immediately in the app dashboard',
    description: 'In acme-admin an admin revokes a right; the user must see it at once.',
    labels: [],
  };
  const out = await deduceRepos({ ticket, candidates: [mgmt, app], blocks: [], pastRepos: [], exists: async () => false });
  assert.equal(out.kind, 'ask');
  if (out.kind !== 'ask') return;
  assert.deepEqual(out.candidates.map((c) => c.checkout.name), ['acme/acme-admin', 'acme/acme-app']);
  assert.match(out.why, /title says "app", which points at acme\/acme-app/);
  const titled = await deduceRepos({ ticket: { ...ticket, title: 'Fix the acme-admin users page for the app' }, candidates: [mgmt, app], blocks: [], pastRepos: [], exists: async () => false });
  assert.equal(titled.kind, 'single', 'the title itself names the winner: no question');
  const shared = await deduceRepos({ ticket: { ...ticket, title: 'Permissions in the acme dashboard' }, candidates: [mgmt, app], blocks: [], pastRepos: [], exists: async () => false });
  assert.equal(shared.kind, 'single', 'a word every candidate shares ("acme") hints at none');
});
