// The Progress tab of the Focus pane: step chips (default the current step), the phase rows of the selected step.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue } from '../queue/states.js';
import { barOf, buildFocus, phaseProse, progressOf, renderFocus, TABS } from './focus.js';
import type { PhaseStatus, RunStep, StepPhase, WorkRecord } from './ledger.js';
import { COCKPIT_CSS } from './render.js';
import { openSteps } from './stepDone.js';
import { answerStep, MemoryLedgerStore, WorkLedger } from './ledger.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const queue = buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, runs: [{ key: 'ABC-4', title: 'A run', status: 'waiting', gate: 'validation', stage: 'Validation' }] });
const item = queue.items.find((i) => i.key === 'ABC-4')!;

const ids: RunStep['id'][] = ['research', 'planning', 'development', 'tests', 'checks', 'docs', 'commit-push', 'pr']; // The Validation question ends Checks;
const LABEL: Record<string, string> = { research: 'Research', planning: 'Planning', development: 'Development', validation: 'Validation', tests: 'Tests', checks: 'Checks', docs: 'Documentation', 'commit-push': 'Commit & Push', pr: 'PR' };
const steps: RunStep[] = ids.map((id) => ({ id, label: LABEL[id]! }));
const ph = (label: string, status: PhaseStatus, over: Partial<StepPhase> = {}): StepPhase => ({ id: label, label, status, ...over });
const rec = (over: Partial<WorkRecord> = {}): WorkRecord => ({ id: 'ABC-4', kind: 'run', key: 'ABC-4', title: 'A run', status: 'waiting', gate: 'validation', stage: 'Validation', startedAt: NOW - 5000, updatedAt: NOW, branch: 'feature/ABC-4', steps, ...over });
const focus = (record: WorkRecord, extra: { progressStep?: string } = {}) => buildFocus({ item, now: NOW, record, tab: 'progress', ...extra });

test('the tab list has Progress right after Activity', () => {
  assert.deepEqual(TABS.slice(0, 2).map((t) => t.id), ['activity', 'progress']);
});

test('Caveat 4: 0 phases: nothing to show, so there is no Progress tab (it appears once a step reports a phase)', () => {
  const f = focus(rec());
  assert.equal(f.progress, undefined);
  const html = renderFocus(f);
  assert.doesNotMatch(html, /class="pchips"/);
  assert.doesNotMatch(html, /data-data="progress"/);
  const later = focus(rec({ progress: [{ step: 'research', phases: [ph('Read the ticket', 'done')] }] }));
  assert.equal(later.progress?.selected, 'checks', 'once something reported, the current step is selected');
  assert.match(renderFocus(later), /data-data="progress"/);
});

test('Caveat 4: a kind with no source has no Progress: an ad-hoc or non-review agent record with phases has none', () => {
  assert.equal(focus(rec({ kind: 'adhoc', progress: [{ step: 'checks', phases: [ph('x', 'done')] }] })).progress, undefined);
  assert.equal(focus(rec({ kind: 'agent', progress: [{ step: 'checks', phases: [ph('x', 'done')] }] })).progress, undefined);
});

test('1 phase renders one row with its label, detail and pill', () => {
  const f = focus(rec({ progress: [{ step: 'checks', phases: [ph('Review the diff', 'running', { repo: 'widget-api', detail: '2 files' })] }] }));
  const html = renderFocus(f);
  assert.equal((html.match(/class="phase /g) ?? []).length, 1);
  assert.match(html, /Review the diff/);
  // Where (the repo) on its own line, what the phase said as prose under it
  assert.match(html, /<p class="pm mono">widget-api<\/p><p class="pd">2 files<\/p>/);
  assert.equal(f.progress!.phases[0]!.detail, 'widget-api · 2 files');
  assert.match(html, /<span class="pill">Running<\/span>/);
});

test('3 phases: the chips count done/total, the current chip is marked, the rows keep order', () => {
  const rc = rec({
    progress: [
      { step: 'planning', phases: [ph('Files', 'done'), ph('Approach', 'done'), ph('Risks', 'done')] },
      { step: 'checks', phases: [ph('A', 'done'), ph('B', 'done'), ph('C', 'queued')] },
    ],
  });
  const f = focus(rc);
  const chips = f.progress!.steps;
  assert.equal(chips.find((c) => c.id === 'planning')?.count, '3/3');
  assert.equal(chips.find((c) => c.id === 'checks')?.count, '2/3');
  assert.equal(chips.find((c) => c.id === 'checks')?.current, true);
  assert.deepEqual(f.progress!.phases.map((p) => p.label), ['A', 'B', 'C']);
  const html = renderFocus(f);
  assert.match(html, /Planning 3\/3/);
  assert.match(html, /Checks 2\/3/);
  assert.match(html, /Progress 2\/3/, 'the tab carries the selected step count');
});

test('an earlier step can be viewed with progressStep', () => {
  const rc = rec({ progress: [{ step: 'planning', phases: [ph('Files', 'done')] }, { step: 'checks', phases: [ph('A', 'running')] }] });
  const f = focus(rc, { progressStep: 'planning' });
  assert.equal(f.progress!.selected, 'planning');
  assert.deepEqual(f.progress!.phases.map((p) => p.label), ['Files']);
  const html = renderFocus(f);
  assert.match(html, /data-act="pstep" data-data="planning"[^>]*aria-pressed="true"/);
  assert.match(html, /data-act="pstep" data-data="checks"[^>]*aria-pressed="false"/);
});

// A phase sent back reads amber (the yellow tone `waiting` uses), still with its round in the pill; failed stays red.
test('sent back shows the round; failed and queued have their own pills and tones', () => {
  const rc = rec({ stage: 'Development', gate: undefined, status: 'running', progress: [{ step: 'development', phases: [ph('Client', 'sent-back', { round: 1, writer: 'Sonnet' }), ph('Docs', 'failed'), ph('Tests', 'queued')] }] });
  const f = focus(rc);
  assert.equal(f.progress!.selected, 'development');
  const html = renderFocus(f);
  assert.match(html, /Sent back · round 1/);
  assert.match(html, /Sonnet/);
  assert.match(html, />Failed<\/span>/);
  assert.match(html, />Queued<\/span>/);
  assert.equal((html.match(/class="phase(?: part)? tone-yellow"/g) ?? []).length, 1, 'sent back is amber');
  // A writer team's item is a numbered part under its step
  assert.match(html, /class="phase part tone-yellow"><div class="ph"><i class="dot" aria-hidden="true"><\/i><span class="pn">Part 1 of 1<\/span><span class="pl">Client<\/span>/);
  assert.equal((html.match(/class="phase tone-red"/g) ?? []).length, 1, 'only failed is red');
});

test('multi-repo: every row names its repo; many phases all render', () => {
  const phases = Array.from({ length: 14 }, (_, n) => ph(`Item ${n + 1}`, n < 10 ? 'done' : 'running', { repo: n % 2 ? 'widget-api' : 'widget-ui', writer: 'Sonnet' }));
  const f = focus(rec({ stage: 'Development', gate: undefined, status: 'running', progress: [{ step: 'development', phases }] }));
  const html = renderFocus(f);
  assert.equal((html.match(/class="phase /g) ?? []).length, 14);
  assert.match(html, /widget-ui · Sonnet/);
  assert.match(html, /widget-api · Sonnet/);
});

test('without the run steps the stage list is used, and a record without progress still renders', () => {
  const f = focus(rec({ steps: undefined, progress: [{ step: 'checks', phases: [ph('Review the diff', 'running')] }] }));
  // Every step the run passed has its chip (done ones green, with a note when their details were not kept)
  assert.deepEqual(f.progress!.steps.map((c) => c.id).slice(-1), ['checks']);
  assert.ok(f.progress!.steps.length > 1);
  assert.equal(f.progress!.selected, 'checks');
});

test('narrow layout: the chip row and phase rows wrap (css)', () => {
  assert.match(COCKPIT_CSS, /\.pchips \{[^}]*flex-wrap: wrap/);
  assert.match(COCKPIT_CSS, /\.phase \{[^}]*flex-direction: column/, 'a phase is a column: its head, where, then what it said');
  assert.match(COCKPIT_CSS, /\.phase \.pd \{[^}]*overflow-wrap: anywhere/);
});

test('a PR has no Progress tab content to show (no run): the model carries none', () => {
  const f = buildFocus({ item, now: NOW });
  assert.equal(f.progress, undefined);
});

test('chips: every step up to the current one, the steps that have phases and the one viewed, in run order', () => {
  const rc = rec({ progress: [{ step: 'checks', phases: [ph('Lint', 'queued')] }, { step: 'planning', phases: [ph('Files', 'done')] }] });
  const ids = focus(rc).progress!.steps.map((c) => c.id);
  assert.equal(ids[0], 'research');
  assert.deepEqual(ids.slice(-2), ['tests', 'checks'], 'the Validation question is at Checks');
  const research = focus(rc, { progressStep: 'research' }).progress!;
  assert.equal(research.steps.find((c) => c.id === 'research')!.tone, 'green');
  assert.match(research.note ?? '', /^Done\. Its details could not be retrieved/);
});

// The review is the second kind on the one component.
const reviewItem = buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, runs: [{ key: 'ABC-4', title: 'A run', status: 'running', stage: 'Checks' }] }).items.find((i) => i.key === 'ABC-4')!;
function review(): { l: WorkLedger; get: () => WorkRecord } {
  const l = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  const id = l.dispatch('review', { key: 'ABC-4' }, 'ABC-4: 2 pull requests');
  return { l, get: () => l.get(id)! };
}
const reviewFocus = (record: WorkRecord, extra: { progressStep?: string } = {}) => buildFocus({ item: reviewItem, now: NOW, record, tab: 'progress', ...extra });

test('M4a review: steps 0, 1, 2 and 4 show five chips with counts, the rows with their states, and the trail', () => {
  const { l, get } = review();
  assert.equal(reviewFocus(get()).progress, undefined, 'no rows yet: no tab');
  l.noteReviewStep('ABC-4', 0, 'reviewing 2 pull requests in the chat Review - ABC-4');
  l.noteReviewStep('ABC-4', 1, 'read the description and the acceptance criteria');
  l.noteReviewStep('ABC-4', 2, 'read r1#1 (diff and checkout)');
  l.noteReviewStep('ABC-4', 2, 'read r1#2 (diff and checkout)');
  const mid = reviewFocus(get(), { progressStep: 'review-2' }).progress!;
  assert.deepEqual(mid.steps.map((c) => `${c.label}|${c.count ?? '-'}|${c.tone}`), [
    'Description & criteria|1/1|green', 'Check out the repos|1/1|green', 'Code, quality, intent, edge cases|1/2|blue', 'Verdict|-|grey', 'Validate & post|-|grey',
  ]);
  assert.deepEqual(mid.phases.map((p) => `${p.label}|${p.status}|${p.pill}|${p.tone}`), ['read r1#1 (diff and checkout)|done|Done|green', 'read r1#2 (diff and checkout)|running|Running|blue']);
  l.noteReviewStep('ABC-4', 3, 'verdict on 3 of 3 criteria');
  l.noteReviewStep('ABC-4', 4, '[jobs-review] done', 'The verdict is ready.'); // the deep review's `done`: the one call that reaches Validate & post
  const p = reviewFocus(get()).progress!;
  assert.equal(p.steps.length, 5);
  assert.equal(p.selected, 'review-4', 'the review is at Validate & post');
  assert.deepEqual(p.steps.map((c) => c.count ?? '-'), ['1/1', '1/1', '2/2', '1/1', '1/1']);
  assert.deepEqual(p.phases.map((r) => `${r.label}|${r.status}`), ['done|done']);
  assert.deepEqual(p.steps.find((c) => c.id === 'review-3') && reviewFocus(get(), { progressStep: 'review-3' }).progress!.phases.map((r) => `${r.label}|${r.status}`), ['verdict on 3 of 3 criteria|done'], 'the verdict row is on the Verdict chip');
  assert.deepEqual(p.trail.map((c) => `${c.label}|${c.tone}`), ['Description & criteria|green', 'Check out the repos|green', 'Code, quality, intent, edge cases|green', 'Verdict|green', 'Validate & post|green']);
  const html = renderFocus(reviewFocus(get()));
  assert.equal((html.match(/data-act="pstep"/g) ?? []).length, 5, 'five chips, each once');
  assert.match(html, /Progress 1\/1/);
  assert.match(html, /<span class="chip ptrail tone-green"[^>]*>Check out the repos<\/span>/);
  assert.match(get().log ?? '', /read r1#2/, 'each call is still an Activity line');
});

test('M4a review: a stopped review shows its current row failed and its chip red', () => {
  const { l, get } = review();
  l.noteReviewStep('ABC-4', 1, 'read the description and the acceptance criteria');
  l.noteReviewStep('ABC-4', 2, 'read r1#1 (diff and checkout)');
  l.reviewStopped(get().id, 'the repo is not cloned');
  const p = reviewFocus(get()).progress!;
  assert.deepEqual(p.phases.map((r) => `${r.status}|${r.tone}`), ['failed|red']);
  assert.equal(p.steps.find((c) => c.id === 'review-2')!.tone, 'red');
  assert.equal(p.steps.find((c) => c.id === 'review-1')!.count, '1/1');
  assert.match(renderFocus(reviewFocus(get())), /class="phase tone-red"/);
});

// A chat job (Address comments, Fix pipelines) is the third kind on the one component; its rows are J.O.B.S's own tool calls.
function chatJob(agent: 'fix' | 'address' = 'fix'): { l: WorkLedger; get: () => WorkRecord; m: { repo: string; number: number } } {
  const l = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  const id = l.dispatch(agent, { repo: 'org/app', number: 7 }, 'Fix the pipelines', { head: 'abc123' });
  return { l, get: () => l.get(id)!, m: { repo: 'org/app', number: 7 } };
}
const chatFocus = (record: WorkRecord, extra: { progressStep?: string } = {}) => buildFocus({ item: reviewItem, now: NOW, record, tab: 'progress', ...extra });

test('M4b chat job: checks failed, then passed, then committed, pushed and replied: four chips, counts, redone, trail', () => {
  const { l, get, m } = chatJob();
  assert.equal(chatFocus(get()).progress, undefined, 'no call yet: no tab');
  assert.equal(l.noteChatJobStep(m, 'checks', 'failed', 'Self-Review found 1 blocking problem (round 1)'), true);
  const failed = chatFocus(get()).progress!;
  assert.deepEqual(failed.steps.map((c) => `${c.label}|${c.count ?? '-'}|${c.tone}`), ['Plan|-|grey', 'Address|-|grey', 'Checks|0/1|red', 'Commit|-|grey', 'Push|-|grey', 'Reply|-|grey']);
  assert.deepEqual(failed.phases.map((p) => `${p.status}|${p.tone}`), ['failed|red']);
  l.noteChatJobStep(m, 'checks', 'done', 'Self-Review: no blocking problem');
  l.noteChatJobStep(m, 'commit', 'done', '2 commits on fix/x');
  l.noteChatJobStep(m, 'push', 'running', "waiting for the person's yes to push fix/x");
  const waiting = chatFocus(get()).progress!;
  assert.equal(waiting.steps.find((c) => c.id === 'chat-push')!.tone, 'blue');
  assert.deepEqual(waiting.phases.map((p) => p.status), ['running']);
  l.noteChatJobStep(m, 'push', 'done', 'pushed fix/x (abcd1234)');
  l.noteChatJobStep(m, 'reply', 'done', 'resolved 3 of 4 threads');
  const p = chatFocus(get(), { progressStep: 'chat-checks' }).progress!;
  assert.equal(p.steps.length, 6, 'six chips');
  assert.deepEqual(p.steps.map((c) => c.count ?? '-'), ['-', '-', '2/2', '1/1', '1/1', '1/1'], 'done and redone count (ruling 7): the redone failure and the pass');
  assert.deepEqual(p.phases.map((r) => `${r.status}|${r.tone}`), ['redone|grey', 'done|green'], 'the retry that passed made the failed row redone');
  assert.deepEqual(p.trail.map((c) => `${c.label}|${c.tone}`), ['Checks|green', 'Commit|green', 'Push|green', 'Reply|blue'], 'one chip per step reached');
  assert.equal(chatFocus(get()).progress!.selected, 'chat-reply');
  const html = renderFocus(chatFocus(get()));
  assert.equal((html.match(/data-act="pstep"/g) ?? []).length, 6, 'six chips, each once');
  assert.match(get().log ?? '', /Reply: resolved 3 of 4 threads/, 'the call is also an Activity line');
  assert.equal((get().log ?? '').match(/Commit: 2 commits on fix\/x/g)?.length, 1, 'logged once, not twice');
});

test('M4b chat job: a call with no matching record writes nothing (none, an address plan being drafted, several)', () => {
  const l = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  assert.equal(l.noteChatJobStep({ repo: 'org/app', number: 7 }, 'checks', 'done', 'x'), false, 'no record');
  const draft = l.dispatch('address', { repo: 'org/app', number: 7 }, 'plan');
  assert.equal(l.noteChatJobStep({ repo: 'org/app', number: 7 }, 'checks', 'done', 'x'), false, 'an address record without a head is a plan being drafted');
  assert.equal(l.get(draft)!.progress, undefined);
  const a = l.dispatch('fix', { repo: 'org/app', number: 8 }, 'a', { head: 'h' });
  const b = l.dispatch('fix', { repo: 'org/app', number: 9 }, 'b', { head: 'h' });
  assert.equal(l.noteChatJobStep({ remote: 'https://github.com/org/app.git' }, 'push', 'done', 'x'), false, 'two records on the repo: ambiguous, nothing');
  assert.equal(l.get(a)!.progress, undefined);
  assert.equal(l.get(b)!.progress, undefined);
  assert.equal(l.noteChatJobStep({ remote: 'https://github.com/org/app.git', number: undefined, repo: undefined, key: undefined }, 'push', 'done', 'x'), false);
  assert.equal(l.noteChatJobStep({ repo: 'org/app', number: 9 }, 'push', 'done', 'x'), true, 'the pull request names exactly one');
});

// Two chat jobs on one repo are told apart by the worktree's branch (the job's recorded head branch).
test('M4b-fix: two address jobs on one repo each get their own rows by branch; the same branch twice is ambiguous and writes nothing', () => {
  const l = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  const remote = 'https://github.com/org/app.git';
  const a = l.dispatch('address', { repo: 'org/app', number: 7 }, 'a', { head: 'h1', branch: 'feature/a' });
  const b = l.dispatch('address', { repo: 'org/app', number: 8 }, 'b', { head: 'h2', branch: 'feature/b' });
  assert.equal(l.noteChatJobStep({ remote, branch: 'feature/a' }, 'push', 'done', 'pushed a'), true);
  assert.equal(l.noteChatJobStep({ remote, branch: 'feature/b' }, 'push', 'done', 'pushed b'), true);
  const rowsOf = (id: string) => l.get(id)!.progress!.find((p) => p.step === 'chat-push')!.phases.map((p) => p.label);
  assert.deepEqual(rowsOf(a), ['pushed a'], 'exactly one row, its own');
  assert.deepEqual(rowsOf(b), ['pushed b']);
  assert.equal(l.noteChatJobStep({ remote, branch: 'feature/other' }, 'push', 'done', 'x'), false, 'an unknown branch on an ambiguous repo: nothing');
  assert.equal(l.noteChatJobStep({ remote }, 'push', 'done', 'x'), false, 'no branch: still ambiguous');
  const c = l.dispatch('fix', { repo: 'org/app', number: 9 }, 'c', { head: 'h3', branch: 'feature/a' });
  assert.equal(l.noteChatJobStep({ remote, branch: 'feature/a' }, 'push', 'done', 'dup'), false, 'two jobs on the same branch: ambiguous');
  assert.equal(rowsOf(a).length, 1);
  assert.equal(l.get(c)!.progress, undefined);
});

test('M4b-fix: a touch-up has a record (kind agent, agent touchup): rows land on it, a new head ends it, a refusal fails it, and it is no other kind', () => {
  const l = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  const id = l.dispatch('touchup', { repo: 'org/app', number: 5 }, 'touch', { head: 'h1', branch: 'feature/t' });
  const r = l.get(id)!;
  assert.equal(r.kind, 'agent');
  assert.equal(r.agent, 'touchup');
  assert.equal(r.status, 'running');
  assert.equal(l.noteChatJobStep({ repo: 'org/app', number: 5 }, 'checks', 'done', 'ok'), true);
  assert.equal(l.get(id)!.progress!.find((p) => p.step === 'chat-checks')!.phases.length, 1);
  assert.deepEqual(l.chatRunsOver([{ repo: 'org/app', number: 5, headSha: 'h1' }]), [], 'same head: still running');
  const over = l.chatRunsOver([{ repo: 'org/app', number: 5, headSha: 'h2' }]);
  assert.deepEqual(over.map((o) => [o.id, o.agent]), [[id, 'touchup']]);
  l.finishDispatch(id, over[0]!.why, true);
  assert.equal(l.respondMatching({ repo: 'org/app', number: 5 }, 'touchup'), 1);
  assert.equal(l.get(id)!.status, 'done');
  const bad = l.dispatch('touchup', { repo: 'org/app', number: 6 }, 'touch', { head: 'h1' });
  l.finishDispatch(bad, 'the chat did not take it', false);
  assert.equal(l.get(bad)!.status, 'failed');
  assert.equal(l.chatRunsOver([{ repo: 'org/app', number: 6, headSha: 'h1' }]).length, 0, 'a failed record is not running: never ended twice');
});

test('A phase\'s detail reads as prose: another\'s words a quote, a long text folded, a list as markdown', () => {
  const said = phaseProse("No further change: the writer answered the review's findings instead (The writer said: the guard is already at line 4)");
  assert.match(said, /^<p class="pd">No further change: the writer answered the review&#39;s findings instead<\/p><blockquote class="pq"><span class="lbl">The writer said<\/span><p class="pd">the guard is already at line 4<\/p><\/blockquote>$/);
  const long = phaseProse(`Self-Review left 2 finding(s) open. ${'The reason is long. '.repeat(20)}`);
  // The head, then only the rest
  assert.match(long, /^<details class="pd pfold"><summary>Self-Review left 2 finding\(s\) open\. The reason is long\.<span class="more" aria-hidden="true">…<\/span><\/summary><p class="cont">The reason is long\./);
  assert.doesNotMatch(long.split('<p class="cont">')[1]!, /Self-Review left/, 'opened, the head is not repeated');
  assert.match(phaseProse('Open:\n- src/a.ts: one\n- src/b.ts: two'), /^<div class="pd md">[\s\S]*<li>/);
  assert.equal(phaseProse('  '), '');
});

test('A phase reads its code as code, the repository by its own name (the rest in its tooltip)', () => {
  const f = focus(rec({ stage: 'Development', gate: undefined, status: 'running', progress: [{ step: 'development', phases: [ph('Pass `getRowId` to the grid', 'done', { repo: 'ghe.example.test/acme/widget-ui', writer: 'dev', detail: 'No change needed: `page.tsx` already passes it' })] }] }));
  const html = renderFocus(f);
  assert.match(html, /<span class="pl">Pass <code>getRowId<\/code> to the grid<\/span>/);
  assert.match(html, /<p class="pm mono" title="ghe\.example\.test\/acme\/widget-ui">widget-ui<\/p>/, 'no "dev" role on the line');
  assert.match(html, /<p class="pd">No change needed: <code>page\.tsx<\/code> already passes it<\/p>/);
});


test('A fold cuts at a sentence (never at a colon or inside code) and opens onto the rest; the step counts its items, the parts inside their phase', async () => {
  const { splitHead, countOf, progressOf, renderProgress } = await import('./focus.js');
  const d = '4 files: a.tsx, b.tsx, c.cy.ts, d.cy.ts. The new plan needed no further change: The service user form and image upload form already show an error alert on a refused save, and both Cypress specs already assert it.';
  const [head, rest] = splitHead(d);
  assert.equal(head, '4 files: a.tsx, b.tsx, c.cy.ts, d.cy.ts.');
  assert.equal(`${head} ${rest}`, d);
  const [h2] = splitHead('Run `yarn test:e2e --spec cypress/e2e/a.cy.ts. And more` and then something else that goes on for long enough to fold it.');
  assert.equal((h2.match(/`/g) ?? []).length % 2, 0, 'never inside a code span');
  const ph = (id: string, status: PhaseStatus, extra: Partial<StepPhase> = {}): StepPhase => ({ id, label: id, status, ...extra });
  const dev: StepPhase[] = [
    ph('write', 'done', { label: 'Write the change', detail: '4 files: src/a.tsx, src/b.tsx, cypress/c.cy.ts, cypress/d.cy.ts. The new plan needed no further change: it is all there.' }),
    ...[1, 2, 3, 4].map((n) => ph(`part:${n}`, 'done', { label: `Make part ${n} do the thing it is meant to do, at length, so that the goal is long enough to fold into one line here`, writer: 'dev', repo: 'acme/acme-admin', detail: `1 file: src/x${n}.tsx` })),
    ph('integration', 'done', { label: 'Opus integration', detail: 'accepted' }),
  ];
  assert.equal(countOf(dev), '5/5', 'four parts and the integration; the phase that holds the parts is their header');
  assert.equal(countOf([ph('a', 'done'), ph('b', 'running')]), '1/2');
  const record = { id: 'r', kind: 'run', key: 'ABC-1', title: 't', status: 'running', progress: [{ step: 'development', phases: dev }] } as unknown as WorkRecord;
  const view = progressOf(record, 'development')!;
  assert.equal(view.steps.find((c) => c.id === 'development')!.count, '5/5');
  assert.deepEqual(view.phases.map((r) => [r.label, r.parts?.length ?? 0]), [['Write the change', 4], ['Opus integration', 0]]);
  assert.equal(view.phases[0]!.meta, 'acme-admin', 'the shared repository once, on the header');
  assert.equal(view.phases[0]!.text, 'The new plan needed no further change: it is all there.', 'the parts name their files: the header keeps the rest');
  assert.deepEqual(view.phases[0]!.parts!.map((r) => [r.files, r.meta]), [['x1.tsx', undefined], ['x2.tsx', undefined], ['x3.tsx', undefined], ['x4.tsx', undefined]]);
  const html = renderProgress(view);
  assert.match(html, /<span class="pc">4 of 4 parts done<\/span>/);
  assert.equal((html.match(/<li class="prt /g) ?? []).length, 4);
  assert.match(html, /<li class="prt [^"]*"><i class="dot" aria-hidden="true"><\/i><div class="pb"><span class="pf mono">x1\.tsx<\/span><details class="pg pfold"><summary>Make part 1 do the thing/);
});

test('A chat job plans first, then each item is addressed: Plan lists how, Address holds the items as parts with their files, counted as items', () => {
  const { l, get, m } = chatJob();
  assert.equal(l.chatJobPlan(m, [
    { item: 'Stop the oversized-file path from triggering setUploadError', how: 'Throw a distinct InvalidFileError at line 88 and skip it in onError', files: ['src/app/components/ImageUploadForm.tsx'], verify: 'a Cypress test for an oversized file' },
    { item: 'Render a fixed user-friendly error message', how: 'Replace mutation.error.message with a constant, log the raw text', verify: 'both refusal tests check the friendly text' },
  ]), true);
  const planned = chatFocus(get(), { progressStep: 'chat-plan' }).progress!;
  assert.equal(planned.steps.find((c) => c.id === 'chat-plan')!.count, '2/2');
  assert.equal(planned.steps.find((c) => c.id === 'chat-address')!.count, '0/2', 'two items queued; the header is not one');
  assert.match(planned.phases[0]!.text ?? '', /^- \*\*How:\*\* Throw a distinct InvalidFileError[\s\S]*- \*\*Where:\*\* `src\/app\/components\/ImageUploadForm\.tsx`[\s\S]*- \*\*Verified by:\*\* a Cypress test/);
  assert.equal(l.chatJobAddressed(m, 1, [{ path: 'src/app/components/ImageUploadForm.tsx', added: 21, removed: 11 }, { path: 'cypress/e2e/images.cy.ts', added: 10, removed: 2 }], 'InvalidFileError skips the alert; a test covers it'), true);
  const one = chatFocus(get(), { progressStep: 'chat-address' }).progress!;
  assert.equal(one.steps.find((c) => c.id === 'chat-address')!.count, '1/2');
  assert.deepEqual(one.phases.map((r) => [r.label, r.status, r.parts?.length ?? 0]), [['Address the approved items', 'running', 2]]);
  assert.deepEqual(one.phases[0]!.parts!.map((r) => [r.status, r.files ?? '', r.text ?? '']), [['done', 'ImageUploadForm.tsx +21 −11, images.cy.ts +10 −2', 'InvalidFileError skips the alert; a test covers it'], ['queued', '', '']]);
  l.chatJobAddressed(m, 2, [], 'the friendly text is shown');
  assert.equal(chatFocus(get(), { progressStep: 'chat-address' }).progress!.phases[0]!.status, 'done', 'every item done: the header is done');
  assert.equal(l.chatJobAddressed(m, 3, [], 'x'), false, 'no such item');
  assert.deepEqual(get().trail?.map((t) => `${t.from}>${t.to}`), ['Plan>Address']);
});

test('A refinement has a Progress tab: its six stages, each stage line a row, what came before done, the ending on the last row', () => {
  const l = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  const id = l.startRefine('ABC-7', 'dev', 'Refine it');
  l.refineStage('ABC-7', 'investigate', 'Reading the upload form, its mutation and the two Cypress specs. The refused-save path never sets an error, so the form closes silently; the alert component exists already.');
  l.refineStage('ABC-7', 'questions', 'Asked: should the alert show the backend text?');
  const rec = l.get(id)!;
  const view = progressOf(rec, 'investigate')!;
  assert.deepEqual(view.steps.map((c) => `${c.label}|${c.count ?? '-'}`), ['Context|1/1', 'Investigate|1/1', 'Questions|0/1', 'Draft|-', 'Approve|-', 'Post|-']);
  assert.equal(view.phases[0]!.label, 'Reading the upload form, its mutation and the two Cypress specs.', 'a long line: its first sentence is the row');
  assert.match(view.phases[0]!.text ?? '', /^The refused-save path never sets an error/);
  l.finishRefine('ABC-7', 'posted', 'posted on ABC-7');
  const done = progressOf(l.get(id)!, 'post')!;
  assert.deepEqual(done.phases.map((r) => [r.label, r.status]), [['Posted on the ticket', 'done']]);
  assert.ok(l.get(id)!.progress!.every((s) => s.phases.every((p) => p.status === 'done')), 'nothing left running');
});


test('A refinement that goes back a stage leaves no row at work, and its ending closes everything', () => {
  const l = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  const id = l.startRefine('ABC-8', 'dev', 'Refine it');
  l.refineStage('ABC-8', 'draft', 'Drafting');
  l.refineStage('ABC-8', 'questions', 'One more question');
  l.finishRefine('ABC-8', 'failed', 'the model stopped');
  assert.ok(l.get(id)!.progress!.every((s) => s.phases.every((p) => p.status !== 'running')), JSON.stringify(l.get(id)!.progress));
  assert.deepEqual(l.get(id)!.trail?.map((t) => `${t.from}>${t.to}${t.back ? ' back' : ''}`), ['Context>Draft', 'Draft>Questions back']);
});

test('C-11: a run recorded by 2.5.4 (a Validation step of its own, Self-Review before Tests) is drawn in today order without Validation, and its Validation question reads as Checks', () => {
  const old54: RunStep[] = (['research', 'planning', 'development', 'self-review', 'validation', 'tests', 'checks', 'docs', 'commit-push', 'pr'] as const).map((id) => ({ id, label: id === 'self-review' ? 'Self-Review' : (LABEL[id] ?? id) }));
  const record = rec({ steps: old54, stage: 'Validation', gate: 'validation', status: 'waiting', progress: [{ step: 'validation', phases: [ph('Criteria', 'running')] }, { step: 'tests', phases: [ph('Run', 'done')] }] });
  const bar = barOf(record)!;
  assert.deepEqual(bar.map((b) => b.id), ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr'], 'no validation chip; Tests before Self-Review, as today');
  assert.equal(bar.find((b) => b.state === 'current' || b.state === 'waiting')?.id, 'checks', 'the Validation question is the end of Checks');
  assert.ok(!openSteps(record).some((o) => o.id === 'validation'), 'no open step named validation');
});

test('The answer to a review says where it is, and one that needs no change ends when its answers are on GitHub', () => {
  const l = new WorkLedger(new MemoryLedgerStore());
  const pr = { repo: 'acme/api', number: 7 };
  const at = () => answerStep(l.get(l.agentId('address', pr))!);
  l.dispatch('address', pr, 'T');
  assert.equal(at(), 'research', 'the first reading');
  const id = l.dispatch('address', pr, 'T', { head: 'h1', branch: 'b' });
  assert.equal(at(), 'weigh');
  assert.ok(l.chatJobPlan(pr, [{ item: 'Rename it', how: 'Say it is the public name', reply: true, because: 'Two clients read it', looked: ['src/a.ts:4'] }, { item: 'Add a test', how: 'add it', because: 'nothing covers it', looked: ['src/a.test.ts'] }]));
  assert.deepEqual([at(), l.chatJobChanges(pr), l.chatJobKind(pr)], ['change', 1, 'address']);
  const shown = l.get(id)!.progress!.find((p) => p.step === 'chat-plan')!.phases;
  assert.match(shown[0]!.detail!, /No change, a reply:\*\* Two clients read it[\s\S]*Read:\*\* `src\/a\.ts:4`/);
  assert.match(shown[1]!.detail!, /\*\*Change:\*\* nothing covers it/);
  l.noteChatJobStep(pr, 'checks', 'done', 'x');
  assert.equal(at(), 'checks');
  l.noteChatJobStep(pr, 'push', 'done', 'x');
  assert.equal(at(), 'push');
  assert.ok(l.chatJobPlan(pr, [{ item: 'Rename it', how: 'Say why not', reply: true, because: 'Two clients read it', looked: ['src/a.ts:4'] }]));
  assert.equal(at(), 'reply', 'nothing to change: straight to the answers');
  const later = new Date(Date.now() + 60_000).toISOString();
  const over = (o: object = {}) => l.chatRunsOver([{ ...pr, headSha: 'h1', ...o }]).map((x) => x.why);
  assert.deepEqual(over({ authorRepliedAt: later }), [], 'its item is not done yet');
  l.chatJobAddressed(pr, 1, [], 'answered');
  assert.deepEqual(over(), [], 'GitHub shows no answer yet');
  assert.deepEqual(over({ authorRepliedAt: later }), ['Every comment was answered, and none needed a change.']);
});
