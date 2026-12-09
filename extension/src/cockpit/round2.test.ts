// UI conformance round 2: the command box width, the freshness line, one timestamped Activity column, the bar from the run's steps,
// the real worktree path. Pure render checks on invented data.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue, PIPELINE_STAGES } from '../queue/states.js';
import { barOf, buildFocus, renderBar } from './focus.js';
import type { RunStep, WorkRecord } from './ledger.js';
import { COCKPIT_CSS, renderCockpit, renderFocusRegion, renderQueue, renderTopRight } from './render.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const queue = buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, runs: [{ key: 'ABC-4', title: 'A run', status: 'waiting', gate: 'decision', stage: 'Validation' }] });
const item = queue.items.find((i) => i.key === 'ABC-4')!;
const top = { sidecar: 'up' as const, autonomous: false, unread: 0, version: '2' };

const ids: RunStep['id'][] = ['research', 'planning', 'development', 'tests', 'checks', 'validation', 'docs', 'commit-push', 'pr']; // Validation follows Checks;
const LABEL: Record<string, string> = { research: 'Research', planning: 'Planning', development: 'Development', validation: 'Validation', tests: 'Tests', checks: 'Checks', docs: 'Docs', 'commit-push': 'Commit & Push', pr: 'PR' };
const steps = (skip?: string): RunStep[] => ids.filter((i) => i !== skip).map((id) => ({ id, label: LABEL[id]! }));
const rec = (over: Partial<WorkRecord> = {}): WorkRecord => ({ id: 'ABC-4', kind: 'run', key: 'ABC-4', title: 'A run', status: 'waiting', gate: 'validation', stage: 'Validation', startedAt: NOW - 5000, updatedAt: NOW, branch: 'feature/ABC-4', ...over });

// ---- the command box ----
test('the command box keeps its width: basis 320px as in the design, chips wrap first', () => {
  assert.match(COCKPIT_CSS, /\.tb-box \{[^}]*flex: 1 1 320px;/);
  assert.doesNotMatch(COCKPIT_CSS, /\.tb-box \{[^}]*min-width: 140px/);
  const page = renderCockpit({ queue, filter: 'all', query: '', showIgnored: false, top, now: NOW });
  assert.match(page, /placeholder="Ticket key, PR number, or \/command"/);
});

// ---- the freshness line ----
test('freshness: "Updated" once, then "PRs N min ago" and the icon; never two "just now"', () => {
  const html = renderQueue({ queue, filter: 'all', query: '', showIgnored: false, top, now: NOW, prsRefresh: { busy: false, lastUpdated: NOW - 60_000 }, ticketsRefresh: { busy: false, lastUpdated: NOW - 60_000 } });
  const fresh = html.slice(0, html.indexOf('</button>'));
  assert.match(fresh, /data-fresh-text>Updated<\/span>/);
  assert.match(fresh, /data-ago>PRs 1 min ago<\/span>/);
  assert.doesNotMatch(fresh, /just now/);
  assert.match(fresh, /<svg/);
});

test('freshness: stale reads "Stale · Press to refresh" with the age of the PRs', () => {
  const html = renderQueue({ queue, filter: 'all', query: '', showIgnored: false, top, now: NOW, prsRefresh: { busy: false, lastUpdated: NOW - 12 * 60_000 }, ticketsRefresh: { busy: false, lastUpdated: NOW - 12 * 60_000 } });
  assert.match(html, /data-fresh-text>Stale · Press to refresh<\/span><span class="mono ago" data-ago>PRs 12 min ago<\/span>/);
});

test('A sign-in that is gone is said right under the Updated / Refresh line, as "X Login is Stale", each a button to sign in', () => {
  const base = { queue, filter: 'all' as const, query: '', showIgnored: false, top, now: NOW, prsRefresh: { busy: false, lastUpdated: NOW - 60_000 } };
  const html = renderQueue({ ...base, staleLogins: ['itsm', 'budget'] });
  const after = html.slice(html.indexOf('</button>') + '</button>'.length);
  assert.match(after, /^<div class="slogins" role="status">/, 'directly under the freshness line');
  assert.match(after, /data-act="signin" data-data="itsm"[^>]*>ITSM Login is Stale<span class="sl-go">Sign in<\/span>/);
  assert.match(after, /data-act="signin" data-data="budget"[^>]*>Budget Login is Stale/);
  assert.doesNotMatch(renderQueue(base), /slogins/, 'all signed in: nothing said');
});

// ---- activity: one column, every row timestamped ----
test('activity: every row has a time, the handoff report is ONE row (no second column), run-log lines are stamped', () => {
  const f = buildFocus({
    item,
    now: NOW,
    record: rec({ log: '[jobs-dev] Fetched origin\n14:05 Writer proposed edits', decisions: ['Use fetch upstream'] }),
    handoff: { status: 'blocked', report: 'Waiting on the repo choice', milestones: [{ name: 'Research done', at: NOW - 60_000, note: '' }], chatTitle: 'Dev - ABC-4' },
  });
  const rows = f.tabs!.activity.rows;
  assert.ok(rows.length >= 4);
  for (const r of rows) assert.match(r.t ?? '', /^\d\d:\d\d$/, `row "${r.text}" has a time`);
  assert.ok(rows.every((r) => !r.sub), 'no second column');
  assert.ok(rows.some((r) => /^Handoff blocked/.test(r.text) && /Waiting on the repo choice/.test(r.text)));
  assert.ok(rows.some((r) => r.text === 'Writer proposed edits' && r.t === '14:05'), 'a time already in the line is kept, not doubled');
});

test('activity renders without a squeezed second column', () => {
  assert.match(COCKPIT_CSS, /\.rows\.feed li \{[^}]*flex-wrap: wrap/);
});

// ---- the bar from the run's steps ----
// An older run's Validation segment is not drawn; its question waits at Checks
test('bar: from the steps when present (8 of them, an older Validation dropped), the Validation question waits at Checks, earlier done, later todo', () => {
  const bar = barOf(rec({ steps: steps() }))!;
  assert.deepEqual(bar.map((b) => b.name), ids.filter((i) => i !== 'validation').map((i) => LABEL[i]));
  assert.deepEqual(bar.map((b) => b.state), ['done', 'done', 'done', 'done', 'waiting', 'todo', 'todo', 'todo']);
});

test('bar: a run recorded without Validation draws the same 8 steps', () => {
  const bar = barOf(rec({ steps: steps('validation'), gate: 'commit-push', stage: 'Commit & Push' }))!;
  assert.equal(bar.length, 8);
  assert.ok(!bar.some((b) => b.name === 'Validation'));
  assert.equal(bar.find((b) => b.name === 'Commit & Push')!.state, 'waiting');
  assert.equal(bar.find((b) => b.name === 'Tests')!.state, 'done');
});

test('bar: a running run on the steps marks the current step; without steps the old stage list is drawn', () => {
  const bar = barOf(rec({ steps: steps(), status: 'running', stage: 'Development' }))!;
  assert.equal(bar.find((b) => b.name === 'Development')!.state, 'current');
  const { gate: _g, ...noGate } = rec({ status: 'running', stage: 'Tests' });
  assert.equal(barOf(noGate)!.length, PIPELINE_STAGES.length);
});

test('bar: wraps cleanly (flex wrap), not a squeezed grid', () => {
  assert.match(COCKPIT_CSS, /\.bar \{[^}]*display: flex;[^}]*flex-wrap: wrap/);
  const html = renderBar(barOf(rec({ steps: steps() }))!);
  assert.equal((html.match(/<li class="stage /g) ?? []).length, 8);
});

// ---- the worktree line ----
test('worktree line: the real path of each repo, one per line; the generic text only when absent', () => {
  const withWt = buildFocus({ item, now: NOW, record: rec({ worktrees: [{ repo: 'widget-api', path: 'D:/wt/widget-api/ABC-4' }, { repo: 'widget-ui', path: 'D:/wt/widget-ui/ABC-4' }] }) });
  assert.equal(withWt.head.worktree, 'worktree · widget-api: D:/wt/widget-api/ABC-4\nworktree · widget-ui: D:/wt/widget-ui/ABC-4');
  const html = renderFocusRegion({ queue, filter: 'all', query: '', showIgnored: false, selected: item.id, top, now: NOW, focus: withWt });
  assert.match(html, /<p class="mono hwt">worktree · widget-api: D:\/wt\/widget-api\/ABC-4<\/p><p class="mono hwt">worktree · widget-ui: D:\/wt\/widget-ui\/ABC-4<\/p>/);
  const none = buildFocus({ item, now: NOW, record: rec() });
  assert.match(none.head.worktree ?? '', /its own folder/);
  const one = buildFocus({ item, now: NOW, record: rec({ worktrees: [{ repo: 'widget-api', path: 'D:/wt/x' }] }) });
  assert.equal(one.head.worktree, 'worktree · D:/wt/x');
});

// ---- T-E2E X02b: the hover float must not take the pointer ----
test('the hover float lets the pointer through, so the first real click reaches the row', () => {
  assert.match(COCKPIT_CSS, /\.rowfloat \{[^}]*pointer-events: none;/);
});

test('the cog shows the focus column in the narrow form (it was a dead button below 760 px)', () => {
  const page = renderCockpit({ queue, filter: 'all', query: '', showIgnored: false, top, now: NOW });
  assert.match(page, /act === 'config'\) showFocusColumn\(true\)/);
});

test('an ad-hoc row never shows its internal chat id in the key column', () => {
  const q = buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, runs: [{ id: 'chat-76ebf31fd8', title: 'x', chat: 'Ad-Hoc #1', adhoc: true, status: 'running' } as never] });
  const row = q.items.find((i) => i.kind === 'adhoc')!;
  assert.ok(row);
  assert.doesNotMatch(renderCockpit({ queue: q, filter: 'all', query: '', showIgnored: false, top, now: NOW }), /class="k mono">chat-/);
});

test('When J.O.B.S stopped itself the chip says why (a credit cap), the whole reason on hover; the person\'s own stop reads Resume', () => {
  const html = renderTopRight({ ...top, stopped: true, stoppedBy: 'J.O.B.S stopped itself: credit budget: per-day cap of 140 credits reached (141 used)' });
  assert.match(html, /data-act="resume" title="J\.O\.B\.S stopped itself: credit budget: per-day cap of 140 credits reached \(141 used\)\. Resume J\.O\.B\.S\.">Stopped: credit cap · Resume<\/button>/);
  assert.match(renderTopRight({ ...top, stopped: true }), /data-act="resume" title="The kill switch is on\. Resume J\.O\.B\.S\.">Resume<\/button>/);
});
