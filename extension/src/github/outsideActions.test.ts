// Detection (NOT prevention) of a merge or an approval J.O.B.S did not make. J.O.B.S's own merge (the person's click on Merge) and its own
// approvals (a review post with the verdict Approve) are recorded in a small action log; a merged or approved event of the feed with no matching record is
// raised under Needs you as "Merged/approved outside J.O.B.S". Two-way: a J.O.B.S action is NOT flagged, a foreign one is.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeOutside, fileActionSink, normalizeRepo, OUTSIDE_NOTE, OUTSIDE_TITLE, outsideActions, PrActionLog, recordPrAction, setPrActionLog } from './outsideActions.js';

const pr = (over: Partial<{ key: string; repo: string; number: number; mine: boolean; title: string; url: string }> = {}) => ({ key: 'github.com/o/r#7', repo: 'o/r', number: 7, mine: true, title: '[ABC-1] thing', url: 'https://github.com/o/r/pull/7', ...over });
const ev = (type: string, over: Partial<{ item: string; actor: string | null; kind: 'pr' | 'ticket' }> = {}) => ({ kind: 'pr' as const, item: 'github.com/o/r#7', type, actor: null as string | null, ...over });

test('M4: a merge J.O.B.S made (the person\'s click, recorded) is not flagged; a foreign one on my PR is', () => {
  const log = new PrActionLog();
  log.record('merge', 'github.com/o/r', 7, 1000);
  assert.deepEqual(outsideActions([ev('merged')], [pr()], log), [], 'J.O.B.S merged it');
  const foreign = outsideActions([ev('merged')], [pr()], new PrActionLog());
  assert.equal(foreign.length, 1);
  assert.equal(foreign[0]!.kind, 'merged');
  assert.equal(foreign[0]!.repo, 'o/r');
  assert.equal(foreign[0]!.number, 7);
  // a record for ANOTHER pull request, or another kind, does not cover this one
  const other = new PrActionLog();
  other.record('merge', 'o/r', 8, 1);
  other.record('approve', 'o/r', 7, 1);
  assert.equal(outsideActions([ev('merged')], [pr()], other).length, 1);
});

test('M4: an approval by the signed-in person that J.O.B.S did not post is flagged; J.O.B.S\'s own post and a teammate\'s approval are not', () => {
  const log = new PrActionLog();
  const mine = ev('approved', { actor: 'Alice-Dev' });
  assert.equal(outsideActions([mine], [pr({ mine: false })], log, 'alice-dev').length, 1, 'my account approved, J.O.B.S did not');
  log.record('approve', 'github.com/o/r', 7, 5);
  assert.deepEqual(outsideActions([mine], [pr({ mine: false })], log, 'alice-dev'), [], 'J.O.B.S posted that approval');
  assert.deepEqual(outsideActions([ev('approved', { actor: 'bob-dev' })], [pr()], new PrActionLog(), 'alice-dev'), [], 'a teammate approving is normal');
  assert.deepEqual(outsideActions([ev('approved', { actor: 'alice-dev' })], [pr()], new PrActionLog(), undefined), [], 'no viewer login: nothing can be attributed to the person');
});

test('M4: a merge of a pull request that is not mine is not this detector\'s business', () => {
  assert.deepEqual(outsideActions([ev('merged')], [pr({ mine: false })], new PrActionLog()), []);
});

test('M4: other event types, ticket events and unknown pull requests are ignored; each PR is raised once', () => {
  const log = new PrActionLog();
  assert.deepEqual(outsideActions([ev('new_commits'), ev('ci_failed'), ev('merged', { kind: 'ticket' }), ev('merged', { item: 'github.com/o/r#99' })], [pr()], log), []);
  const raised = new Set<string>();
  assert.equal(outsideActions([ev('merged'), ev('merged')], [pr()], log, undefined, raised).length, 1, 'two merged events of one PR raise one item');
  assert.equal(outsideActions([ev('merged')], [pr()], log, undefined, raised).length, 0, 'and the next poll does not raise it again');
});

test('M4: repo names match across host prefixes and case', () => {
  assert.equal(normalizeRepo('github.com/Owner/Repo'), 'owner/repo');
  assert.equal(normalizeRepo('Owner/Repo'), 'owner/repo');
  assert.equal(normalizeRepo('ghe.corp.example/a/b'), 'a/b');
  const log = new PrActionLog();
  log.record('merge', 'ghe.corp.example/Owner/Repo', 7);
  assert.equal(log.has('merge', 'owner/repo', 7), true);
});

test('M4: the item says plainly that this is detection, not prevention, and names what happened', () => {
  const [o] = outsideActions([ev('merged')], [pr()], new PrActionLog());
  const text = describeOutside(o!);
  assert.match(text, /merged outside J\.O\.B\.S/i);
  assert.match(text, /o\/r#7/);
  assert.match(OUTSIDE_NOTE, /detection, not prevention/);
  assert.match(OUTSIDE_NOTE, /Allow all/);
  assert.match(OUTSIDE_NOTE, /gh pr merge/);
  assert.equal(OUTSIDE_TITLE, 'Merged/approved outside J.O.B.S');
  assert.ok(text.includes(OUTSIDE_NOTE));
});

test('M4: the log persists through its sink and survives a new instance; the window\'s record helper writes to the installed log', () => {
  const lines: string[] = [];
  const sink = { load: () => lines.map((l) => JSON.parse(l)), append: (r: unknown) => void lines.push(JSON.stringify(r)) };
  const a = new PrActionLog(sink as never);
  a.record('merge', 'o/r', 7, 42);
  assert.equal(new PrActionLog(sink as never).has('merge', 'o/r', 7), true, 'a restarted window still knows J.O.B.S merged it');
  const installed = new PrActionLog();
  setPrActionLog(installed);
  recordPrAction('approve', 'o/r', 3);
  assert.equal(installed.has('approve', 'o/r', 3), true);
  setPrActionLog(undefined);
  recordPrAction('approve', 'o/r', 4); // no log installed: never throws
});

test('M4: the file sink round-trips, skips a damaged line, and a missing file is an empty log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-b7a-log-'));
  try {
    const file = join(dir, 'sub', 'pr-actions.jsonl');
    assert.equal(new PrActionLog(fileActionSink(file)).has('merge', 'o/r', 1), false);
    new PrActionLog(fileActionSink(file)).record('merge', 'github.com/o/r', 7, 9);
    writeFileSync(file, `${JSON.stringify({ kind: 'merge', repo: 'o/r', number: 7, at: 9 })}\nnot json\n${JSON.stringify({ kind: 'nope', repo: 'o/r', number: 1, at: 1 })}\n`, 'utf8');
    const back = new PrActionLog(fileActionSink(file));
    assert.equal(back.has('merge', 'o/r', 7), true);
    assert.equal(back.has('merge', 'o/r', 1), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
