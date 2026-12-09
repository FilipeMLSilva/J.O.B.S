// Stage H2 M3: ad-hoc promotion (deterministic candidates, the confirm through the approval port, the PO hand-off, the re-key)
// with fakes. The sandbox scenarios h14 and h15 run the same code through the real CLI, the sidecar and the stand-ins.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApprovalPort } from '../autonomy/approvals.js';
import { fromApprovalPort, fromConfirm, type ViewerApprovals } from './approvals.js';
import { PoHandoff, ticketBody, ticketDescription } from './handoff.js';
import type { ViewerJira } from './jira.js';
import type { AskResult, ModelAsk } from './modelAsk.js';
import { AdhocPromotion, applyRanking, clipIntent, draftTicketWith, keysIn, keywordsFrom, parseTicketDraft, scoreHit, searchJql, WORK_LIMITS, type Candidate, type WorkFacts } from './promote.js';
import type { TicketFinder, TicketHit } from './ticketFinder.js';

test('keys in a text: real keys only, the placeholder and prose are not tickets', () => {
  assert.deepEqual(keysIn('wip/ABC-103-request-logging'), ['ABC-103']);
  assert.deepEqual(keysIn('feature/TASK-0000-x and abc-7 then ABC-7 again'), ['ABC-7'], 'case folds, dedupes, drops TASK-0000');
  assert.deepEqual(keysIn('TASK-0000 add a thing'), []);
});

test('keywords come from file names and commit subjects, most frequent first, without noise words or ticket keys', () => {
  const k = keywordsFrom(['src/telemetry/emitMetrics.js', 'test/emitMetrics.test.js', 'README.md'], ['TASK-0000 emit metrics for each request', 'Fix the typo in metrics']);
  assert.deepEqual(k.slice(0, 2), ['metrics', 'emit']);
  assert.ok(!k.some((w) => ['test', 'readme', 'task', 'the', 'fix'].includes(w)));
  assert.match(searchJql('ABC', ['metrics', 'emit']), /^project = ABC AND statusCategory != Done AND \(text ~ "metrics" OR text ~ "emit"\) ORDER BY updated DESC$/);
  assert.equal(scoreHit({ title: 'Emit request metrics', description: 'counters' }, ['metrics', 'emit', 'queue']), 4, 'a hit in the title counts twice');
});

test('a model ranking can only reorder the shortlist: it cannot invent a key, and none_fit empties it', () => {
  const list: Candidate[] = ['ABC-1', 'ABC-2'].map((key) => ({ key, title: key, status: 'To Do', source: 'search' as const, reason: 'r', score: 1 }));
  assert.deepEqual(applyRanking('{"ranked":[{"key":"abc-2","reason":"fits"},{"key":"ZZZ-9"}],"none_fit":false}', list)?.map((c) => c.key), ['ABC-2']);
  assert.deepEqual(applyRanking('{"ranked":[],"none_fit":true}', list), []);
  assert.equal(applyRanking('not json', list), undefined);
  assert.equal(applyRanking('{"ranked":[{"key":"ZZZ-9"}]}', list), undefined, 'an invented key leaves the deterministic order alone');
});

test('a drafted ticket needs a title, a story and acceptance criteria; the description carries an Acceptance Criteria section', () => {
  const draft = parseTicketDraft('here: {"title":"Emit metrics","story":"As a dev, I want x, so that y.","acceptance_criteria":["a","b"]}');
  assert.deepEqual(draft, { title: 'Emit metrics', story: 'As a dev, I want x, so that y.', criteria: ['a', 'b'] });
  assert.equal(parseTicketDraft('{"title":"t","story":"s","acceptance_criteria":[]}'), undefined);
  assert.match(ticketDescription(draft!), /## Acceptance Criteria\n- a\n- b\n$/);
});

const FACTS: WorkFacts = { repo: 'o/r', branch: 'wip/ABC-103-request-logging', base: 'main', subjects: ['TASK-0000 add request logging, see ABC-999'], files: ['src/requestLogger.js'] };

interface Harness {
  promotion: AdhocPromotion;
  asked: string[];
  searches: string[];
  rekeyed: string[];
  models: string[];
  created: string[];
  modes: string[];
}

function harness(opts: { facts?: WorkFacts; known?: Record<string, TicketHit>; found?: TicketHit[]; approve?: boolean; autoConfirm?: boolean; project?: string | undefined; modelText?: string; modelOk?: boolean; switchRefused?: boolean; approvals?: ViewerApprovals; onLinked?: (key: string) => void } = {}): Harness {
  const asked: string[] = [];
  const searches: string[] = [];
  const rekeyed: string[] = [];
  const models: string[] = [];
  const created: string[] = [];
  const modes: string[] = [];
  const known = opts.known ?? { 'ABC-103': { key: 'ABC-103', title: 'Add request logging', status: 'In Progress', description: '' } };
  const finder: TicketFinder = {
    lookup: async (key) => known[key],
    search: async (jql) => (searches.push(jql), opts.found ?? []),
  };
  const approvals: ViewerApprovals = opts.approvals ?? fromConfirm({ confirm: async (t) => (asked.push(t), opts.approve ?? true), autoConfirmTicket: () => opts.autoConfirm === true });
  const ask: ModelAsk = {
    ask: async (p): Promise<AskResult> => {
      models.push(p);
      return opts.modelOk === false ? { ok: false, status: 'blocked', message: 'secret' } : { ok: true, text: opts.modelText ?? '{"title":"Emit metrics","story":"As a dev, I want x.","acceptance_criteria":["a"]}' };
    },
  };
  const jira: ViewerJira = { transitions: async () => [], assign: async () => undefined, transition: async () => undefined, create: async (_a, i) => (created.push(i.summary), 'ABC-900') };
  const sidecar = {
    async request<T>(method: string, params: unknown): Promise<T> {
      if (method === 'mode/init') return { mode: 'dev' } as T;
      if (method === 'mode/set') {
        const mode = (params as { mode: string }).mode;
        modes.push(mode);
        return (opts.switchRefused && mode === 'po' ? { ok: false, message: 'a decision is pending' } : { ok: true, mode }) as T;
      }
      if (method === 'viewers/handoffBegin') return { status: 'go', handoffId: 'ho-1' } as T;
      return {} as T;
    },
  };
  const handoff = new PoHandoff({ sidecar, storagePath: 's', approvals, jira, trace: () => undefined });
  const promotion = new AdhocPromotion({
    work: { facts: async () => opts.facts ?? FACTS },
    finder,
    projectKey: () => ('project' in opts ? opts.project : 'ABC'),
    approvals,
    ask,
    handoff,
    rekey: { run: async (f, key) => (rekeyed.push(`${f.branch}->${key}`), { renamed: true, newBranch: `feature/${key}-x`, commands: [] }) },
    trace: () => undefined,
    ...(opts.onLinked ? { onLinked: opts.onLinked } : {}),
  });
  return { promotion, asked, searches, rekeyed, models, created, modes };
}

test('a key in the branch is a candidate when Jira knows it; one that Jira does not know is dropped; no search, no model', async () => {
  const h = harness();
  const { list } = await h.promotion.candidates(FACTS);
  assert.deepEqual(list.map((c) => `${c.key}:${c.source}`), ['ABC-103:branch']);
  const out = await h.promotion.promote();
  assert.equal(out.status, 'linked');
  assert.deepEqual(h.asked, ['This looks like ABC-103: Add request logging. Use it?']);
  assert.deepEqual(h.rekeyed, ['wip/ABC-103-request-logging->ABC-103']);
  assert.deepEqual(h.searches, []);
  assert.deepEqual(h.models, []);
  assert.deepEqual(h.promotion.milestones()?.map((m) => m.state), ['done', 'done', 'done', 'done']);
});

test('declined: nothing is re-keyed; the opt-in setting answers the confirm without asking; autonomous mode too', async () => {
  const declined = harness({ approve: false });
  assert.equal((await declined.promotion.promote()).status, 'declined');
  assert.deepEqual(declined.rekeyed, []);
  const auto = harness({ approve: false, autoConfirm: true });
  assert.equal((await auto.promotion.promote()).status, 'linked');
  assert.deepEqual(auto.asked, []);
  // Autonomous mode decides inside the port, not here: the same question is answered for the person and recorded.
  let autonomous = false;
  const port = createApprovalPort({ ask: async () => false, autonomous: () => autonomous, allowPushAndPr: () => false });
  const viaPort = harness({ approvals: fromApprovalPort(port) });
  assert.equal((await viaPort.promotion.promote()).status, 'declined', 'not autonomous: the port asks, and the answer is no');
  autonomous = true;
  assert.equal((await viaPort.promotion.promote()).status, 'linked', 'autonomous: the port answers yes, and says so');
  assert.equal(port.decisions().length, 1);
});

test('no key anywhere: the text search runs with the work\'s keywords, hits are ranked by their text, a model ranks only when asked', async () => {
  const facts: WorkFacts = { repo: 'o/r', branch: 'feature/TASK-0000-emit-metrics', base: 'main', subjects: ['TASK-0000 emit metrics for each request'], files: ['src/telemetry/emitMetrics.js'] };
  const found: TicketHit[] = [
    { key: 'ABC-7', title: 'Rotate the keys', status: 'To Do', description: 'unrelated metrics mention' },
    { key: 'ABC-8', title: 'Emit request metrics', status: 'To Do', description: 'emit a counter' },
    { key: 'ABC-9', title: 'Old metrics work', status: 'Done', description: 'emit' },
  ];
  const h = harness({ facts, found });
  const { list, keywords } = await h.promotion.candidates(facts);
  assert.ok(keywords.includes('metrics') && keywords.includes('emit'));
  assert.deepEqual(list.map((c) => c.key), ['ABC-8', 'ABC-7'], 'best text match first, the Done ticket never offered');
  assert.match(h.searches[0]!, /project = ABC AND statusCategory != Done/);
  assert.deepEqual(h.models, [], 'no model without a request');
  const ranked = harness({ facts, found, known: {}, ...{ modelText: '{"ranked":[{"key":"ABC-7","reason":"the keys"}]}' } });
  await ranked.promotion.promote({ rank: true });
  assert.deepEqual(ranked.models, ['ticket-match'], 'the model was asked once, because the user asked');
  assert.match(ranked.asked[0]!, /ABC-7/, 'the ranked first is the one confirmed');
});

test('no match: the user types a key (checked in Jira), or Create hands the one write off to PO mode and returns to Dev', async () => {
  const facts: WorkFacts = { repo: 'o/r', branch: 'feature/TASK-0000-emit-metrics', base: 'main', subjects: ['TASK-0000 emit metrics'], files: ['src/emit.js'] };
  const none = harness({ facts, known: {}, found: [] });
  const out = await none.promotion.promote();
  assert.equal(out.status, 'no_match');
  assert.deepEqual(none.created, []);
  assert.equal((await none.promotion.promote({ key: 'ABC-55' })).status, 'refused', 'a typed key Jira does not know is not linked');
  assert.equal((await none.promotion.promote({ key: 'TASK-0000' })).status, 'refused');

  const typed = harness({ facts, known: { 'ABC-55': { key: 'ABC-55', title: 'Typed', status: 'To Do', description: '' } } });
  const linked = await typed.promotion.promote({ key: 'abc-55' });
  assert.equal(linked.status, 'linked');
  assert.deepEqual(typed.asked, [], 'a key you typed is your own decision: no confirm');

  const create = harness({ facts, known: {}, found: [] });
  const made = await create.promotion.promote({ create: true });
  assert.deepEqual(made.status === 'linked' ? [made.key, made.source] : made, ['ABC-900', 'created']);
  assert.deepEqual(create.models, ['ticket-draft']);
  assert.equal(create.asked.length, 1);
  assert.match(create.asked[0]!, /Create the ticket "Emit metrics" in ABC/);
  assert.deepEqual(create.created, ['Emit metrics']);
  assert.deepEqual(create.modes, ['po', 'dev'], 'PO for the one write, then back to Dev');
  assert.deepEqual(create.rekeyed, ['feature/TASK-0000-emit-metrics->ABC-900']);
});

test('the hand-off: a refused switch writes nothing, a declined creation changes no mode, and Dev is restored after a failed write', async () => {
  const facts: WorkFacts = { repo: 'o/r', branch: 'feature/TASK-0000-x', base: 'main', subjects: [], files: ['src/x.js'] };
  const refused = harness({ facts, known: {}, switchRefused: true });
  const r = await refused.promotion.promote({ create: true });
  assert.equal(r.status, 'refused');
  assert.deepEqual(refused.created, []);
  const declined = harness({ facts, known: {}, approve: false });
  assert.equal((await declined.promotion.promote({ create: true })).status, 'declined');
  assert.deepEqual(declined.modes, [], 'no mode change before the approval');
  assert.deepEqual(declined.created, []);
  const blocked = harness({ facts, known: {}, modelOk: false });
  assert.equal((await blocked.promotion.promote({ create: true })).status, 'refused', 'a blocked model call (a secret) creates nothing');
  const unreadable = harness({ facts, known: {}, modelText: 'sorry' });
  assert.equal((await unreadable.promotion.promote({ create: true })).status, 'error');
  assert.deepEqual(unreadable.created, []);
});

test('on the default branch there is no ad-hoc work to promote', async () => {
  const h = harness({ facts: { ...FACTS, branch: 'main' } });
  assert.equal((await h.promotion.promote()).status, 'refused');
});

test('keys in a text: any Jira project key counts (ABC-1234, TESTING-123, AB2-7), not just one project or the word TASK', () => {
  assert.deepEqual(keysIn('fix/TESTING-123-and-ABC-1234 then AB2-7'), ['TESTING-123', 'ABC-1234', 'AB2-7']);
});

// D3 (2026-10-16): ad-hoc work linked with a ticket is a strong change-of-work signal for the master chat.
test('a linked promotion tells the master chat the key, once; a declined or failed one tells nothing', async () => {
  const linked: string[] = [];
  const ok = harness({ onLinked: (k) => void linked.push(k) });
  assert.equal((await ok.promotion.promote()).status, 'linked');
  assert.deepEqual(linked, ['ABC-103']);
  const declined = harness({ approve: false, onLinked: (k) => void linked.push(k) });
  assert.equal((await declined.promotion.promote()).status, 'declined');
  assert.deepEqual(linked, ['ABC-103'], 'nothing was linked');
  const boom = harness({ onLinked: () => { throw new Error('master chat gone'); } });
  assert.equal((await boom.promotion.promote()).status, 'linked', 'a hook that throws never breaks the promotion');
});


test('The draft: why, what and edge cases are read when given; an older answer (story and criteria only) still reads', () => {
  const full = parseTicketDraft(JSON.stringify({ title: 'Debug menu', story: 'As a tester, I want x, so that y.', why: ' Testers travel to test location features. ', what: ['A menu', ''], edge_cases: ['No location permission: to decide'], acceptance_criteria: [' a '] }));
  assert.deepEqual(full, { title: 'Debug menu', story: 'As a tester, I want x, so that y.', criteria: ['a'], why: 'Testers travel to test location features.', what: ['A menu'], edgeCases: ['No location permission: to decide'] });
  assert.deepEqual(parseTicketDraft('{"title":"t","story":"s","acceptance_criteria":["a"]}'), { title: 't', story: 's', criteria: ['a'] });
});

test('The description: the story (2.5.5: under "## What"), Why, What changes, the edge cases, where the work is; the criteria section last; an old draft reads as before', () => {
  const body = ticketBody({ title: 't', story: 'As a tester, I want x.', why: 'Testers travel today.', what: ['A menu'], edgeCases: ['Offline: the menu still opens'], repo: 'acme/app', criteria: ['a'] });
  assert.equal(body, '## What\nAs a tester, I want x.\n\n## Why\nTesters travel today.\n\n## What changes\n- A menu\n\n## Edge cases to settle in refinement\n- Offline: the menu still opens\n\n## Where the work is\nStarted as ad-hoc work in acme/app.\n');
  assert.doesNotMatch(body, /Acceptance Criteria/);
  assert.equal(ticketDescription({ title: 't', story: 'S', criteria: ['a', 'b'] }), '## What\nS\n\n## Acceptance Criteria\n- a\n- b\n');
  assert.doesNotMatch(ticketBody({ title: 't', story: ' ', why: 'W', criteria: [] }), /## What\n/, 'no story, no What heading');
});

test('The person\'s messages: the first whole (it says what the work is for), then the latest that fit; a long one is clipped', () => {
  assert.deepEqual(clipIntent([]), []);
  const many = ['Build a debug menu', ...Array.from({ length: 20 }, (_, n) => `message ${n} ${'x'.repeat(900)}`)];
  const kept = clipIntent(many);
  assert.equal(kept[0], 'Build a debug menu');
  assert.match(kept[1]!, /^\[\d+ earlier message\(s\) left out\]$/);
  assert.match(kept.at(-1)!, /^message 19 /);
  assert.ok(kept.join('').length <= WORK_LIMITS.intent + 100);
  assert.match(clipIntent(['y'.repeat(5000)])[0]!, /\[\.\.\.\]$/);
});

test('The model sees the title, the person\'s messages and the diff, and the block stays under the sidecar\'s 24,000 characters', async () => {
  const seen: string[] = [];
  const ask = { ask: async (_id: string, v: Record<string, string>) => (seen.push(v.WORK_BLOCK!), { ok: true, text: '{"title":"t","story":"s","acceptance_criteria":["a"]}' }) } as unknown as ModelAsk;
  const facts: WorkFacts = { repo: 'acme/app', branch: 'feature/x', base: 'main', subjects: ['add menu'], files: ['a.ts'], title: 'Debug menu', intent: ['I want testers to fake their location'], diff: `+${'d'.repeat(40_000)}` };
  assert.equal((await draftTicketWith(ask, facts)).kind, 'draft');
  assert.match(seen[0]!, /Title the person gave the work: Debug menu/);
  assert.match(seen[0]!, />>> I want testers to fake their location/);
  assert.match(seen[0]!, /Diff \(the first part\):\n\+d/);
  assert.ok(seen[0]!.length < 24_000);
  await draftTicketWith(ask, { ...facts, intent: ['z'.repeat(1900)].concat(Array(30).fill('w'.repeat(1900))), files: Array.from({ length: 500 }, (_, n) => `src/very/long/path/to/file-${n}.ts`) });
  assert.ok(seen[1]!.length < 24_000);
  assert.match(seen[1]!, /and 380 more/);
});
