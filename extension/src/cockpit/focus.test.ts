// Item 4: the Focus pane's model and renderer. Pure: invented items from the real queue builder, hand-built story data.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DoubleCheckResult } from '../acceptance/doubleCheck.js';
import type { TicketStory } from '../acceptance/story.js';
import { buildQueue, PIPELINE_STAGES, type PrInput, type QueueItem, type RunInput, type TicketInput } from '../queue/states.js';
import type { PrRow } from '../viewers/types.js';
import { NO_FURTHER_CHANGE } from '../devagent/pipeline/gates.js';
import { choiceOfButtons } from './choice.js';
import { sendBackText, barOf, buildFocus, chatJobBarOf, esc, onlyLabel, renderBar, renderFocus, renderMerge, renderStart, TABS, type FocusInput } from './focus.js';
import type { WorkRecord } from './ledger.js';
import { startViewOf } from './startControl.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const ME = 'alice-dev';
const REPO = 'ghe.example.test/acme/widget-api';

function itemsOf(over: { prs?: PrInput[]; tickets?: TicketInput[]; runs?: RunInput[]; decisions?: Parameters<typeof buildQueue>[0]['decisions'] }): QueueItem[] {
  return buildQueue({ now: NOW, me: { github: ME, jira: ME }, ...over }).items;
}
const pr = (over: Partial<PrInput> = {}): PrInput => ({ repo: REPO, number: 7, title: 'Add retries', author: 'bob-dev', createdAt: new Date(NOW - 86_400_000).toISOString(), draft: false, ci: 'passing', review: 'pending', merge: 'clean', ...over });
const ticket = (over: Partial<TicketInput> = {}): TicketInput => ({ key: 'ABC-1', summary: 'Do a thing', status: 'To Do', assignee: null, reporter: 'rita', created: new Date(NOW - 86_400_000).toISOString(), recent: 'added', labels: ['refine-by-devs'], ...over });

const record = (over: Partial<WorkRecord> = {}): WorkRecord => ({ id: 'run:ABC-1', kind: 'run', title: 'Do a thing', key: 'ABC-1', status: 'running', startedAt: NOW - 1000, updatedAt: NOW, ...over });

const story = (over: Partial<TicketStory> = {}): TicketStory =>
  ({
    key: 'ABC-1',
    summary: 'Do a thing',
    type: 'Story',
    status: 'To Do',
    reporter: 'rita',
    assignee: null,
    description: 'Line one\nLine two <b>',
    url: 'https://jira.example.test/browse/ABC-1',
    criteria: {
      key: 'ABC-1',
      empty: false,
      source: 'field',
      tag: { label: 'Field: Acceptance Criteria', trust: 'ticket' },
      confidence: 1,
      confidenceLevel: 'high',
      headline: '2 criteria from the Acceptance Criteria field',
      rows: [
        { id: 'c1', text: 'It retries', questions: [], testLine: 'retry three times' },
        { id: 'c2', text: 'It logs', questions: ['Which level?'], done: false },
      ],
      generalQuestions: ['Is there a cap?'],
      looked: [],
      actions: { propose: true, needsConfirmation: false },
    },
    beforeYouStart: [{ id: 'h1', kind: 'related-pr', level: 'attention', size: 'large', text: 'A PR already names this ticket', action: 'open-pr', ref: { repo: REPO, number: 7 } }],
    ...over,
  }) as unknown as TicketStory;

const dc = (over: Partial<DoubleCheckResult> = {}): DoubleCheckResult =>
  ({
    key: 'ABC-1',
    storyHash: 'h',
    at: NOW,
    findings: [{ text: 'What is the cap?' }, { text: 'Which level?' }],
    preview: { areas: ['retry'], files: ['src/retry.ts'], untestable: [] },
    testPlan: [{ criterionId: 'c1', line: 'retry three times' }],
    summary: { label: '2 open questions', weight: 'large', tone: 'warn' },
    startAnyway: true,
    questionsComment: 'Please clarify.',
    ...over,
  }) as unknown as DoubleCheckResult;

const prRow = (over: Partial<PrRow> = {}): PrRow =>
  ({ key: 'k', repo: REPO, number: 7, title: 'Add retries', author: 'bob-dev', url: 'https://ghe.example.test/acme/widget-api/pull/7', ageDays: 1, headSha: 'a', headRef: 'feat', draft: false, ci: 'failing', failingChecks: ['unit'], review: 'changes_requested', pendingReviewers: ['carol'], merge: 'conflicts', mine: true, reviewRequested: false, needsAttention: true, attention: ['CI failed'], changed: ['new commits'], ...over }) as PrRow;

const focusOf = (item: QueueItem, over: Partial<FocusInput> = {}) => buildFocus({ item, now: NOW, ...over });

// ---- barOf ---------------------------------------------------------------------------------------------------------------------

test('barOf: no bar for ad-hoc work or without a record', () => {
  assert.equal(barOf(undefined), undefined);
  assert.equal(barOf({ kind: 'adhoc', stage: 'Development', status: 'running' }), undefined);
});

test('barOf: before any stage is parsed, Research (the first stage of the design) is current while running and the rest are todo', () => {
  const bar = barOf({ kind: 'run', status: 'running' })!;
  assert.deepEqual(bar.map((s) => s.name), [...PIPELINE_STAGES]);
  assert.deepEqual(bar.map((s) => s.state), PIPELINE_STAGES.map((_, i) => (i === 0 ? 'current' : 'todo')));
  assert.equal(barOf({ kind: 'run', status: 'waiting' })![0]!.state, 'todo');
});

test('barOf: everything before the stage is done; the stage is current, waiting at a gate, failed on failure, done when finished', () => {
  const at = (status: WorkRecord['status']) => barOf({ kind: 'run', stage: 'Tests', status })!.map((s) => s.state);
  const n = PIPELINE_STAGES.indexOf('Tests');
  assert.deepEqual(at('running'), PIPELINE_STAGES.map((_, i) => (i < n ? 'done' : i === n ? 'current' : 'todo')));
  assert.equal(at('waiting')[n], 'waiting');
  assert.equal(at('failed')[n], 'failed');
  assert.equal(at('done')[n], 'done');
  assert.deepEqual(at('failed').slice(0, n), Array(n).fill('done'));
});

test('renderBar marks the active step for assistive tech', () => {
  const html = renderBar(barOf({ kind: 'run', stage: 'Commit & Push', status: 'waiting' })!);
  assert.match(html, /<li class="stage waiting" aria-current="step">/);
  assert.match(html, /<li class="stage done">/);
  assert.equal((html.match(/aria-current/g) ?? []).length, 1);
});

// ---- buildFocus: story first -------------------------------------------------------------------------------------------------------

test('story first: only for an unstarted TICKET with no record; it carries the story, the Start control and the double-check offer, and no tabs', () => {
  const item = itemsOf({ tickets: [ticket()] })[0]!;
  const f = focusOf(item, { story: story(), start: startViewOf('assign') });
  assert.ok(f.story);
  assert.equal(f.start?.phase, 'assign');
  assert.deepEqual(f.doubleCheckOffer, { running: false });
  assert.equal(f.tabs, undefined);
  assert.equal(f.story!.criteria[0]!.chip, 'Field: Acceptance Criteria');
  assert.equal(f.story!.criteria[0]!.trust, 'ticket');
  assert.equal(focusOf(item, { story: story(), start: startViewOf('assign'), doubleCheckRunning: true }).doubleCheckOffer?.running, true);
  // with a record the tabs come back and the offer goes
  const withRecord = focusOf(item, { story: story(), start: startViewOf('start'), record: record() });
  assert.ok(withRecord.tabs);
  assert.equal(withRecord.doubleCheckOffer, undefined);
  // without a start control it is not story-first
  assert.ok(focusOf(item, { story: story() }).tabs);
  // a PR is never story-first
  const prItem = itemsOf({ prs: [pr()] })[0]!;
  assert.ok(focusOf(prItem, { story: story(), start: startViewOf('assign') }).tabs);
});

test('a finished double-check replaces the offer and sizes by weight; a clear one is small and green', () => {
  const item = itemsOf({ tickets: [ticket()] })[0]!;
  const big = focusOf(item, { story: story(), start: startViewOf('assign'), doubleCheck: dc() });
  assert.equal(big.doubleCheckOffer, undefined);
  assert.equal(big.doubleCheck!.large, true);
  assert.equal(big.doubleCheck!.tone, 'yellow');
  assert.deepEqual(big.doubleCheck!.questions, ['What is the cap?', 'Which level?']);
  assert.equal(big.doubleCheck!.canPostQuestions, true);
  const clear = focusOf(item, { story: story(), start: startViewOf('assign'), doubleCheck: dc({ findings: [], summary: { label: 'Clear to start', weight: 'small', tone: 'ok' } as unknown as DoubleCheckResult['summary'], questionsComment: '' }) });
  assert.equal(clear.doubleCheck!.large, false);
  assert.equal(clear.doubleCheck!.tone, 'green');
  assert.equal(clear.doubleCheck!.canPostQuestions, false);
});

// ---- the decision per state -------------------------------------------------------------------------------------------------------

test('lifecycle orders: Move to Done has two buttons (post the note, or edit it first), In Review and In Progress have one; each carries the item id', () => {
  const item = itemsOf({ decisions: [{ id: 'dec-1', key: 'ABC-2', text: 'acme/widget-api#7 was merged. Move ABC-2 to Done, with this note.', kind: 'decide-done' }] })[0]!;
  const f = focusOf(item, { lifecycle: { id: 'dec-1', kind: 'decide-done', text: 'acme/widget-api#7 was merged. Move ABC-2 to Done, with this note.', comment: 'Merged in #7.' } });
  assert.deepEqual(f.decision!.buttons.map((b) => [b.id, b.label]), [['life-accept', 'Move to Done and post the note'], ['life-edit', 'Edit the note first']]);
  assert.ok(f.decision!.buttons.every((b) => b.data === 'dec-1'));
  assert.equal(f.decision!.buttons[0]!.primary, true);
  assert.equal(f.decision!.detail, 'Merged in #7.');
  const o = focusOf(item, { lifecycle: { id: 'dec-2', kind: 'offer-review', text: 'Move ABC-2 to In Review.' } });
  assert.deepEqual(o.decision!.buttons.map((b) => [b.id, b.label]), [['life-accept', 'Move to In Review']]);
  assert.equal(o.decision!.detail, undefined);
  const s = focusOf(item, { lifecycle: { id: 'order-start:ABC-2', kind: 'order-start', text: 'Move ABC-2 to In Progress.' } });
  assert.deepEqual(s.decision!.buttons.map((b) => [b.id, b.label, b.data]), [['life-accept', 'Move to In Progress', 'order-start:ABC-2']]);
  assert.ok(![f, o, s].some((x) => x.decision!.buttons.some((b) => b.id === 'life-decline' || /Not now|\?/.test(b.label))));
});

test('agent-ready: the result is the text, "Open the review" for a review and "Open the result" otherwise, plus "Done, clear it"', () => {
  const runs = (agent: 'review' | 'refine'): RunInput[] => [{ key: 'ABC-1', title: 't', status: 'done', dispatch: { agent, finished: true } }];
  const rev = focusOf(itemsOf({ runs: runs('review') })[0]!, { record: record({ kind: 'agent', agent: 'review', result: '3 comments drafted' }) });
  assert.equal(rev.decision!.text, '3 comments drafted');
  assert.deepEqual(rev.decision!.buttons.map((b) => b.label), ['Open the review', 'Done, clear it']);
  const ref = focusOf(itemsOf({ runs: runs('refine') })[0]!, { record: record({ kind: 'agent', agent: 'refine' }) });
  assert.equal(ref.decision!.buttons[0]!.label, 'Open the result');
  assert.match(ref.decision!.text, /Refine ready\. A human step is due/);
});

test('a gate: the question is the gate text (or the reason); 2.4.4: plain answers, Approve, Decline and Check in chat (never "Go with agent recommendation")', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision' }] })[0]!;
  const f = focusOf(item, { record: record({ status: 'waiting', gate: 'decision', gateText: 'Push to origin?' }) });
  assert.equal(f.decision!.text, 'Push to origin?');
  assert.deepEqual(f.decision!.buttons.map((b) => b.id), ['gate-approve', 'gate-refuse', 'gate-chat']);
  assert.deepEqual(f.decision!.buttons.map((b) => b.label), ['Approve', 'Decline', 'Check in chat']);
  assert.equal(f.decision!.buttons[0]!.primary, true);
  assert.ok(f.bar, 'a run with a record has the bar');
  const noText = focusOf(item, { record: record({ status: 'waiting', gate: 'decision' }) });
  assert.equal(noText.decision!.text, item.reason);
  assert.equal(focusOf(item).decision, undefined, 'without the record there is nothing to open');
});

test('B3: every answer button of a gate card carries the runId and gateId of the question it shows', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision', stage: 'Planning' }] })[0]!;
  const gate = { runId: 'run-ABC-1', gateId: 'g9', step: 'planning' as const, repos: [], title: 'Plan?' };
  const f = focusOf(item, { record: record({ status: 'waiting', gate: 'planning', stage: 'Planning', gateText: 'Approve the plan?' }), gate });
  const answers = f.decision!.buttons.filter((b) => ['gate-approve', 'gate-revise', 'gate-refuse'].includes(b.id));
  assert.equal(answers.length, 3);
  for (const b of answers) assert.deepEqual(JSON.parse(b.data ?? 'null'), ['run-ABC-1', 'g9'], b.id);
  const live = focusOf(item, { record: record({ status: 'waiting', gate: 'live', gateText: 'Run it?' }), gate: { ...gate, step: 'live' as const } });
  for (const b of live.decision!.buttons.filter((x) => x.id === 'gate-agent' || x.id === 'gate-refuse')) assert.deepEqual(JSON.parse(b.data ?? 'null'), ['run-ABC-1', 'g9'], b.id);
});

test('S2: the Jira consent card (a live gate for the repo "Jira") has its own copy on the same card; an AWS/ITSM live gate keeps the live-action copy', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision', stage: 'Planning' }] })[0]!;
  const base = { runId: 'jira-1', gateId: 'g1', step: 'live' as const, title: 'Jira write needs you: x' };
  const rec = record({ status: 'waiting', gate: 'live', gateText: 'Write it?' });
  const jira = focusOf(item, { record: rec, gate: { ...base, repos: [{ repo: 'Jira', files: [] }] } }).decision!;
  assert.match(jira.foot!, /^Approve writes exactly this to Jira, once\./);
  assert.doesNotMatch(jira.foot!, /15 minutes/);
  assert.deepEqual(jira.buttons.filter((b) => ['gate-agent', 'gate-refuse', 'gate-chat'].includes(b.id)).map((b) => b.label), ['Approve this write', 'Refuse', 'Change it in chat']);
  const aws = focusOf(item, { record: rec, gate: { ...base, repos: [{ repo: 'aws', files: [] }] } }).decision!;
  assert.match(aws.foot!, /15 minutes/);
  assert.equal(aws.buttons.find((b) => b.id === 'gate-agent')!.label, 'Approve this action');
});

test('The plan gate shows the whole plan in the card (scrollable), with Approve plan, Open the plan and Change it in chat', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision', stage: 'Planning' }] })[0]!;
  const plan = '## Plan\n1. Read the permissions on each request.\n2. Add a test.';
  const f = focusOf(item, { record: record({ status: 'waiting', gate: 'planning', stage: 'Planning', gateText: 'J.O.B.S: approve the plan for ABC-1?' }), planText: plan });
  assert.equal(f.decision!.detail, plan.trim());
  assert.deepEqual(f.decision!.buttons.map((b) => [b.id, b.label]), [['gate-approve', 'Approve plan'], ['plan-open', 'Open the plan'], ['gate-revise', 'Rewrite the plan'], ['gate-refuse', 'Decline'], ['gate-chat', 'Check in chat']]);
  assert.match(renderFocus(f), /<div class="note md"><h4>Plan<\/h4><ol><li>Read the permissions/, 'formatted, not raw Markdown');
  // Another gate is unchanged, plan or not.
  const other = focusOf(item, { record: record({ status: 'waiting', gate: 'decision', gateText: 'Push to origin?' }), planText: plan });
  assert.equal(other.decision!.detail, undefined);
});

test('A PR whose ticket is reviewed in its own chat offers no review of its own: a blue card says where, with Open the review chat', () => {
  const item = itemsOf({ prs: [pr()] })[0]!;
  const running = focusOf(item, { ticketReview: { key: 'ABC-1', chat: 'Review - ABC-1', running: true } });
  assert.equal(running.decision!.tone, 'blue');
  assert.equal(running.decision!.label, 'In review');
  assert.match(running.decision!.text, /Reviewed with the other pull requests of ABC-1 in the chat Review - ABC-1\. .*nothing to decide here/);
  assert.deepEqual(running.decision!.buttons.map((b) => [b.id, b.label]), [['chat-open', 'Open the review chat']]);
  assert.ok(!running.actions.some((a) => a.id === 'pr-review' || a.id === 'pr-recheck'), 'no Draft a review or Re-check in the header either');
  assert.ok(running.actions.some((a) => a.id === 'chat-open' && a.label === 'Open the review chat'));
  const ready = focusOf(item, { ticketReview: { key: 'ABC-1', chat: 'Review - ABC-1', running: false } });
  assert.match(ready.decision!.text, /The verdict for the pull requests of ABC-1 is in the chat Review - ABC-1/);
  // A draft J.O.B.S holds for this PR is still its Verdict card.
  assert.equal(focusOf(item, { ticketReview: { key: 'ABC-1', chat: 'Review - ABC-1', running: true }, pendingPost: true, draft: { body: 'x', kind: 'review-post' } }).decision!.label, 'Verdict');
});

test('A PR whose ticket is reviewed in depth in the background: In review with its step and Open the review chat; stopped, why and Review again', () => {
  const item = itemsOf({ prs: [pr()] })[0]!;
  const running = focusOf(item, { ticketReview: { key: 'ABC-1', chat: 'Review - ABC-1', running: true, background: { status: 'running', step: 'Check out the repos' } } });
  assert.deepEqual([running.decision!.label, running.decision!.tone], ['In review', 'blue']);
  assert.match(running.decision!.text, /in depth in the background.*now at Check out the repos\. Nothing is asked or posted until its verdict/);
  assert.deepEqual(running.decision!.buttons.map((b) => [b.id, b.label, b.primary]), [['chat-open', 'Open the review chat', true]]);
  const stopped = focusOf(item, { ticketReview: { key: 'ABC-1', chat: 'Review - ABC-1', running: false, background: { status: 'stopped', step: 'Code, quality, intent, edge cases', reason: 'the model did not answer twice' } } });
  assert.equal(stopped.decision!.label, 'Stopped');
  assert.match(stopped.decision!.text, /stopped at Code, quality, intent, edge cases: the model did not answer twice\. Nothing was posted/);
  assert.deepEqual(stopped.decision!.buttons.map((b) => b.id), ['pr-review', 'chat-open']);
  // Its verdict, once drafted, is this PR's Verdict card.
  assert.equal(focusOf(item, { ticketReview: { key: 'ABC-1', chat: 'Review - ABC-1', running: false, background: { status: 'done', step: 'Validate & post' } }, pendingPost: true, draft: { body: 'x', kind: 'review-post' } }).decision!.label, 'Verdict');
});

test('a PR that needs review offers ONE Review (2.4.3: the in-depth chat review, run in the background); a drafted review is its Verdict card: edit, accept, then post with a verdict (caveat 1)', () => {
  const item = itemsOf({ prs: [pr()] })[0]!;
  assert.equal(item.stateId, 'needs-review');
  const f = focusOf(item);
  assert.deepEqual(f.decision!.buttons.map((b) => [b.id, b.label]), [['pr-review', 'Review']]);
  assert.match(f.decision!.buttons[0]!.title!, /in depth, in the background \(In review\).*nothing is asked until the verdict/);
  assert.equal(f.tab, 'pr', 'a PR opens on its own tab');
  // the draft is a "Verdict" card with its text editable in place, and the two verdicts at once:
  // Approve (no comment when the text is cleared) and Request Changes (needs a comment); Discard drops the draft.
  const draft = { body: 'Criterion 1 met.\nCriterion 2 not met: no test.', kind: 'review-post' as const };
  const pending = focusOf(item, { pendingPost: true, draft });
  assert.equal(pending.decision!.label, 'Verdict');
  assert.deepEqual(pending.decision!.buttons.map((b) => [b.id, b.label]), [['pr-approve', 'Approve'], ['pr-request-changes', 'Request Changes'], ['verdict-discard', 'Discard'], ['chat-open', 'Open the review chat']]);
  assert.ok(!pending.decision!.buttons.some((b) => b.primary), 'no proposal from J.O.B.S: no verdict is favoured');
  assert.deepEqual(pending.decision!.buttons.map((b) => b.tone ?? 'plain'), ['green', 'red', 'plain', 'plain'], 'Approve green, Request Changes red; Discard and Review in chat plain grey');
  // A card of actions keeps its buttons; only a question becomes options
  assert.match(renderFocus(pending), /class="act toned tone-green" data-act="pr-approve"[\s\S]*class="act toned tone-red" data-act="pr-request-changes"[\s\S]*class="act" data-act="verdict-discard"[\s\S]*class="act" data-act="chat-open"/);
  assert.match(pending.decision!.text, /clear it to approve without a comment\. Request Changes needs a comment\./);
  assert.equal(pending.decision!.editor!.text, draft.body);
  assert.ok(!pending.actions.some((a) => a.id === 'pr-review' || a.id === 'pr-approve'), 'the header neither drafts again nor posts: the card does');
  const html = renderFocus(pending);
  assert.match(html, /<textarea id="verdict-text" class="vtext" data-key="[^"]+#\d+"[^>]*>Criterion 1 met\.\nCriterion 2 not met: no test\.<\/textarea>/);
});

test('A review drafting in the background is Running "Drafting" on its agent row; its draft is the Verdict card on that row too', () => {
  const agentOnPr = itemsOf({ runs: [{ title: '[ABC-1] api', status: 'running', repo: REPO, dispatch: { agent: 'review', number: 7 } }] })[0]!;
  const rec = record({ id: 'agent:review:x', kind: 'agent', agent: 'review', repo: REPO, number: 7, status: 'running' });
  const f = focusOf(agentOnPr, { record: rec });
  assert.equal(f.decision!.label, 'Drafting');
  assert.deepEqual(f.decision!.buttons, []);
  const ready = focusOf(agentOnPr, { record: { ...rec, status: 'done', finished: true }, pendingPost: true, draft: { body: 'b', kind: 'review-post' } });
  assert.equal(ready.decision!.label, 'Verdict');
});

test('my PR states: changes requested, CI failed, blocked each point to the next step; a waiting PR has no decision', () => {
  const ch = focusOf(itemsOf({ prs: [pr({ author: ME, review: 'changes_requested' })] })[0]!);
  // on my own PR the comments are addressed: Address comments, or Open in chat (the Dev chat).
  assert.deepEqual(ch.decision!.buttons.map((b) => b.id), ['pr-address', 'address-chat']);
  const ci = focusOf(itemsOf({ prs: [pr({ author: ME, ci: 'failing' })] })[0]!);
  assert.deepEqual(ci.decision!.buttons.map((b) => b.id), ['pr-fix-checks']);
  assert.equal(ci.decision!.buttons[0]!.label, 'Fix it');
  assert.deepEqual(focusOf(itemsOf({ prs: [pr({ author: ME, ci: 'failing' })] })[0]!, { ownPr: false }).decision!.buttons.map((b) => b.id), ['tab-tests'], 'someone else\'s PR: see the checks only');
  const bl = focusOf(itemsOf({ prs: [pr({ author: ME, merge: 'conflicts' })] })[0]!);
  assert.deepEqual(bl.decision!.buttons.map((b) => b.id), ['tab-pr']);
  // Behind its base, my PR is updated from the card; with conflicts, an agent resolves them. Someone else's PR only shows why.
  const behindItem = itemsOf({ prs: [pr({ author: ME, review: 'approved', ci: 'passing', merge: 'behind', mergeStatus: 'behind' })] })[0]!;
  const behind = focusOf(behindItem, { pr: prRow({ merge: 'behind', mergeStatus: 'behind' }) });
  assert.deepEqual(behind.decision!.buttons.map((b) => [b.id, b.label]), [['pr-update-main', 'Update with main'], ['tab-pr', 'See what blocks it']]);
  const conflicted = focusOf(itemsOf({ prs: [pr({ author: ME, merge: 'conflicts' })] })[0]!, { pr: prRow({ merge: 'conflicts' }) });
  assert.deepEqual(conflicted.decision!.buttons.map((b) => b.id), ['pr-resolve-conflicts', 'tab-pr']);
  assert.deepEqual(focusOf(behindItem, { pr: prRow({ merge: 'behind', mergeStatus: 'behind' }), ownPr: false }).decision!.buttons.map((b) => b.id), ['tab-pr']);
  assert.equal(focusOf(itemsOf({ prs: [pr({ author: ME })] })[0]!).decision, undefined);
});

test('Needs refinement offers Refine as the decision: the technical refinement in Dev mode, the PO refinement in PO mode; never "Refine in PO mode"', () => {
  const item = itemsOf({ tickets: [ticket()] })[0]!;
  assert.deepEqual([focusOf(item).decision!.buttons[0]!.id, focusOf(item).decision!.buttons[0]!.label], ['refine-dev', 'Refine']);
  assert.deepEqual([focusOf(item, { mode: 'po' }).decision!.buttons[0]!.id, focusOf(item, { mode: 'po' }).decision!.buttons[0]!.label], ['refine-po', 'Refine']);
  for (const mode of ['dev', 'po'] as const) assert.ok(!JSON.stringify(focusOf(item, { mode })).includes('Refine in PO mode'));
});

// ---- tabs ---------------------------------------------------------------------------------------------------------------------------

test('the tabs are Activity, Progress, Criteria, Diff, Tests, Pull request; a ticket opens on Activity unless told otherwise', () => {
  assert.deepEqual(TABS.map((t) => t.label), ['Activity', 'Progress', 'Criteria', 'Diff', 'Tests', 'Pull request']);
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'running' }] })[0]!;
  assert.equal(focusOf(item).tab, 'activity');
  assert.equal(focusOf(item, { tab: 'diff' }).tab, 'diff');
});

test('Activity (2026-10-22: the most recent first) without the [jobs-*] prefix, decisions as chips, and a PR\'s changes on top', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'running' }] })[0]!;
  const f = focusOf(item, { record: record({ log: '[jobs-pipeline] one\n[jobs-pipeline] two', decisions: ['use a map'] }), pr: prRow() });
  const rows = f.tabs!.activity.rows;
  assert.ok(rows.some((r) => r.text === 'Changed since you looked: new commits'));
  assert.ok(rows.findIndex((r) => r.text === 'two') < rows.findIndex((r) => r.text === 'one'), 'most recent first');
  assert.ok(rows.some((r) => r.chip === 'Decision' && r.text === 'use a map'));
  assert.ok(rows.some((r) => r.text === 'CI failed' && r.tone === 'yellow'));
  assert.equal(focusOf(item).tabs!.activity.rows.length, 0);
  assert.match(focusOf(item).tabs!.activity.empty, /Nothing has happened/);
});

test('Criteria: rows carry the source chip, test lines and questions; general questions are yellow Question rows; Propose criteria is offered', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'running' }] })[0]!;
  const tab = focusOf(item, { story: story() }).tabs!.criteria;
  assert.equal(tab.rows[0]!.chip, 'Field: Acceptance Criteria');
  assert.match(tab.rows[0]!.sub!, /Test: retry three times/);
  assert.match(tab.rows[1]!.sub!, /Question: Which level\?/);
  assert.equal(tab.rows[1]!.tone, 'grey', 'not done');
  assert.deepEqual(tab.rows.at(-1), { text: 'Is there a cap?', chip: 'Question', tone: 'yellow' });
  assert.deepEqual(tab.actions, [{ id: 'propose-criteria', label: 'Propose criteria' }]);
  assert.match(focusOf(item).tabs!.criteria.empty, /load with the ticket/);
});

test('Tests: a PR with failing checks lists them in red; planned tests are chips; Diff has the branch; Pull request has the four lines', () => {
  const item = itemsOf({ prs: [pr({ author: ME, ci: 'failing' })] })[0]!;
  const f = focusOf(item, { pr: prRow(), record: record({ branch: 'feat/x', log: '10:01 [jobs-devagent] phase tests: unit done: unit `yarn test`: passed (10:01:00)\n10:02 [jobs-chat-job] Checks: the worktree is guarded: the plain git push is disabled there\n10:02 the failing pipelines (check / Check) go to Dev - ABC-1\nnothing' }), doubleCheck: dc(), diffLines: ['src/a.ts +3 -1'] });
  const tests = f.tabs!.tests;
  assert.deepEqual(tests.rows[0], { text: 'unit', chip: 'failing', tone: 'red' });
  assert.ok(tests.rows.some((r) => r.chip === 'Planned'));
  // Only J.O.B.S's own local results, in their own group; a chat job's log lines that merely say "check" are not test results
  const local = tests.groups!.find((g) => g.id === 'tests:local')!;
  assert.equal(local.title, 'Run here by J.O.B.S');
  assert.deepEqual(local.rows.map((r) => [r.text.includes('yarn test'), r.tone]), [[true, 'green']]);
  assert.ok(![...tests.rows, ...local.rows].some((r) => /guarded|go to Dev|nothing/.test(r.text)));
  assert.equal(tests.actions, undefined);
  const diff = f.tabs!.diff;
  assert.deepEqual(diff.rows.map((r) => r.text), ['Branch feat/x', 'src/a.ts +3 -1']);
  assert.equal(diff.actions![0]!.id, 'open-diff');
  const prt = f.tabs!.pr;
  // one row per condition; who is still asked is part of the Review row.
  assert.deepEqual(prt.rows.slice(1).map((r) => r.text), ['Checks: failing (unit)', 'Review: changes requested; waiting for carol', 'Merge: conflicts with the base branch']);
  assert.equal(prt.actions, undefined);
  assert.ok(f.actions.some((a) => a.id === 'open-pr-url' && a.data === 'https://ghe.example.test/acme/widget-api/pull/7'));
  const noPr = focusOf(itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'running' }] })[0]!);
  assert.match(noPr.tabs!.pr.empty, /no pull request/);
  assert.equal(noPr.tabs!.diff.actions![0]!.id, 'open-scm');
});

// ---- actions ------------------------------------------------------------------------------------------------------------------------

test('A repository\'s documentation ticket carries Run full documentation (the one way it starts) and its settings; any other ticket does not; PO mode does not', () => {
  const t = itemsOf({ tickets: [ticket()] })[0]!;
  const docs = focusOf(t, { docsRepo: 'acme/api' }).actions;
  const run = docs.find((a) => a.id === 'docs-full-run')!;
  assert.equal(run.label, 'Run full documentation');
  assert.equal((run as { data?: string }).data, 'acme/api');
  assert.ok(docs.some((a) => a.id === 'docs-settings' && a.label === 'Documentation settings'));
  assert.ok(!focusOf(t).actions.some((a) => a.id.startsWith('docs-')));
  assert.ok(!focusOf(t, { docsRepo: 'acme/api', mode: 'po' }).actions.some((a) => a.id.startsWith('docs-')));
});

test('the secondary actions follow the kind: PR, ticket (mode aware, Linked PRs only with a related-pr hint), ad-hoc (Promote to a ticket)', () => {
  const ids = (f: ReturnType<typeof focusOf>) => f.actions.map((a) => a.id);
  assert.deepEqual(ids(focusOf(itemsOf({ prs: [pr()] })[0]!)), ['pr-review', 'pr-recheck', 'chat-open', 'open-pr-url']);
  const t = itemsOf({ tickets: [ticket()] })[0]!;
  assert.deepEqual(ids(focusOf(t)), ['refine-dev', 'chat-open', 'open-jira', 'flag-ticket'], 'Flag (Remove flag when flagged); 2.5.5: Dev\'s Refine is the technical one');
  assert.deepEqual(ids(focusOf(t, { mode: 'po' })), ['refine-po', 'chat-open', 'open-jira', 'flag-ticket'], 'PO mode refines too, in its PO chat');
  assert.equal(focusOf({ ...t, flagged: true }).actions.find((a) => a.id === 'flag-ticket')!.label, 'Remove flag');
  assert.equal(focusOf(t, { mode: 'po' }).actions.find((a) => a.id === 'chat-open')!.label, 'Open in PO chat');
  assert.ok(ids(focusOf(t, { story: story() })).includes('linked-prs'));
  const adhoc = itemsOf({ runs: [{ id: 'adhoc-1', title: 'x', status: 'running', adhoc: true, chat: 'Ad-Hoc #1' }] })[0]!;
  assert.deepEqual(ids(focusOf(adhoc)), ['chat-open', 'promote-adhoc', 'adhoc-close'], 'ad-hoc work can be discarded (2026-10-22)');
  const fa = focusOf(adhoc);
  assert.deepEqual(fa.actions.filter((a) => a.primary).map((a) => a.label), ['Promote to a ticket', 'Discard']);
  const head = renderFocus(fa).split('</section>')[0]!;
  assert.match(head, /<button type="button" class="act primary" data-act="promote-adhoc"[^>]*>Promote to a ticket<\/button><button type="button" class="act primary" data-act="adhoc-close"[^>]*>Discard<\/button>/);
});

// ---- the renderer -------------------------------------------------------------------------------------------------------------------

test('esc escapes the five HTML characters', () => {
  assert.equal(esc(`<a href="x" onclick='y'>&</a>`), '&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
});

test('renderFocus escapes every piece of ticket and PR text (no markup gets through)', () => {
  const evil = '<img src=x onerror=alert(1)>';
  const item = { ...itemsOf({ tickets: [ticket({ summary: evil })] })[0]!, title: evil, person: evil, meta: evil };
  const html = renderFocus(
    focusOf(item, {
      story: story({ description: evil, summary: evil, reporter: evil, criteria: { ...story().criteria, rows: [{ id: 'c', text: evil, questions: [] }], caution: evil, headline: evil } as TicketStory['criteria'] }),
      start: startViewOf('assign', evil),
      doubleCheck: dc({ findings: [{ text: evil }] as DoubleCheckResult['findings'] }),
      chat: { title: evil, recorded: true },
      message: evil,
      busy: evil,
    }),
  );
  assert.ok(!html.includes('<img'), html.match(/.{20}<img.{20}/)?.[0]);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('renderFocus with nothing selected is the empty state; the queue Back button is always there for the narrow form', () => {
  assert.match(renderFocus(undefined), /Nothing selected/);
  const html = renderFocus(focusOf(itemsOf({ tickets: [ticket()] })[0]!));
  assert.match(html, /data-act="back"/);
  assert.match(html, /class="focus tone-yellow"/);
  assert.match(html, /<h2 class="ft">Do a thing<\/h2>/);
});

test('renderFocus draws the decision above the tabs, and the chat line says when the chat is not made yet', () => {
  const item = itemsOf({ prs: [pr()] })[0]!;
  const html = renderFocus(focusOf(item, { chat: { title: 'Review - widget-api#7', recorded: false } }));
  assert.ok(html.indexOf('class="decision') < html.indexOf('class="tabs"'));
  assert.match(html, /opens once, then comes back to the same chat/);
  assert.doesNotMatch(renderFocus(focusOf(item, { chat: { title: 'x', recorded: true } })), /opens once/);
});

test('renderStart: one segment per step, disabled and busy while a step runs, a note under the button, nothing for "none"', () => {
  assert.equal(renderStart(startViewOf('none')), '');
  const a = renderStart(startViewOf('assign'));
  assert.match(a, /data-act="start-click" data-phase="assign"/);
  assert.doesNotMatch(a, /disabled/);
  assert.equal((a.match(/class="seg"/g) ?? []).length, 2);
  const s = renderStart(startViewOf('start'));
  assert.equal((s.match(/class="seg on"/g) ?? []).length, 1);
  const busy = renderStart(startViewOf('assigning', 'Failed: x <b>'));
  assert.match(busy, / disabled aria-busy="true"/);
  // The note is drawn under the button by the header card (UI conformance), not inside the button.
  const note = renderFocus(focusOf(itemsOf({ tickets: [ticket()] })[0]!, { story: story(), start: startViewOf('assigning', 'Failed: x <b>') }));
  assert.match(note, /<p class="startnote" role="status">Failed: x &lt;b&gt;/);
  assert.equal((renderStart(startViewOf('started')).match(/class="seg on"/g) ?? []).length, 2);
  assert.match(renderStart(startViewOf('starting')), /Starting…/);
});

test('a primary button is marked, and a disabled one is disabled', () => {
  const html = renderFocus(focusOf(itemsOf({ tickets: [ticket()] })[0]!, { story: story(), start: startViewOf('assign'), doubleCheckRunning: true }));
  assert.match(html, /<button type="button" class="act primary" data-act="refine-dev"[^>]*>Refine</);
  assert.match(html, /data-act="double-check" disabled>Double-checking…/);
});

test('Criteria: a proposed or code-inferred list that is not confirmed yet offers "Confirm these criteria"; a confirmed list, or the ticket\'s own, does not', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'running' }] })[0]!;
  const withActions = (actions: { propose: boolean; needsConfirmation: boolean }) => {
    const s = story();
    return focusOf(item, { story: { ...s, criteria: { ...s.criteria, actions } } as TicketStory }).tabs!.criteria.actions;
  };
  assert.deepEqual(withActions({ propose: false, needsConfirmation: true }), [{ id: 'confirm-criteria', label: 'Confirm these criteria' }]);
  assert.deepEqual(withActions({ propose: false, needsConfirmation: false }), [], 'already confirmed, or the ticket\'s own');
  assert.deepEqual(withActions({ propose: true, needsConfirmation: false }), [{ id: 'propose-criteria', label: 'Propose criteria' }]);
});

test('the decision card says what the agent recommends (the gate action), for the old and the new step ids', () => {
  // The approve button is labelled with the gate's own action again (a repository question: the agent picks).
  const label = (over: Partial<WorkRecord>): string => {
    const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision' }] })[0]!;
    const d = focusOf(item, { record: record({ status: 'waiting', gate: 'decision', ...over }) }).decision!;
    return /^The agent picks/.test(d.foot ?? '') ? 'the agent picks' : (d.buttons.find((b) => b.id === 'gate-approve')?.label ?? '');
  };
  const cases: [Partial<WorkRecord>, string][] = [
    [{ gate: 'planning' }, 'Approve plan'],
    [{ gate: 'validation' }, 'Validated: every criterion checked'],
    [{ gate: 'hitl' }, 'Validated: every criterion checked'],
    [{ gate: 'commit-push' }, 'Commit & push'],
    [{ gate: 'git-commit' }, 'Commit'],
    [{ gate: 'push' }, 'Push'],
    [{ gate: 'pr' }, 'Open PR'],
    [{ gate: 'docs' }, 'Commit docs'],
    [{ gate: 'docs-commit' }, 'Commit docs'],
    [{ gate: 'repo' }, 'the agent picks'],
    [{ gate: 'decision', stage: 'Validation' }, 'Validated: every criterion checked'],
    [{ gate: 'decision', stage: 'Commit & Push' }, 'Commit & push'],
    [{ gate: 'decision', stage: 'PR' }, 'Open PR'],
    [{ gate: 'decision', stage: 'Planning' }, 'Approve plan'],
    [{ gate: 'decision' }, 'Approve'],
  ];
  for (const [over, want] of cases) assert.equal(label(over), want, JSON.stringify(over));
});

test('the decision card never offers "Open the pipeline" or "Waiting on me"', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision' }] })[0]!;
  const labels = focusOf(item, { record: record({ status: 'waiting', gate: 'validation' }) }).decision!.buttons.map((b) => b.label);
  assert.ok(!labels.includes('Open the pipeline') && !labels.includes('Waiting on me'));
});

test('the decision card fills its +/- rows from the gate files, the repo shown only with more than one repo', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision' }] })[0]!;
  const two = focusOf(item, { record: record({ status: 'waiting', gate: 'validation', gateFiles: [{ repo: 'widget-api', path: 'src/a.ts', added: 12, removed: 3 }, { repo: 'widget-ui', path: 'src/b.ts', added: 1, removed: 0 }] }) }).decision!;
  assert.deepEqual(two.files, [{ path: 'widget-api: src/a.ts', add: '+12', del: '-3' }, { path: 'widget-ui: src/b.ts', add: '+1', del: '-0' }]);
  assert.match(two.sub ?? '', /One question for every repo/);
  const one = focusOf(item, { record: record({ status: 'waiting', gate: 'validation', gateFiles: [{ repo: 'widget-api', path: 'src/a.ts', added: 2, removed: 1 }] }) }).decision!;
  assert.deepEqual(one.files, [{ path: 'src/a.ts', add: '+2', del: '-1' }]);
  assert.equal(one.sub, undefined);
  assert.equal(focusOf(item, { record: record({ status: 'waiting', gate: 'validation' }) }).decision!.files, undefined);
});

test('the validation card says what comes next', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision' }] })[0]!;
  const d = focusOf(item, { record: record({ status: 'waiting', gate: 'validation' }) }).decision!;
  // Validation is the criteria checklist after Checks
  assert.match(d.foot ?? '', /Tick each criterion you checked: the tests ticked the ones they proved\. Next: the docs, then Commit & Push; nothing is committed before you approve it\./);
});

import { canPromote } from './focus.js';

test('Ad-hoc work\'s focus title is a rename button; any other item\'s title is plain text', () => {
  const adhoc = buildQueue({ now: NOW, me: {}, runs: [{ id: 'chat-k1', title: 'Ad-Hoc #2', status: 'running', adhoc: true, chat: 'Ad-Hoc #2', startedAt: new Date(NOW - 1000).toISOString() }] }).items[0]!;
  assert.equal(adhoc.kind, 'adhoc');
  assert.match(renderFocus(focusOf(adhoc)), /<h2 class="ft"><button type="button" class="ft-rename" data-act="adhoc-rename-edit" title="Rename this ad-hoc work and its chat">Ad-Hoc #2<\/button><\/h2>/);
  const t = buildQueue({ now: NOW, me: {}, tickets: [ticket()] }).items[0]!;
  assert.match(renderFocus(focusOf(t)), /<h2 class="ft">Do a thing<\/h2>/);
  assert.doesNotMatch(renderFocus(focusOf(t)), /adhoc-rename-edit/);
});

test('Promote to a ticket only for ad-hoc work that names no ticket: not an agent row on a PR, not a chat that already carries a key', () => {
  const ids = (m: ReturnType<typeof focusOf>): string[] => m.actions.map((a) => a.id);
  const adhoc = (title: string, chat: string) => itemsOf({ runs: [{ id: 'adhoc-1', title, status: 'running', adhoc: true, chat }] })[0]!;
  assert.ok(ids(focusOf(adhoc('x', 'Ad-Hoc #1'))).includes('promote-adhoc'));
  assert.ok(ids(focusOf(adhoc('x', 'Ad-Hoc TASK-0000'))).includes('promote-adhoc'), 'TASK-0000 is the no-ticket placeholder');
  assert.ok(!ids(focusOf(adhoc('x', 'Dev - ABC-7'))).includes('promote-adhoc'));
  assert.ok(!ids(focusOf(adhoc('x', '[ABC-12] fix the retries'))).includes('promote-adhoc'));
  const agentOnPr = itemsOf({ runs: [{ title: '[ABC-1] api', status: 'done', repo: REPO, dispatch: { agent: 'review', finished: true, number: 7 } }] })[0]!;
  assert.equal(agentOnPr.kind, 'agent');
  assert.ok(!canPromote(agentOnPr));
  assert.ok(!ids(focusOf(agentOnPr)).includes('promote-adhoc'));
});

test('Caveat 4: for active work or a review the criteria are checkboxes (your mark or the agent\'s), a plain list otherwise', () => {
  const t = itemsOf({ tickets: [ticket()] })[0]!;
  const marks = [{ state: 'met' as const, by: 'checker' as const, at: 1, note: 'retry loop in client.ts' }, { state: 'not' as const, by: 'you' as const, at: 2 }];
  const f = focusOf(t, { story: story(), tab: 'criteria', marks, checklist: true });
  const rows = f.tabs!.criteria.rows;
  assert.deepEqual(rows.slice(0, 2).map((r) => r.check), [
    { idx: 0, state: 'met', by: 'checker', note: 'retry loop in client.ts' },
    { idx: 1, state: 'not', by: 'you' },
  ]);
  assert.equal(rows[0]!.chip, 'Checker');
  assert.match(rows[0]!.sub ?? '', /Checker: retry loop in client\.ts/);
  const html = renderFocus(f);
  assert.match(html, /class="cbox s-met" role="checkbox" aria-checked="true" data-act="crit-toggle" data-data="0"/);
  assert.match(html, /class="cbox s-not" role="checkbox" aria-checked="false" data-act="crit-toggle" data-data="1"/);
  assert.match(html, /Criteria 1\/2/, 'the tab counts the met ones');
  // Not active work: the ticket's own list, no boxes.
  const plain = focusOf(t, { story: story(), tab: 'criteria', marks });
  assert.equal(plain.tabs!.criteria.rows[0]!.check, undefined);
  assert.doesNotMatch(renderFocus(plain), /class="cbox/);
});

test('A run whose chat asks the person is answered in that chat: its question on the card, no gate buttons, no Stopped card', () => {
  const rec: WorkRecord = { id: 'run:ABC-9', kind: 'run', key: 'ABC-9', title: 'Retry', status: 'waiting', gate: 'stopped', stage: 'Research', startedAt: NOW - 1000, updatedAt: NOW };
  const item = itemsOf({ runs: [{ key: 'ABC-9', title: 'Retry', status: 'waiting', gate: 'stopped', stage: 'Research', chatWait: { kind: 'question', text: 'Retry the push?' } }] })[0]!;
  assert.equal(item.stateId, 'chat-asks');
  const f = focusOf(item, { record: rec, chat: { title: 'Dev - ABC-9' } as FocusInput['chat'] });
  assert.equal(f.decision!.title, 'Dev - ABC-9 asks you');
  assert.equal(f.decision!.text, 'Retry the push?');
  assert.deepEqual(f.decision!.buttons.map((b) => b.id), ['chat-open']);
  const idle = itemsOf({ runs: [{ key: 'ABC-9', title: 'Retry', status: 'running', stage: 'Checks', chatWait: { kind: 'idle' } }] })[0]!;
  const g = focusOf(idle, { record: { ...rec, status: 'running', gate: undefined, stage: 'Checks' } });
  assert.equal(g.decision!.title, 'Stopped at Checks');
  assert.deepEqual(g.decision!.buttons.map((b) => b.id), ['chat-open', 'run-resume']);
});

test('Caveat 9: ad-hoc work waiting on the person is answered in its chat (no pipeline gate buttons)', () => {
  const item = itemsOf({ runs: [{ id: 'chat-a', title: 'Ad-Hoc #4', status: 'waiting', gate: 'decision', adhoc: true, chat: 'Ad-Hoc #4' }] })[0]!;
  assert.equal(item.group, 'needs-you');
  const f = focusOf(item, { record: { id: 'chat-a', kind: 'adhoc', title: 'Ad-Hoc #4', chat: 'Ad-Hoc #4', status: 'waiting', gate: 'decision', gateText: 'Keep the old API?', startedAt: NOW - 1000, updatedAt: NOW } });
  assert.equal(f.decision!.text, 'Keep the old API?');
  assert.deepEqual(f.decision!.buttons.map((b) => b.id), ['chat-open', 'gate-later']);
});

import { buildQueue as bq2 } from '../queue/states.js';
import { groupByTicket as gbt2 } from './model.js';

test('A ticket group\'s Tests tab has one row per PR, passed or not; a PR that did not pass names its failed checks; skipped checks are never shown', () => {
  const R = 'ghe.example.test/acme/';
  const prs = [pr({ repo: `${R}a`, number: 1, title: '[ABC-1] a', ci: 'passing' }), pr({ repo: `${R}b`, number: 2, title: '[ABC-1] b', ci: 'failing' })];
  const g = gbt2(bq2({ now: NOW, me: { github: ME }, prs }).items, { [`${R}a#1`]: 'ABC-1', [`${R}b#2`]: 'ABC-1' })[0]!;
  const row = (repo: string, number: number, ci: PrRow['ci'], failing: string[]) => ({ repo, number, ci, failingChecks: failing, headSha: 'a'.repeat(40) }) as unknown as PrRow;
  const f = focusOf(g, {
    tab: 'tests',
    groupRows: [row(`${R}a`, 1, 'passing', []), row(`${R}b`, 2, 'failing', ['lint'])],
    groupStatus: { [`${R}b#2`]: { repo: `${R}b`, number: 2, headSha: 'x', ci: 'failing', checks: [{ name: 'lint', conclusion: 'failure' }, { name: 'e2e', conclusion: 'skipped' }, { name: 'unit', conclusion: 'success' }], reviews: [], merge: 'clean', blockers: [] } },
  });
  // one collapsible GROUP per pull request, its checks inside (failed first, then passed).
  const groups = f.tabs!.tests.groups!;
  assert.equal(groups.length, 2, 'one group per pull request');
  assert.deepEqual(groups.map((r) => r.chip).sort(), ['Not passed', 'Passed']);
  const bad = groups.find((r) => r.chip === 'Not passed')!;
  assert.deepEqual(bad.rows.map((r) => [r.text, r.chip]), [['lint', 'Failed'], ['unit', 'Passed']], 'skipped e2e is not shown');
  assert.equal(groups.find((r) => r.chip === 'Passed')!.tone, 'green');
  // A single PR's tab leaves skipped checks out too.
  const one = focusOf(itemsOf({ prs: [pr()] })[0]!, { tab: 'tests', prStatus: { repo: REPO, number: 7, headSha: 'x', ci: 'failing', checks: [{ name: 'lint', conclusion: 'failure' }, { name: 'e2e', conclusion: 'skipped' }, { name: 'docs', conclusion: 'neutral' }, { name: 'unit', conclusion: 'success' }], reviews: [], merge: 'clean', blockers: [] } });
  assert.deepEqual(one.tabs!.tests.rows.map((r) => r.text).filter((t) => ['lint', 'e2e', 'docs', 'unit'].includes(t)), ['lint', 'unit']);
});

test('The focus pane scrolls: the panes row is bounded, so a long focus (many repos) gets its own scroll bar', async () => {
  const { COCKPIT_CSS } = await import('./render.js');
  assert.match(COCKPIT_CSS, /\.panes \{[^}]*grid-template-rows: minmax\(0, 1fr\)/);
  assert.match(COCKPIT_CSS, /\.focuspane \{[^}]*overflow-y: auto/);
});

import { mergeConditions } from './focus.js';

test('The Pull request tab has one row per merge condition: green passes, red blocks the merge, grey is not decided', () => {
  const row = prRow({ ci: 'passing', review: 'none', merge: 'behind', pendingReviewers: [], draft: false, failingChecks: [] });
  const status = { repo: row.repo, number: row.number, headSha: row.headSha, ci: 'passing' as const, checks: [], reviews: [], merge: 'behind' as const, blockers: ['no approving review yet', 'the branch is behind its base'] };
  const live = mergeConditions(row, status);
  assert.deepEqual(live.map((r) => [r.text, r.tone, r.chip]), [
    ['Checks: passing', 'green', undefined],
    ['Review: no approving review yet', 'red', 'Blocks the merge'],
    ['Merge: the branch is behind its base', 'red', 'Blocks the merge'],
  ]);
  // The listing alone (no live status): an untouched review is grey; failing checks name the failed ones.
  const listed = mergeConditions(prRow({ ci: 'failing', failingChecks: ['lint'], review: 'none', merge: 'unknown', pendingReviewers: ['carol'], draft: false }));
  assert.deepEqual(listed.map((r) => [r.text, r.tone]), [['Checks: failing (lint)', 'red'], ['Review: waiting for carol', 'grey'], ['Merge: not known yet', 'grey']]);
  const green = mergeConditions(prRow({ ci: 'passing', review: 'approved', merge: 'clean', draft: false }));
  assert.ok(green.every((r) => r.tone === 'green'));
  // Blocked only by the review above: no Merge row repeats it; branch protection on its own is a red Merge row.
  const byReview = mergeConditions(prRow({ ci: 'passing', review: 'none', merge: 'blocked', pendingReviewers: [], draft: false }), { ...status, merge: 'blocked' as const, blockers: ['no approving review yet'] });
  assert.deepEqual(byReview.map((r) => r.text), ['Checks: passing', 'Review: no approving review yet']);
  const byRule = mergeConditions(prRow({ ci: 'passing', review: 'approved', merge: 'blocked', draft: false }), { ...status, merge: 'blocked' as const, blockers: ['branch protection blocks the merge'] });
  assert.deepEqual(byRule.at(-1), { text: 'Merge: branch protection blocks it', chip: 'Blocks the merge', tone: 'red' });
  const f = focusOf(itemsOf({ prs: [pr()] })[0]!, { pr: row, prStatus: status, tab: 'pr' });
  assert.equal(f.tabs!.pr.rows.length, 4, 'the PR itself and the three conditions, no repeated blocker rows');
});

test("A takeover run's bar starts with Checkout & Pull, current while it checks out", () => {
  const steps = [{ id: 'checkout-pull', label: 'Checkout & Pull' }, { id: 'research', label: 'Research' }, { id: 'planning', label: 'Planning' }] as WorkRecord['steps'];
  const bar = barOf(record({ stage: 'Checkout & Pull', steps }))!;
  assert.deepEqual(bar.map((s) => [s.name, s.state]), [['Checkout & Pull', 'current'], ['Research', 'todo'], ['Planning', 'todo']]);
  assert.deepEqual(barOf(record({ stage: 'Research', steps }))!.map((s) => s.state), ['done', 'current', 'todo']);
});

import { verdictButtons } from './focus.js';

test("A drafted review shows J.O.B.S's verdict and why; its button comes first, the other overrides it", () => {
  assert.deepEqual(verdictButtons('request-changes').map((b) => [b.id, b.primary, b.title]), [['pr-request-changes', true, 'J.O.B.S proposes this verdict'], ['pr-approve', false, "Override J.O.B.S's verdict"]]);
  assert.deepEqual(verdictButtons().map((b) => b.id), ['pr-approve', 'pr-request-changes']);
  const item = itemsOf({ prs: [pr({ myActivityAt: undefined })] })[0]!;
  // the Verdict card says the proposal; the proposed verdict's button is the primary one, the other overrides it.
  const draft = { body: 'b', kind: 'review-post' as const };
  const a = focusOf(item, { pendingPost: true, draft, proposedVerdict: { verdict: 'request-changes', why: '1 of 3 criteria not met' } });
  assert.match(a.decision!.text, /^The review is drafted\. J\.O\.B\.S proposes Request Changes: 1 of 3 criteria not met\. /);
  assert.deepEqual(a.decision!.buttons.filter((b) => b.primary).map((b) => b.id), ['pr-request-changes']);
  assert.match(a.decision!.buttons.find((b) => b.id === 'pr-approve')!.title ?? '', /^Overrides J\.O\.B\.S's verdict\./);
});

test('The repository question lists its candidates with their evidence, the first marked; 2.4.4: "Let the agent pick"', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'repo', stage: 'Research' }] })[0]!;
  const rec = record({ status: 'waiting', gate: 'repo', gateText: 'Which repository does ABC-1 change?' });
  const gate = { step: 'repo' as const, title: 'Which repository does ABC-1 change?', repos: [{ repo: 'acme/api', files: ['the title names api (+5)'] }, { repo: 'acme/web', files: ['no evidence in the ticket'] }] };
  const d = focusOf(item, { record: rec, gate }).decision!;
  assert.deepEqual(d.buttons.map((b) => [b.id, b.label]), [['gate-agent', 'Let the agent pick'], ['gate-chat', 'Check in chat']]);
  assert.deepEqual(d.options, [{ name: 'acme/api', note: 'the title names api (+5)', lead: true }, { name: 'acme/web', note: 'no evidence in the ticket' }]);
  assert.match(d.foot!, /The agent picks from the ticket and this evidence \(up to 3 tries\)/);
  const html = renderFocus(focusOf(item, { record: rec, gate }));
  assert.match(html, /<li class="dopt lead"><span class="on mono">acme\/api<\/span><span class="chip">ranked first by the evidence<\/span>/);
  assert.doesNotMatch(html, /Use these repos|Not now|View diff/);
  const plan = focusOf(itemsOf({ runs: [{ key: 'ABC-2', title: 't', status: 'waiting', gate: 'planning', stage: 'Planning' }] })[0]!, { record: record({ key: 'ABC-2', status: 'waiting', gate: 'planning', gateText: 'Approve the plan?' }) }).decision!;
  assert.equal(plan.foot, undefined);
  assert.deepEqual(plan.buttons.map((b) => b.id), ['gate-approve', 'gate-revise', 'gate-refuse', 'gate-chat']);
});

test('A run that STOPPED is Needs you with "Stopped", and its card offers Resume the run and Check in chat', () => {
  const [item] = itemsOf({ runs: [{ key: 'ABC-1', title: 'Do a thing', status: 'waiting', gate: 'stopped', stage: 'Development' }] });
  assert.equal(item!.group, 'needs-you');
  assert.equal(item!.state, 'Stopped');
  const f = focusOf(item!, { record: record({ status: 'waiting', gate: 'stopped', stage: 'Development', gateText: 'The model proposed no edits. Nothing was changed.' }) });
  assert.equal(f.decision!.title, 'Stopped at Development');
  assert.equal(f.decision!.text, 'The model proposed no edits. Nothing was changed.');
  // No branch yet: Let go; with one, Revert (never both)
  assert.deepEqual(f.decision!.buttons.map((b) => b.id), ['run-resume', 'stop-chat', 'let-go']);
  const branched = focusOf(item!, { record: record({ status: 'waiting', gate: 'stopped', stage: 'Development', branch: 'feature/ABC-1-x' }) });
  assert.deepEqual(branched.decision!.buttons.map((b) => b.id), ['run-resume', 'stop-chat', 'revert-letgo']);
  assert.equal(f.decision!.buttons[0]!.primary, true);
});

test('The Diff tab lists each file with +added and -removed; a click opens it; a group shows each file under its PR', () => {
  const item = itemsOf({ prs: [pr({ author: ME })] })[0]!;
  const f = focusOf(item, { pr: prRow(), diffFiles: [{ pr: `${REPO}#7`, repo: REPO, path: 'src/a.ts', added: 3, removed: 1 }, { pr: `${REPO}#7`, repo: REPO, path: 'docs/b.md', added: 2, removed: 0 }] });
  const diff = f.tabs!.diff;
  assert.deepEqual(diff.rows.map((r) => [r.text, r.file?.added, r.file?.removed, r.file?.data]), [['src/a.ts', 3, 1, `${REPO}#7|src/a.ts`], ['docs/b.md', 2, 0, `${REPO}#7|docs/b.md`]]);
  assert.match(diff.note ?? '', /^2 files changed, \+5 -1\./);
  assert.equal(diff.actions![0]!.id, 'open-diff');
  const html = renderFocus({ ...f, tab: 'diff' });
  assert.match(html, /data-act="diff-file" data-data="[^"]*#7\|src\/a\.ts"/);
  assert.match(html, /<span class="add mono tone-green">\+3<\/span><span class="del mono tone-red">-1<\/span>/);
  const loading = focusOf(item, { pr: prRow(), diffLoading: true });
  assert.match(loading.tabs!.diff.busy ?? "", /Reading the changed files/, "2.5.5: the shared busy line");
});

test('A ticket with branches and no pull request lists each repository\'s branch in its Pull request tab', () => {
  const t = ticket({ key: 'ABC-1', status: 'To Do', assignee: 'carol', recent: 'updated', branches: [{ repo: 'ghe.example.test/acme/api', branch: 'feature/ABC-1-x', ahead: 3, author: 'carol' }, { repo: 'ghe.example.test/acme/web', branch: 'feature/ABC-1-web', ahead: 1, author: 'carol' }] });
  const item = itemsOf({ tickets: [t] })[0]!;
  assert.equal(item.state, 'In Progress by Other');
  const f = focusOf(item, { branches: t.branches! });
  const prt = f.tabs!.pr;
  assert.deepEqual(prt.rows.map((r) => [r.text, r.chip, r.sub]), [['feature/ABC-1-x', 'No pull request yet', 'acme/api · last commit by carol'], ['feature/ABC-1-web', 'No pull request yet', 'acme/web · last commit by carol']]);
  assert.match(prt.note ?? '', /No pull request yet\. 2 branches with changes name this ticket, in 2 repositories: the ticket is picked up\./);
});

test('An item never opened (listing only) whose merge is "blocked" while its checks fail or no approval exists has no Merge row', () => {
  const failing = mergeConditions(prRow({ ci: 'failing', failingChecks: ['check', 'notify'], review: 'none', merge: 'blocked', pendingReviewers: ['team'], draft: false }));
  assert.deepEqual(failing.map((r) => r.text), ['Checks: failing (check, notify)', 'Review: waiting for team']);
  const unapproved = mergeConditions(prRow({ ci: 'passing', review: 'none', merge: 'blocked', pendingReviewers: [], draft: false }));
  assert.equal(unapproved.length, 2);
  // every row above green and still blocked: that is branch protection, and it says so
  const rule = mergeConditions(prRow({ ci: 'passing', review: 'approved', merge: 'blocked', draft: false }));
  assert.deepEqual(rule.at(-1), { text: 'Merge: branch protection blocks it', chip: 'Blocks the merge', tone: 'red' });
});

test('My ready, green PR carrying "Move to In Review" is "Ready to Review" and shows that order in its card, with one button', () => {
  const offer = { id: 'offer-review:ABC-1:acme/widget-api#7', key: 'ABC-1', pr: 'acme/widget-api#7', text: 'Pull request #7 is open for ABC-1, but Jira still says In Progress. Move ABC-1 to In Review.', kind: 'offer-review' as const };
  const item = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [pr({ author: ME, title: '[ABC-1] - Add retries' })], decisions: [offer] }).items[0]!;
  assert.deepEqual([item.state, item.group, item.tone], ['Ready to Review', 'needs-you', 'green']);
  const f = focusOf(item, { pr: prRow(), lifecycle: { id: offer.id, kind: 'offer-review', text: offer.text } });
  assert.equal(f.decision!.text, offer.text);
  assert.deepEqual(f.decision!.buttons.map((b) => [b.id, b.label, b.data]), [['life-accept', 'Move to In Review', offer.id]]);
});

test('My own PR has nothing to review: no Draft a review, no Re-check; comments to address offer Address comments or Open in chat', () => {
  const waiting = focusOf(itemsOf({ prs: [pr({ author: ME })] })[0]!, { ownPr: true });
  assert.deepEqual(waiting.actions.map((a) => a.id), ['chat-open', 'open-pr-url']);
  assert.equal(waiting.decision, undefined);
  const threads = itemsOf({ prs: [pr({ author: ME, review: 'approved', unresolvedThreads: 2 })] })[0]!;
  assert.equal(threads.stateId, 'comments-to-address');
  const f = focusOf(threads, { ownPr: true });
  assert.deepEqual(f.decision!.buttons.map((b) => [b.id, b.label]), [['pr-address', 'Address comments'], ['address-chat', 'Open in chat']]);
  assert.match(f.decision!.text, /^Approved, but 2 review threads are still unresolved\. Address comments drafts a plan/);
});

test('Address comments is a plan like a review: drafting, then editable with Approve, then running in the Dev chat', () => {
  const item = itemsOf({ prs: [pr({ author: ME, review: 'changes_requested' })] })[0]!;
  const drafting = focusOf(item, { ownPr: true, address: { phase: 'drafting', chat: 'Dev - ABC-1' } });
  assert.equal(drafting.decision!.label, 'Planning');
  assert.deepEqual(drafting.decision!.buttons, []);
  const plan = focusOf(item, { ownPr: true, address: { phase: 'plan', plan: '1. Fix: rename it.\nThen: run the tests.', chat: 'Dev - ABC-1' } });
  assert.equal(plan.decision!.label, 'Plan');
  assert.deepEqual(plan.decision!.buttons.map((b) => b.id), ['plan-approve', 'address-chat', 'plan-discard']);
  assert.match(renderFocus(plan), /<textarea id="plan-text" class="vtext" data-key="[^"]+#\d+"[^>]*>1\. Fix: rename it\.\nThen: run the tests\.<\/textarea>/);
  assert.match(plan.decision!.text, /runs in Dev - ABC-1 in the background/);
  const running = focusOf(item, { ownPr: true, address: { phase: 'running', plan: '1. Fix: rename it.', chat: 'Dev - ABC-1' } });
  assert.equal(running.decision!.label, 'Addressing');
  assert.equal(running.decision!.detail, '1. Fix: rename it.');
  assert.deepEqual(running.decision!.buttons.map((b) => b.id), ['chat-open', 'agent-done']);
});

test('Activity lists only the review steps that happened; a step not reached ("Posted") is not shown', () => {
  const item = itemsOf({ prs: [pr()] })[0]!;
  const f = focusOf(item, { tab: 'activity', prMilestones: [{ id: 'fetched', label: 'Description & criteria', state: 'failed', note: 'HTTP 404' }, { id: 'drafted', label: 'Drafted', state: 'pending' }, { id: 'posted', label: 'Posted', state: 'pending' }] });
  const texts = f.tabs!.activity.rows.map((r) => r.text);
  assert.ok(texts.includes('Description & criteria: HTTP 404'));
  assert.ok(!texts.some((t) => t === 'Posted' || t === 'Drafted'), texts.join(' | '));
});

test('A review ready on a pull request whose draft is no longer held offers Draft it again, not a verdict to accept', () => {
  const agentOnPr = itemsOf({ runs: [{ title: '[ABC-1] api', status: 'done', repo: REPO, dispatch: { agent: 'review', finished: true, number: 7 } }] })[0]!;
  const rec = record({ id: 'agent:review:x', kind: 'agent', agent: 'review', repo: REPO, number: 7, status: 'done', finished: true, result: 'The review is drafted' });
  const lost = focusOf(agentOnPr, { record: rec });
  assert.deepEqual(lost.decision!.buttons.map((b) => b.id), ['pr-review', 'agent-open', 'agent-done']);
  assert.match(lost.decision!.text, /no longer held here/);
  const held = focusOf(agentOnPr, { record: rec, pendingPost: true, draft: { body: 'b', kind: 'review-post' } });
  assert.equal(held.decision!.label, 'Verdict');
});

test('My green draft offers "Mark ready for review" (pr-ready, carrying the PR); a Wiz finding shows what blocks it', () => {
  const draft = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [pr({ author: ME, draft: true, ci: 'passing' })] }).items[0]!;
  assert.equal(draft.state, 'Pipelines Passed');
  const f = focusOf(draft, { ownPr: true });
  assert.deepEqual(f.decision!.buttons.map((b) => [b.id, b.label, b.data]), [['pr-ready', 'Mark ready for review', `${REPO}#7`]]);
  const wiz = buildQueue({ now: NOW, me: { github: ME, jira: ME }, prs: [pr({ author: ME, ci: 'failing', failingChecks: ['Wiz Scan'] })] }).items[0]!;
  assert.equal(wiz.state, 'Wiz findings');
  assert.deepEqual(focusOf(wiz, { ownPr: true }).decision!.buttons.map((b) => b.id), ['tab-tests', 'chat-open']);
});

test('A draft has no Merge row (it is not meant to merge yet); out of draft the Merge row is back', () => {
  const draft = mergeConditions(prRow({ ci: 'failing', failingChecks: ['detox'], review: 'none', merge: 'blocked', pendingReviewers: [], draft: true }));
  assert.deepEqual(draft.map((r) => r.text), ['Checks: failing (detox)', 'Review: no approving review yet']);
  assert.ok(!draft.some((r) => r.text.startsWith('Merge')));
  const live = mergeConditions(prRow({ ci: 'passing', failingChecks: [], review: 'approved', merge: 'clean', pendingReviewers: [], draft: false }));
  assert.equal(live.at(-1)!.text, 'Merge: up to date, no conflicts');
});

test('A ticket new in the backlog offers Refine and Mark as refined; marked refined, it is no longer in Needs you', () => {
  const item = itemsOf({ tickets: [ticket()] })[0]!;
  assert.equal(item.stateId, 'needs-refinement');
  assert.deepEqual(focusOf(item).decision!.buttons.map((b) => [b.id, b.label]), [['refine-dev', 'Refine'], ['mark-refined', 'Mark as refined']]);
  const marked = itemsOf({ tickets: [ticket({ refined: true })] })[0];
  assert.notEqual(marked?.stateId, 'needs-refinement');
  assert.notEqual(marked?.group, 'needs-you');
});

test('With several tickets needing refinement, the card also offers Mark all N as refined; with one, it does not', () => {
  const item = itemsOf({ tickets: [ticket()] })[0]!;
  assert.deepEqual(focusOf(item, { refinementCount: 7 }).decision!.buttons.map((b) => [b.id, b.label]).at(-1), ['mark-refined-all', 'Mark all 7 as refined']);
  assert.ok(!focusOf(item, { refinementCount: 1 }).decision!.buttons.some((b) => b.id === 'mark-refined-all'));
});

test('My draft offers Mark ready for review whether its pipelines passed (green), have none (green) or still run (2.4.4: Watching, blue)', () => {
  for (const ci of ['passing', 'none', 'pending'] as const) {
    const it = itemsOf({ prs: [pr({ author: ME, draft: true, ci })] })[0]!;
    assert.equal(it.group, ci === 'pending' ? 'watching' : 'needs-you');
    assert.equal(it.tone, ci === 'pending' ? 'blue' : 'green');
    assert.deepEqual(focusOf(it).decision!.buttons.map((b) => b.id), ['pr-ready']);
  }
  const failed = itemsOf({ prs: [pr({ author: ME, draft: true, ci: 'failing', failingChecks: ['detox'] })] })[0]!;
  assert.deepEqual([failed.group, failed.tone, failed.state], ['needs-you', 'red', 'Pipelines Failed']);
  assert.match(failed.reason, /detox/);
});

test('A promotion held for the person is Needs you "Promoted", its card offers Resume and Don\'t start, and the bar stands at Commit & Push', () => {
  const rec: WorkRecord = { id: 'chat-a', kind: 'run', key: 'ABC-21', title: 'Debug Menu', status: 'waiting', gate: 'promoted', gateText: 'Promoted to ABC-21.', stage: 'Commit & Push', startedAt: NOW, updatedAt: NOW };
  const it = itemsOf({ runs: [{ id: 'chat-a', key: 'ABC-21', title: 'Debug Menu', status: 'waiting', gate: 'promoted', stage: 'Commit & Push' }] })[0]!;
  assert.deepEqual([it.group, it.state], ['needs-you', 'Promoted']);
  const f = focusOf(it, { record: rec });
  assert.equal(f.decision!.title, 'Promoted to ABC-21');
  assert.deepEqual(f.decision!.buttons.map((b) => [b.id, b.label]), [['promo-resume', 'Resume'], ['promo-skip', "Don't start"]]);
  const bar = barOf(rec)!;
  assert.deepEqual(bar.filter((b) => b.state === 'done').map((b) => b.name), ['Research', 'Planning', 'Development', 'Tests', 'Self-Review', 'Checks', 'Documentation']);
  assert.equal(bar.find((b) => b.name === 'Commit & Push')!.state, 'waiting');
});

test('One or the other, never while the run goes on, in PO mode, or on a ticket nobody started', () => {
  const ids = (f: ReturnType<typeof focusOf>) => f.actions.map((a) => a.id);
  const [mine] = itemsOf({ tickets: [ticket({ status: 'In Progress', assignee: ME })] });
  assert.ok(mine!.group === 'running' || mine!.group === 'needs-you', mine!.group);
  for (const phase of ['start', 'started', 'continue'] as const) {
    const got = ids(focusOf(mine!, { start: { phase, label: 'x', disabled: false } as never }));
    assert.ok(got.includes('let-go') && !got.includes('revert-letgo'), `${phase}: no branch, Let go`);
  }
  const pushed = ids(focusOf(mine!, { start: { phase: 'started', label: 'x', disabled: false } as never, branches: [{ repo: 'acme/api', branch: 'feature/ABC-1-x', ahead: 2 }] }));
  assert.ok(pushed.includes('revert-letgo') && !pushed.includes('let-go'), 'a branch on GitHub: Revert');
  const [stopped] = itemsOf({ runs: [{ key: 'ABC-1', title: 'Do a thing', status: 'waiting', gate: 'stopped', stage: 'Research' }] });
  const wt = record({ status: 'waiting', gate: 'stopped', branch: 'feature/ABC-1-x', worktrees: [{ repo: 'acme/api', path: '/wt' }] });
  const card = focusOf(stopped!, { record: wt });
  assert.ok(ids(card).includes('revert-letgo') && !ids(card).includes('let-go'), 'a run with its worktree: Revert');
  assert.match(card.actions.find((a) => a.id === 'revert-letgo')!.title!, /stays assigned to you and In Progress\./);
  assert.ok(!ids(focusOf(stopped!, { record: record({ status: 'running' }) })).some((x) => x === 'revert-letgo' || x === 'let-go'), 'not while the run goes on');
  assert.ok(!ids(focusOf(mine!, { mode: 'po', start: { phase: 'started', label: 'x', disabled: false } as never })).includes('let-go'), 'not in PO mode');
  const [fresh] = itemsOf({ tickets: [ticket()] });
  assert.ok(!ids(focusOf(fresh!, { start: { phase: 'assign', label: 'Assign to me', disabled: false } as never })).some((x) => x === 'revert-letgo' || x === 'let-go'), 'nobody started it');
  const early = focusOf(stopped!, { record: record({ status: 'waiting', gate: 'stopped' }) });
  assert.match(early.actions.find((a) => a.id === 'let-go')!.title!, /one you never took is left as it is/);
  const after = ids(focusOf(mine!, { reverted: true, branches: [{ repo: 'acme/api', branch: 'feature/ABC-1-x', ahead: 2 }] }));
  assert.ok(after.includes('let-go') && !after.includes('revert-letgo'), 'reverted (its local work gone): Let go');
});

import { addressCard } from './focus.js';

test('Taken over in the chat, the card is the person\'s work in progress (With you), not a question: Open in chat, Done; the drafted plan goes along as a note', () => {
  const [item] = itemsOf({ prs: [pr({ author: ME, review: 'changes_requested' })] });
  const card = addressCard({ item: item! }, { phase: 'running', chat: 'Dev - ABC-1', withYou: true, plan: '1. Fix the route' });
  assert.equal(card.label, 'With you');
  assert.match(card.text, /^You took this over in Dev - ABC-1: you and the agent address the comments there, and you decide each step\./);
  assert.deepEqual(card.buttons.map((b) => b.id), ['chat-open', 'agent-done']);
  assert.match(card.detail ?? '', /not approved[\s\S]*1\. Fix the route/);
  assert.equal(addressCard({ item: item! }, { phase: 'running', chat: 'Dev - ABC-1', plan: 'p' }).label, 'Addressing', 'an approved plan running in the background is unchanged');
});

// ---- a step is done only when its progress is done or confirmed ----------------------------------------------------------------

import { openSteps } from './stepDone.js';
import { classifyRun } from '../queue/states.js';

const STEPS: WorkRecord['steps'] = [
  { id: 'planning', label: 'Planning' },
  { id: 'development', label: 'Development' },
  { id: 'self-review', label: 'Self-Review' },
  // The Validation question ends Checks
  { id: 'checks', label: 'Checks' },
];
const PROGRESS: WorkRecord['progress'] = [
  { step: 'planning', phases: [{ id: 'plan', label: 'Write the plan', status: 'done' }] },
  { step: 'development', phases: [{ id: 'write', label: 'Write the change', status: 'redone' }, { id: 'item:1', label: 'Make back work', status: 'done' }, { id: 'opus', label: 'Opus integration', status: 'failed', detail: 'still 2 fix(es) open after 2 rounds' }] },
  { step: 'self-review', phases: [{ id: 'review:1', label: 'Self-Review', status: 'sent-back', round: 1 }] },
];

test('Open steps: a failed phase holds its step open, a sent-back one unless a later round passed, redone and confirmed never', () => {
  assert.deepEqual(openSteps({ steps: STEPS, progress: PROGRESS }).map((s) => [s.id, s.open.map((p) => p.id)]), [['development', ['opus']], ['self-review', ['review:1']]]);
  const passed = PROGRESS!.map((p) => (p.step === 'self-review' ? { ...p, phases: [...p.phases, { id: 'review:2', label: 'Self-Review', status: 'done' as const }] } : p));
  assert.deepEqual(openSteps({ steps: STEPS, progress: passed }).map((s) => s.id), ['development']);
  assert.deepEqual(openSteps({ steps: STEPS, progress: PROGRESS, confirmedSteps: ['development', 'self-review'] }), []);
  assert.deepEqual(openSteps({ steps: STEPS, progress: PROGRESS }, 2).map((s) => s.id), ['development'], 'only the steps before the one given');
});

// D4 (honesty correction, reverses D3 ON PURPOSE): a step behind the run with OPEN items is never green. It draws yellow (Needs you) until the person
// confirms it ("Approve as it is" / "Confirm steps"); then it is green. The 2.4.4 "unconfirmed" state name stays removed.
test('D4 honesty: a step behind the run with open items is yellow (Needs you), never green; confirming turns it green', () => {
  const rec = record({ status: 'waiting', gate: 'validation', stage: 'Validation', steps: STEPS, progress: PROGRESS });
  const bar = barOf(rec)!;
  assert.deepEqual(bar.map((b) => b.state), ['done', 'waiting', 'waiting', 'waiting']);
  assert.doesNotMatch(renderBar(bar), /unconfirmed/);
  assert.deepEqual(barOf({ ...rec, confirmedSteps: ['development', 'self-review'] })!.map((b) => b.state), ['done', 'done', 'done', 'waiting']);
  const fin = record({ kind: 'run', status: 'done', stage: 'Validation', steps: STEPS, progress: PROGRESS });
  assert.ok(barOf(fin)!.some((b) => b.state === 'waiting'), 'a finished run with open steps still draws them yellow');
  assert.ok(!barOf({ ...fin, confirmedSteps: ['development', 'self-review', 'tests'] })!.some((b) => b.state === 'waiting'));
});

// B8d D4 (B8c ruling 1): the Checks "no further change" question has its own wording, on the existing tests-question card.
test('D4: the Checks "no further change" card says "The writer says there is nothing more to change" and offers Send back with instructions / Go on, not verified / Stop', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'tests', stage: 'Checks' }] })[0]!;
  const asked = focusOf(item, { record: record({ status: 'waiting', gate: 'tests', stage: 'Checks', gateText: `${NO_FURTHER_CHANGE} for the failing lint check of ABC-1` }) }).decision!;
  assert.match(asked.text, /^The writer says there is nothing more to change/);
  // + Check again (the same change, checked again); a failing criterion adds Verified externally… (its proof, recorded as yours)
  assert.deepEqual(asked.buttons.map((b) => b.label), ['Send back with instructions', 'Check again', 'Go on, not verified', 'Stop', 'Check in chat']);
  assert.deepEqual(asked.buttons.map((b) => b.id), ['gate-revise', 'gate-recheck', 'gate-approve', 'gate-refuse', 'gate-chat']);
  const gate = { gateId: 'g1', runId: 'r1', step: 'tests' as const, repos: [], key: 'ABC-1', title: `${NO_FURTHER_CHANGE} for the failing validation check of ABC-1`, message: 'ACC-2 is not met: the checker cannot see the Cypress result', openedAt: 0 };
  const acc = focusOf(item, { gate, record: record({ status: 'waiting', gate: 'tests', stage: 'Checks', gateText: gate.title }) }).decision!;
  assert.deepEqual(acc.buttons.map((b) => b.id), ['gate-revise', 'gate-proof', 'gate-recheck', 'gate-approve', 'gate-refuse', 'gate-chat']);
  const other = focusOf(item, { record: record({ status: 'waiting', gate: 'tests', stage: 'Tests', gateText: '2 test suites could not run here' }) }).decision!;
  assert.deepEqual(other.buttons.map((b) => b.label), ['Run the tests again', 'Fix the tests', 'Go on, not verified', 'Check in chat'], 'the tests question keeps its own buttons');
});

test('Validation with steps still open: Send back to Development first, with the open work in its box; approving confirms them', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'validation', stage: 'Validation' }] })[0]!;
  const rec = record({ status: 'waiting', gate: 'validation', stage: 'Validation', gateText: 'Validate the change?', steps: STEPS, progress: PROGRESS });
  const d = focusOf(item, { record: rec }).decision!;
  assert.deepEqual(d.buttons.map((b) => [b.id, b.label, !!b.primary]), [['gate-revise', 'Send back to Development', true], ['gate-approve', 'Approve as it is', false], ['gate-replan', 'Back to Planning', false], ['gate-refuse', 'Decline', false], ['gate-chat', 'Check in chat', false]]);
  // The box is gone; what fixes the open steps starts the person's words in the chat (q-words)
  assert.equal(d.editor, undefined);
  assert.match(sendBackText(rec, 'validation'), /^Fix what is still open: Development \(Opus integration: still 2 fix\(es\) open after 2 rounds\); Self-Review \(Self-Review\)\.$/);
  assert.match(d.foot!, /^Not done yet: .*approving confirms these steps as done\./);
  assert.match(d.buttons[1]!.title!, /confirms as done: Development, Self-Review/);
  const clean = focusOf(item, { record: record({ status: 'waiting', gate: 'validation', stage: 'Validation', steps: STEPS, progress: PROGRESS!.slice(0, 1) }) }).decision!;
  assert.deepEqual(clean.buttons.map((b) => [b.id, b.label, !!b.primary]), [['gate-approve', 'Validated: every criterion checked', true], ['gate-revise', 'Send back to Development', false], ['gate-replan', 'Back to Planning', false], ['gate-refuse', 'Decline', false], ['gate-chat', 'Check in chat', false]]);
});

test('A run that finished with steps still open is not done: Needs you, "Confirm steps", with the confirm action', () => {
  const s = classifyRun({ key: 'ABC-1', title: 't', status: 'done', unconfirmed: ['Development'] }, { now: NOW, me: ME })!;
  assert.deepEqual([s.group, s.label], ['needs-you', 'Confirm steps']);
  assert.equal(classifyRun({ key: 'ABC-1', title: 't', status: 'done' }, { now: NOW, me: ME }), null, 'a done run with nothing open leaves the queue');
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'done', unconfirmed: ['Development', 'Self-Review'] }] })[0]!;
  const d = focusOf(item, { record: record({ status: 'done', stage: 'PR', steps: STEPS, progress: PROGRESS }) }).decision!;
  assert.equal(d.title, 'Finished, but not done');
  assert.deepEqual(d.buttons.map((b) => [b.id, b.label, b.data]), [['step-confirm', 'Confirm 2 steps done', 'development self-review'], ['stop-chat', 'Check in chat', undefined]]);
});

test('A run that ended before its last step (committed, never pushed): open until resumed or confirmed, with Resume the run', () => {
  const steps: WorkRecord['steps'] = [{ id: 'development', label: 'Development' }, { id: 'commit-push', label: 'Commit & Push' }, { id: 'pr', label: 'PR' }];
  const rec = record({ kind: 'run', status: 'done', stage: 'Commit & Push', steps, confirmedSteps: ['development'] });
  assert.deepEqual(openSteps(rec).map((s) => s.id), ['pr']);
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'done', unconfirmed: ['PR'] }] })[0]!;
  assert.equal(item.group, 'needs-you');
  const d = focusOf(item, { record: rec }).decision!;
  assert.equal(d.title, 'Stopped before PR');
  assert.match(d.text, /ended at Commit & Push and never reached PR\./);
  assert.deepEqual(d.buttons.slice(0, 3).map((b) => [b.id, b.label, !!b.primary]), [['run-resume', 'Resume the run', true], ['step-confirm', 'Confirm PR done', false], ['stop-chat', 'Check in chat', false]]);
  assert.deepEqual(openSteps({ ...rec, stage: 'PR' }), [], 'a delivered run reached every step');
  assert.deepEqual(openSteps({ ...rec, confirmedSteps: ['development', 'pr'] }), [], 'confirmed: it stops there');
});

test('Send back is filled with what fixes the open steps (Self-Review findings), never a bare list of step names', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'validation', stage: 'Validation' }] })[0]!;
  const progress: WorkRecord['progress'] = [{ step: 'self-review', phases: [{ id: 'review:1', label: 'Review the change', status: 'sent-back', round: 1, fix: 'Fix each one:\n1. src/nav.tsx:12: the route is not registered' }] }];
  const rec = record({ status: 'waiting', gate: 'validation', stage: 'Validation', steps: STEPS, progress });
  assert.equal(focusOf(item, { record: rec }).decision!.editor, undefined, 'no box on the card');
  assert.equal(sendBackText(rec, 'validation'), 'Fix each one:\n1. src/nav.tsx:12: the route is not registered');
});

test('B3 (F1c): "Check in chat" on a gate card carries the runId and gateId of the question it shows, like the answer buttons', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision', stage: 'Planning' }] })[0]!;
  const gate = { runId: 'run-ABC-1', gateId: 'g9', step: 'planning' as const, repos: [], title: 'Plan?' };
  const plan = focusOf(item, { record: record({ status: 'waiting', gate: 'planning', stage: 'Planning', gateText: 'Approve the plan?' }), gate });
  const repo = focusOf(item, { record: record({ status: 'waiting', gate: 'repo', stage: 'Planning', gateText: 'Which repository?' }), gate: { ...gate, step: 'repo' as const, repos: [{ repo: 'api', files: ['a'] }] } });
  const live = focusOf(item, { record: record({ status: 'waiting', gate: 'live', gateText: 'Run it?' }), gate: { ...gate, step: 'live' as const } });
  for (const f of [plan, repo, live]) {
    const chat = f.decision!.buttons.filter((b) => b.id === 'gate-chat');
    assert.equal(chat.length, 1);
    assert.deepEqual(JSON.parse(chat[0]!.data ?? 'null'), ['run-ABC-1', 'g9']);
  }
});

test('Someone else\'s ticket with a record (a review run from its chat) has no Start control, so Join and Takeover are in its card; with no record the Start control\'s Takeover stands in', () => {
  const item = itemsOf({ tickets: [ticket()] })[0]!;
  const reviewRec = record({ id: 'agent:review:ABC-1', kind: 'agent', agent: 'review', status: 'failed' });
  const withRec = focusOf(item, { story: story(), start: startViewOf('takeover'), record: reviewRec, whole: { key: 'ABC-1', joined: false } });
  assert.ok(!renderFocus(withRec).includes('data-act="start-click"'), 'no Start control over a record');
  assert.deepEqual((withRec.decision?.buttons ?? []).map((b) => b.id).filter((id) => id.startsWith('ticket-')), ['ticket-join', 'ticket-takeover']);
  const fresh = focusOf(item, { story: story(), start: startViewOf('takeover'), whole: { key: 'ABC-1', joined: false } });
  assert.match(renderFocus(fresh), /data-act="start-click" data-phase="takeover"/);
  assert.ok(!(fresh.decision?.buttons ?? []).some((b) => b.id === 'ticket-takeover'), 'not twice');
});

test('F2b S3: Update with main and Resolve the conflicts carry the pull request id and head commit', { timeout: 10_000 }, () => {
  const behindItem = itemsOf({ prs: [pr({ author: ME, review: 'approved', ci: 'passing', merge: 'behind', mergeStatus: 'behind' })] })[0]!;
  const behind = focusOf(behindItem, { pr: prRow({ merge: 'behind', mergeStatus: 'behind', headSha: 'abc123' }) });
  assert.equal(behind.decision!.buttons.find((b) => b.id === 'pr-update-main')!.data, `${REPO}#7@abc123`);
  const conflicted = focusOf(itemsOf({ prs: [pr({ author: ME, merge: 'conflicts' })] })[0]!, { pr: prRow({ merge: 'conflicts', headSha: 'abc123' }) });
  assert.equal(conflicted.decision!.buttons.find((b) => b.id === 'pr-resolve-conflicts')!.data, `${REPO}#7@abc123`);
});

test('F2b 18.1: Resolve the conflicts is offered for conflicts or dirty, never for behind', { timeout: 10_000 }, () => {
  const ids = (merge: string) => focusOf(itemsOf({ prs: [pr({ author: ME, merge: merge as never })] })[0]!, { pr: prRow({ merge: merge as never }) }).decision?.buttons.map((b) => b.id) ?? [];
  assert.ok(!ids('behind').includes('pr-resolve-conflicts'));
  assert.ok(ids('dirty').includes('pr-resolve-conflicts') || ids('conflicts').includes('pr-resolve-conflicts'));
});

test('F2b 11c: the Activity tab carries one Build line naming the loaded bundle when the panel gives it', { timeout: 10_000 }, () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'running' }] })[0]!;
  const line = 'Loaded build: shipped (the installed extension) 2.4.3, C:/x/dist/jobs.js, built 2026-11-20 08:00';
  const rows = focusOf(item, { record: record(), build: { at: NOW - 5000, text: line } }).tabs!.activity.rows;
  assert.equal(rows.filter((r) => r.chip === 'Build').length, 1);
  assert.equal(rows.find((r) => r.chip === 'Build')!.text, line);
  assert.ok(!focusOf(item, { record: record() }).tabs!.activity.rows.some((r) => r.chip === 'Build'), 'no line when none is given');
});

test('B8a (11a): the Validation card has Back to Planning, bound to the question it shows; no other card has it', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'validation', stage: 'Validation' }] })[0]!;
  const gate = { runId: 'run-ABC-1', gateId: 'g7', step: 'validation' as const, repos: [], title: 'Validate?' };
  const d = focusOf(item, { record: record({ status: 'waiting', gate: 'validation', stage: 'Validation', gateText: 'Validate the change?', steps: STEPS, progress: PROGRESS!.slice(0, 1) }), gate }).decision!;
  const back = d.buttons.find((b) => b.id === 'gate-replan');
  assert.ok(back, 'the button is there');
  assert.equal(back.label, 'Back to Planning');
  assert.deepEqual(JSON.parse(back.data ?? 'null'), ['run-ABC-1', 'g7'], 'it carries the gate ids');
  assert.match(back.title ?? '', /planner/i);
  // The planner's input is the person's words in the chat: the option opens it
  assert.ok(!d.editor);
  // Its words are written in the option's own box on the card
  assert.ok(d.choice?.options.some((o) => o.label === 'Back to Planning' && o.words && o.act === 'q-say'), 'Back to Planning is an option with its own box');
  const planning = focusOf(item, { record: record({ status: 'waiting', gate: 'planning', stage: 'Planning', gateText: 'Approve the plan?' }), gate: { ...gate, step: 'planning' as const } }).decision!;
  assert.ok(!planning.buttons.some((b) => b.id === 'gate-replan'));
  const tests = focusOf(item, { record: record({ status: 'waiting', gate: 'tests', stage: 'Tests', gateText: 'Tests?' }), gate: { ...gate, step: 'tests' as const } }).decision!;
  assert.ok(!tests.buttons.some((b) => b.id === 'gate-replan'));
});

test('The Validation card shows the question\'s own words with the diff, and its text box says what it is for', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'validation', stage: 'Validation' }] })[0]!;
  const message = 'Install openssl@3 before Setup Ruby.\n\n## The change\n\n```diff\n+    - run: brew install openssl@3\n```';
  const gate = { runId: 'run-ABC-1', gateId: 'g7', step: 'validation' as const, repos: [], title: 'Validate?', message };
  const m = focusOf(item, { record: record({ status: 'waiting', gate: 'validation', stage: 'Validation', gateText: 'Validate the change?' }), gate });
  assert.equal(m.decision!.detail, message);
  assert.equal(m.decision!.detailMd, true);
  const html = renderFocus(m);
  assert.match(html, /<pre><code>\+    - run: brew install openssl@3<\/code><\/pre>/, 'the diff, as a code block');
  // The box is the option's own, last after Stop
  assert.doesNotMatch(html, /class="vtext"/);
  assert.match(html, /data-opt-act="gate-refuse"[^>]*data-label="Stop"[\s\S]*data-opt-act="q-say"[^>]*data-label="Send back with instructions"[^>]*data-solo="1">[\s\S]*?<textarea class="owords"/);
});

test('A chat job\'s top bar is its own steps (Checks, Commit, Push, Reply) moving with it, never the Dev pipeline stuck at Research', () => {
  const rec = { id: 'w1', kind: 'agent', agent: 'address', ref: { key: 'ABC-1' }, title: 't', status: 'running', startedAt: NOW, updatedAt: NOW, chatStep: 'push', progress: [] } as unknown as WorkRecord;
  const bar = chatJobBarOf(rec);
  // Plan and Address come first; never recorded (a job from before them), they are not shown as done
  assert.deepEqual(bar.map((b) => [b.name, b.state]), [['Plan', 'todo'], ['Address', 'todo'], ['Checks', 'done'], ['Commit', 'done'], ['Push', 'current'], ['Reply', 'todo']]);
  const f = focusOf(itemsOf({ tickets: [ticket()] })[0]!, { record: rec });
  assert.deepEqual(f.bar?.map((b) => b.name), ['Plan', 'Address', 'Checks', 'Commit', 'Push', 'Reply']);
});

test('A chat job\'s push question shows on its row ahead of Addressing, its buttons answer that gate; a live gate keeps its own card', () => {
  const item = itemsOf({ prs: [pr({ author: ME, review: 'changes_requested' })] })[0]!;
  const address = { phase: 'running' as const, plan: '1. Fix it.', chat: 'Dev - ABC-1' };
  const gate = { step: 'push' as const, runId: 'chat-wt-b', gateId: 'g-7', title: 'J.O.B.S: push the work on feature/ABC-1?', message: 'Self-Review approved.\n\n- `a1b2c3` Fix it', repos: [{ repo: 'api', files: ['a1b2c3 Fix it'] }] };
  const f = focusOf(item, { ownPr: true, address, gate });
  assert.equal(f.decision!.label, 'Needs you');
  assert.equal(f.decision!.text, 'push the work on feature/ABC-1?');
  assert.match(f.decision!.detail ?? '', /Self-Review approved/);
  assert.deepEqual(f.decision!.buttons.map((b) => [b.id, b.label]), [['gate-approve', 'Approve the push'], ['gate-refuse', 'Decline'], ['chat-open', 'Open in chat']]);
  assert.equal(f.decision!.buttons[0]!.data, f.decision!.buttons[1]!.data);
  assert.match(f.decision!.buttons[0]!.data ?? '', /g-7/);
  const decision = focusOf(item, { ownPr: true, address, gate: { ...gate, gateId: 'g-8', title: 'J.O.B.S: record your decision on ABC-1?', repos: [{ repo: 'api', files: [] }] } });
  assert.equal(decision.decision!.buttons[0]!.label, 'Approve');
  assert.equal(focusOf(item, { ownPr: true, address, gate: { ...gate, step: 'live' as const } }).decision!.label, 'Addressing', 'a live action is answered on its own card');
});

test('A re-plan the ticket\'s run asks shows on the pull request\'s row with the plan whole and Approve plan', () => {
  const item = itemsOf({ prs: [pr({ author: ME, review: 'changes_requested' })] })[0]!;
  const gate = { step: 'planning' as const, runId: 'run-ABC-1-1', gateId: 'g1', title: 'J.O.B.S: approve the plan for ABC-1?', message: 'short', repos: [{ repo: 'api', files: [] }] };
  const f = focusOf(item, { ownPr: true, address: { phase: 'running', plan: 'x', chat: 'Dev - ABC-1' }, gate, planText: '## Approach\nAdd the step.' });
  assert.equal(f.decision!.text, 'approve the plan for ABC-1?');
  assert.equal(f.decision!.detail, '## Approach\nAdd the step.');
  assert.deepEqual(f.decision!.buttons.map((b) => b.id), ['gate-approve', 'gate-refuse', 'chat-open']);
  assert.equal(f.decision!.buttons[0]!.label, 'Approve plan');
});

test('The merge box draws a check still running as a blue spinner row, a failing one as a red cross', () => {
  const html = renderMerge({ id: 'r#1', headSha: 'abc', phase: 'idle', canMerge: false, checks: [{ id: 'ci', ok: false, pending: true, text: 'CI is still running' }, { id: 'branch', ok: false, text: 'Blocked by the branch rules' }] } as never);
  assert.match(html, /<li class="wait tone-blue">CI is still running<\/li>/);
  assert.match(html, /<li class="no tone-red">Blocked by the branch rules<\/li>/);
});

test('The focused item shows what it has cost so far at the header top right, split in the tooltip; nothing when unknown', () => {
  const [item] = itemsOf({ tickets: [ticket()] });
  const html = renderFocus(focusOf(item!, { credits: { credits: 1234.4, chat: 1200, jobs: 34.4, chats: 2 } }));
  assert.match(html, /<div class="fright"><span class="fcredits mono tone-yellow"[^>]*>1,234 credits · \$12\.34<\/span>/);
  assert.match(renderFocus(focusOf(item!, { credits: { credits: 120, chat: 120, jobs: 0, chats: 1 } })), /fcredits mono tone-green/);
  assert.match(renderFocus(focusOf(item!, { credits: { credits: 2500, chat: 2500, jobs: 0, chats: 1 } })), /fcredits mono tone-red/);
  assert.match(html, /title="Chats: 1,200 credits \(2 chats, as VS Code counts them\)\nJ\.O\.B\.S&#39;s own model calls: 34 credits \(estimated\)/);
  assert.doesNotMatch(renderFocus(focusOf(item!)), /fcredits|fright/);
  assert.doesNotMatch(renderFocus(focusOf(item!, { credits: { credits: 0, chat: 0, jobs: 0, chats: 1 } })), /fcredits/);
});

import { logSegments, logTag } from './focus.js';

test('Activity keeps what happened before each rewind as its own "Rewound" stretch, and tags each line by what it says', () => {
  const lines = ['12:00 [jobs-devagent] step tests', '12:01 [jobs-devagent] phase tests: unit failed: unit `yarn test` exited with code 1', '12:02 [jobs-devagent] rewind: back to docs; the change is kept', '12:03 [jobs-devagent] step checks', '12:04 [jobs-cockpit] moved: Checks to Development (back)', '12:05 [jobs-devagent] step development'];
  const s = logSegments(lines);
  assert.deepEqual(s.earlier.map((g) => [g.label, g.lines.length]), [['Rewound to Documentation', 2], ['Rewound to Development', 2]]);
  assert.deepEqual(s.current, ['12:04 [jobs-cockpit] moved: Checks to Development (back)', '12:05 [jobs-devagent] step development']);
  assert.deepEqual(logTag('phase tests: unit failed: unit exited with code 1'), { chip: 'Failed', tone: 'red' });
  assert.deepEqual(logTag('phase checks: yarn done: yarn lint (13:41:17)'), { chip: 'Done', tone: 'green' });
  assert.deepEqual(logTag('step checks'), { chip: 'Running', tone: 'blue' });
  assert.deepEqual(logTag('rewind: back to docs'), { chip: 'Rewound', tone: 'yellow' });
  assert.deepEqual(logTag('writer context: 8 candidate file(s)'), {});
});

test('The Merge panel is part of the Pull request tab: its conditions are rows with the button that clears them, Merge appears once all are green', () => {
  const item = itemsOf({ prs: [pr({ author: ME, review: 'approved', ci: 'passing' })] })[0]!;
  const checks = [
    { id: 'comments', ok: true, text: 'No unresolved review comments' },
    { id: 'ci', ok: true, text: 'CI passing' },
    { id: 'approval', ok: true, text: 'Approved' },
    { id: 'branch', ok: false, text: 'Branch is 2 commits behind main' },
    { id: 'conflicts', ok: true, text: 'No conflicts' },
  ];
  const blocked = focusOf(item, { ownPr: true, pr: prRow({ merge: 'clean', mergeStatus: 'clean', mergeable: true, headSha: 'abc123' }), prStatus: { repo: REPO, number: 7, headSha: 'abc123', ci: 'passing', checks: [], reviews: [], merge: 'clean', blockers: [], behindBy: 2 }, merge: { id: `${REPO}#7`, headSha: 'abc123', phase: 'idle', canMerge: false, checks } as never });
  const tab = blocked.tabs!.pr;
  const branch = tab.rows.find((r) => r.text === 'Branch is 2 commits behind main')!;
  assert.equal(branch.tone, 'red');
  assert.equal(branch.action!.id, 'pr-update-main');
  assert.equal(branch.action!.data, `${REPO}#7@abc123`);
  assert.equal(tab.rows.find((r) => r.text === 'CI passing')!.tone, 'green');
  const html = renderFocus(blocked);
  assert.ok(!html.includes('<section class="mergebox"'), 'no separate Merge panel');
  assert.match(html, /data-act="pr-update-main"/);
  assert.ok(!/data-act="merge"/.test(html), 'no Merge button while a condition blocks');
  assert.match(html, /Pull request 4\/5/);
  const ready = focusOf(item, { ownPr: true, pr: prRow({ merge: 'clean', mergeStatus: 'clean', mergeable: true }), merge: { id: `${REPO}#7`, headSha: 'abc123', phase: 'idle', canMerge: true, checks: checks.map((c) => ({ ...c, ok: true })) } as never });
  assert.equal(ready.tab, 'pr');
  assert.match(renderFocus(ready), /<div class="mergebox intab"[^>]*><p class="row-actions"><button[^>]*data-act="merge"/);
});

test('While one change is being opened (fetched, a worktree made), its row spins, every other file and the full diff are disabled, and a line says what it does', () => {
  const item = itemsOf({ prs: [pr()] })[0]!;
  const diffFiles = [{ pr: `${REPO}#7`, repo: REPO, path: 'src/a.ts', added: 3, removed: 1 }, { pr: `${REPO}#7`, repo: REPO, path: 'docs/b.md', added: 2, removed: 0 }];
  const f = focusOf(item, { tab: 'diff', pr: prRow(), diffFiles, diffOpening: { key: `${REPO}#7|src/a.ts`, text: 'Fetching feat from origin' } });
  const html = renderFocus(f);
  assert.match(html, /class="fileline pressed" data-act="diff-file" data-data="[^"]*\|src\/a\.ts" disabled aria-busy="true" data-busy="1"/);
  assert.match(html, /class="fileline" data-act="diff-file" data-data="[^"]*\|docs\/b\.md" disabled title=/);
  assert.match(html, /data-act="open-diff"[^>]*disabled/);
  assert.match(html, /<p class="busy"[^>]*>.*Fetching feat from origin…<\/p>/);
  const full = renderFocus(focusOf(item, { tab: 'diff', pr: prRow(), diffFiles, diffOpening: { key: `${REPO}#7|*`, text: 'Making a worktree for feat' } }));
  assert.match(full, />Opening the full diff…<\/button>/);
  assert.ok(!/class="fileline pressed"/.test(full), 'no file row spins for the full diff');
  assert.ok(!/fileline[^>]*disabled/.test(renderFocus(focusOf(item, { tab: 'diff', pr: prRow(), diffFiles }))), 'nothing opening: every file is clickable');
});

test('An agent\'s question is its options with Apply; free text is the chat', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'running', asking: 'Which rollout?' }] })[0]!;
  assert.equal(item.state, 'Needs input');
  const ask = { context: 'Two ways to ship it: **flag** or all.', question: 'Which rollout?', options: [{ id: 'flag', label: 'Behind a flag', does: 'off by default', recommended: true }, { id: 'all', label: 'To everyone', does: 'on at once' }], select: 'one' as const, kind: 'decision' as const, chat: 'Dev - ABC-1' };
  const gate = { runId: 'ask-1', gateId: 'g5', step: 'ask' as const, repos: [], title: 'Which rollout?', message: ask.context, ask };
  const m = focusOf(item, { record: record({ asks: [{ gateId: 'g5', text: 'Which rollout?', since: NOW }] }), gate });
  const d = m.decision!;
  assert.equal(d.label, 'Needs input');
  assert.equal(d.detail, ask.context, 'the context');
  // Its own options, then Stop, then the person's own words (in the option's box)
  assert.deepEqual(d.choice!.options.map((o) => [o.label, !!o.recommended, o.act, JSON.parse(o.data!)]), [['Behind a flag', true, 'q-apply', ['ask-1', 'g5', 'flag']], ['To everyone', false, 'q-apply', ['ask-1', 'g5', 'all']], ['Stop', false, 'q-apply', ['ask-1', 'g5', 'jobs-stop']], ['Something else', false, 'q-say', ['ask-1', 'g5', 'jobs-other']]]);
  assert.deepEqual(d.links!.map((b) => b.id), ['chat-open'], 'the chat is a link, for the person\'s own words');
  const html = renderFocus(m);
  // C-04: the fieldset carries the id the card was drawn with, so the logged choice belongs to that item whatever is selected at click time
  assert.ok(html.includes(`<fieldset class="dchoice" data-select="one" data-item="${m.id}" data-q="Which rollout?">`), html.slice(0, 600));
  assert.match(html, /<input type="radio"[^>]*value="flag"[^>]*data-rec="1" checked>/);
  assert.match(html, /data-act="choice-apply">Apply<\/button><button type="button" class="act ghost" data-act="chat-open"/);
  assert.equal((html.match(/<textarea/g) ?? []).length, 1, 'one box: under Something else');
  const many = focusOf(item, { record: record(), gate: { ...gate, ask: { ...ask, select: 'many' as const } } });
  assert.match(renderFocus(many), /<input type="checkbox"[^>]*class="dpick"/, 'a checklist question');
  assert.equal(many.decision!.choice!.apply, 'Apply the checked');
});

test('A card\'s buttons become its options (the primary one recommended); where to go stays a link; a send-back carries its own box, last', () => {
  const { choice, links } = choiceOfButtons([
    { id: 'run-resume', label: 'Resume the run', primary: true, title: 'Runs it again' },
    { id: 'stop-chat', label: 'Check in chat' },
    { id: 'gate-revise', label: 'Send back…', data: '["r","g"]' },
    { id: 'tab-tests', label: 'See the checks' },
    { id: 'run-resume', label: 'Resume the run', primary: true },
  ]);
  assert.deepEqual(links.map((b) => b.id), ['stop-chat', 'tab-tests']);
  assert.deepEqual(choice!.options.map((o) => [o.label, o.act, !!o.recommended, !!o.words]), [['Resume the run', 'run-resume', true, false], ['Send back', 'gate-revise', false, true]]);
  assert.equal(choice!.options[1]!.data, '["r","g"]', 'the act the box\'s words are sent with, bound to its question');
  assert.deepEqual(choiceOfButtons([{ id: 'gate-revise', label: 'Send back', data: 'x' }, { id: 'gate-refuse', label: 'Stop', data: 'x' }, { id: 'gate-approve', label: 'Approve', data: 'x', primary: true }]).choice!.options.map((o) => o.label), ['Approve', 'Stop', 'Send back'], 'the answers, then Stop, then the words');
  assert.equal(choiceOfButtons([{ id: 'chat-open', label: 'Open in chat' }]).choice, undefined, 'only links: no choice');
});

test('The Done note keeps its own input (its words go to Jira): Edit the note first is an option of its own, not "say it in chat"', () => {
  const { choice } = choiceOfButtons([{ id: 'life-accept', label: 'Move to Done and post the note', primary: true, data: 'l1' }, { id: 'life-edit', label: 'Edit the note first', data: 'l1' }]);
  assert.deepEqual(choice!.options.map((o) => [o.act, o.data, !!o.words]), [['life-accept', 'l1', false], ['life-edit', 'l1', false]]);
});

test('A choice with one answer is one button named by it; the context reads before it', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'running', asking: 'Go on?' }] })[0]!;
  const ask = { context: 'The suite **could not run** here.', question: 'Go on?', options: [{ id: 'ack', label: 'Acknowledged, proceed anyway', does: 'marked not verified' }], select: 'one' as const, kind: 'decision' as const, chat: 'Dev - ABC-1' };
  const gate = { runId: 'ask-1', gateId: 'g9', step: 'ask' as const, repos: [], title: 'Go on?', message: ask.context, ask };
  const m = focusOf(item, { record: record({ asks: [{ gateId: 'g9', text: 'Go on?', since: NOW }] }), gate });
  // A question always ends with Stop and the person's own words, so it keeps its options and Apply
  assert.deepEqual(m.decision!.choice!.options.map((o) => o.label), ['Acknowledged, proceed anyway', 'Stop', 'Something else']);
  const lone = { ...m, decision: { ...m.decision!, choice: { ...m.decision!.choice!, options: m.decision!.choice!.options.slice(0, 1) } } };
  const html = renderFocus(lone);
  assert.doesNotMatch(html, /data-act="choice-apply"/, 'no Apply');
  assert.doesNotMatch(html, /<input type="radio"/, 'no lone radio');
  assert.match(html, /<button type="button" class="act primary" data-act="q-apply" data-data="[^"]*g9[^"]*ack[^"]*"[^>]*>Acknowledged, proceed anyway<\/button>/);
  assert.ok(html.indexOf('Context') < html.indexOf('could not run'), 'the context is labelled');
  assert.equal(onlyLabel({ label: 'Approve' }), 'Proceed', 'a bare "Approve" reads Proceed');
  const all = renderFocus(m);
  assert.match(all, /<p class="lbl dsec-h">Your answer<\/p><fieldset class="dchoice"/);
  assert.match(all, /data-act="choice-apply">Apply</);
});

test('A card of actions keeps its buttons; a gate\'s question is the one that becomes options', () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'validation', stage: 'Validation' }] })[0]!;
  const gate = { runId: 'run-ABC-1', gateId: 'g7', step: 'validation' as const, repos: [], title: 'Validate?' };
  const asked = focusOf(item, { record: record({ status: 'waiting', gate: 'validation', stage: 'Validation', gateText: 'Validate?' }), gate });
  assert.ok(asked.decision!.choice, 'the J.O.B.S question has options');
  const plain = focusOf(itemsOf({ tickets: [ticket()] })[0]!, { story: story(), start: startViewOf('assign') });
  assert.equal(plain.decision?.choice, undefined, 'an action card has no options');
});

