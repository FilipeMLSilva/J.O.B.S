// Item 2 + tech-debt T6: the work ledger. Pure: a fake clock, a memory store, a throwaway folder for the file store.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { readFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { join } from 'node:path';
import { stagePill } from '../queue/states.js';
import { test } from 'node:test';
import { advance, isReviseReset, FileLedgerStore, KEEP_FINISHED_MS, KEEP_OPEN_STEPS_MS, LEDGER_FILE, MemoryLedgerStore, parseStage, reviseResetStage, WorkLedger, LOG_MAX } from './ledger.js';

const T0 = Date.parse('2026-10-18T10:00:00Z');
function make(): { l: WorkLedger; store: MemoryLedgerStore; clock: { now: number } } {
  const store = new MemoryLedgerStore();
  const clock = { now: T0 };
  return { l: new WorkLedger(store, () => clock.now), store, clock };
}

test('parseStage: each stage from a trace line, and an unknown line is undefined', () => {
  const table: [string, string | undefined][] = [
    ['[jobs-pipeline] setup: ticket branch feat/abc-1', 'Research'],
    ['pipeline refused branch', 'Research'],
    ['The writer proposed 3 edits', 'Development'],
    ['applied the edit to src/a.ts', 'Development'],
    ['pipeline commit started', 'Commit & Push'],
    ['committed abc123', 'Commit & Push'],
    ['rejected by a hook', 'Commit & Push'],
    ['pre-commit failed', 'Commit & Push'],
    ['pipeline typecheck ok', 'Checks'],
    ['3 tests passed', 'Checks'],
    ['the checker read the acceptance criteria', 'Checks'],
    ['verdict: pass', 'Checks'],
    ['pushed to origin', 'Commit & Push'],
    ['pushing the branch', 'Commit & Push'],
    ['opening the PR', 'PR'],
    ['pull request created', 'PR'],
    // M5: the fetch / worktree / install and docs steps announce themselves by prefix; their output lines may say "test" or "commit".
    ['[jobs-devagent] setup: fetched origin', 'Research'],
    ['[jobs-devagent] install: npm ci (from the lockfile)', 'Research'],
    ['[jobs-devagent] install output: 12 tests committed to cache', 'Research'],
    ['[jobs-devagent] worktree kept (not pushed)', 'Research'],
    ['[jobs-devagent] docs committed abc123 (2 document(s), 2 model request(s))', 'Documentation'],
    ['[jobs-devagent] docs skipped: declined (no model request)', 'Documentation'],
    // The session announces each milestone itself; a phase or autonomous line is Activity only (it names a stage word but never moves the bar).
    ['[jobs-devagent] step planning', 'Planning'],
    // The Validation question ends Checks
    ['[jobs-devagent] step validation', 'Checks'],
    ['[jobs-devagent] step tests', 'Tests'],
    ['[jobs-devagent] step commit-push', 'Commit & Push'],
    ['[jobs-devagent] step docs', 'Documentation'],
    ['nothing interesting here', undefined],
    ['', undefined],
  ];
  for (const [line, want] of table) assert.equal(parseStage(line), want, line);
});

test('advance never goes back (a retry of Development after Checks stays at Checks); forward and unknown current move', () => {
  assert.equal(advance('Checks', 'Development'), 'Checks');
  assert.equal(advance('Commit & Push', 'Research'), 'Commit & Push');
  assert.equal(advance('Development', 'Checks'), 'Checks');
  assert.equal(advance('Tests', 'Tests'), 'Tests');
  assert.equal(advance(undefined, 'Commit & Push'), 'Commit & Push');
  assert.equal(advance('Frobnicate', 'Research'), 'Research', 'a stage the bar does not know does not hold it back');
  assert.equal(advance('Write', 'Development'), 'Development', 'an old stage name is placed by its milestone');
});



test('A run that announces its steps is moved only by them, never by a keyword in another line', () => {
  const { l } = make();
  l.startRun('ABC-1', 'Do it');
  l.noteLine('ABC-1', '[jobs-devagent] step research');
  l.noteLine('ABC-1', '[jobs-devagent] step planning');
  assert.equal(l.get('run:ABC-1')!.stage, 'Planning');
  l.noteLine('ABC-1', '[jobs-devagent] writer context: 8 candidate file(s) (1 named by the ticket)');
  l.noteLine('ABC-1', '[jobs-devagent] plan: the test plan names 2 suites');
  assert.equal(l.get('run:ABC-1')!.stage, 'Planning', 'neither "writer" nor "test" moves it');
  assert.ok(!(l.get('run:ABC-1')!.log ?? '').includes('moved: Planning to'), 'no move out of Planning was announced');
  l.noteLine('ABC-1', '[jobs-devagent] step development');
  assert.equal(l.get('run:ABC-1')!.stage, 'Development');
});

test('noteLine moves the stage forward only and keeps a bounded log; a line for an unknown ticket is ignored', () => {
  const { l } = make();
  l.startRun('ABC-1', 'Do it');
  l.noteLine('ABC-1', 'pipeline typecheck ok');
  assert.equal(l.get('run:ABC-1')!.stage, 'Checks');
  l.noteLine('ABC-1', 'the writer proposed edits');
  assert.equal(l.get('run:ABC-1')!.stage, 'Checks', 'never back');
  l.noteLine('ABC-1', 'just chatter');
  assert.equal(l.get('run:ABC-1')!.stage, 'Checks');
  assert.match(l.get('run:ABC-1')!.log!, /^\d\d:\d\d pipeline typecheck ok\n\d\d:\d\d the writer proposed edits\n\d\d:\d\d just chatter$/, 'each line is stamped with its local time');
  l.noteLine('ABC-1', 'x'.repeat(LOG_MAX + 100));
  assert.ok(l.get('run:ABC-1')!.log!.length <= LOG_MAX);
  l.noteLine('NOPE-1', 'pipeline typecheck');
  assert.equal(l.list().length, 1);
});

test('The research summary line reaches the Activity log and puts the run at Research; per-block lines do neither (a title may say test or commit)', () => {
  const { l } = make();
  l.startRun('ABC-1', 'Do it');
  l.noteLine('ABC-1', '[jobs-research-block] docs "Test plan for the commit tests" ref=a.md#b chars=10');
  l.noteLine('ABC-1', '[jobs-research] Research: 3 comments, 2 links (truncated)');
  assert.equal(l.get('run:ABC-1')!.stage, 'Research', 'the summary line is the research stage; the block line with test and commit in a title moved nothing');
  assert.match(l.get('run:ABC-1')!.log!, /^\d\d:\d\d \[jobs-research\] Research: 3 comments, 2 links \(truncated\)$/);
});

test('gate bumps the run to Needs you and keeps the approvals count; clearGate returns it to Running', () => {
  const { l } = make();
  l.startRun('ABC-1', 'Do it');
  l.gate('ABC-1', 'decision', 'Commit these edits?');
  let run = l.toRuns()[0]!;
  assert.equal(run.status, 'waiting');
  assert.equal(run.gate, 'decision');
  assert.equal(run.approvals, 1);
  assert.equal(l.get('run:ABC-1')!.gateText, 'Commit these edits?');
  l.gate('ABC-1', 'hitl', 'Validate');
  run = l.toRuns()[0]!;
  assert.equal(run.gate, 'hitl', 'the newest gate is the one drawn');
  assert.equal(run.approvals, 2, 'the badge counts both');
  l.clearGate('ABC-1');
  run = l.toRuns()[0]!;
  // F4 (changed on purpose): two approvals were pending, one is answered, the other still waits: the run stays Needs you.
  assert.equal(run.status, 'waiting', 'one of two answered: still Needs you');
  assert.equal(run.gate, 'hitl', 'the gate drawn is still the one that waits');
  assert.equal(run.approvals, 1);
  l.clearGate('ABC-1');
  run = l.toRuns()[0]!;
  assert.equal(run.status, 'running', 'the LAST one answered: back to Running');
  assert.equal(run.gate, undefined);
  assert.equal(run.approvals, undefined);
  l.gate('ABC-1', 'decision', 'Push?');
  l.clearGate('ABC-1');
  l.clearGate('ABC-1');
  run = l.toRuns()[0]!;
  assert.equal(run.status, 'running', 'clearing a run that is not waiting changes nothing');
  l.gate('NOPE-1', 'hitl', 'x');
  assert.equal(l.list().length, 1);
});

test('finishRun ends it and drops the gate and the badge', () => {
  const { l } = make();
  l.startRun('ABC-1', 'Do it');
  l.gate('ABC-1', 'hitl', 'Validate');
  l.finishRun('ABC-1', true);
  const r = l.get('run:ABC-1')!;
  assert.equal(r.status, 'done');
  assert.equal(r.gate, undefined);
  assert.equal(r.approvals, undefined);
  l.startRun('ABC-2', 'b');
  l.finishRun('ABC-2', false);
  assert.equal(l.get('run:ABC-2')!.status, 'failed');
});

test('promote keeps chat, log, branch and decisions, gains the key and assignee, and becomes the ticket run', () => {
  const { l } = make();
  l.startAdhoc('adhoc-1', 'Ad-Hoc #1', { branch: 'feat/x' });
  l.noteLog('adhoc-1', 'did a thing');
  l.noteDecision('adhoc-1', 'use a map');
  assert.equal(l.activeAdhoc()!.id, 'adhoc-1');
  const p = l.promote('adhoc-1', { key: 'ABC-7', assignee: 'alice-dev' })!;
  assert.equal(p.kind, 'run');
  assert.equal(p.key, 'ABC-7');
  assert.equal(p.assignee, 'alice-dev');
  assert.equal(p.chat, 'Ad-Hoc #1');
  assert.match(p.log!, /^[0-9]{2}:[0-9]{2} did a thing$/);
  assert.equal(p.branch, 'feat/x');
  assert.deepEqual(p.decisions, ['use a map']);
  assert.equal(p.promotedFrom, 'adhoc-1');
  assert.equal(p.stage, undefined, 'the Development stage is not carried to a ticket');
  assert.equal(l.activeAdhoc(), undefined, 'it has a ticket now');
  const run = l.toRuns()[0]!;
  assert.equal(run.key, 'ABC-7');
  assert.equal(run.adhoc, undefined);
  // the pipeline then continues the SAME record
  const again = l.startRun('ABC-7', 'Do the ticket');
  assert.equal(again.id, 'adhoc-1');
  assert.equal(l.list().length, 1);
  assert.equal(l.promote('missing', { key: 'K-1', assignee: 'a' }), undefined);
});

test('startAdhoc is named after its chat, with the one stage; asking again keeps the start time', () => {
  const { l, clock } = make();
  const r = l.startAdhoc('adhoc-1', 'Ad-Hoc #3');
  assert.equal(r.title, 'Ad-Hoc #3');
  assert.equal(r.chat, 'Ad-Hoc #3');
  assert.equal(r.stage, 'Development');
  clock.now += 5000;
  const r2 = l.startAdhoc('adhoc-1', 'Ad-Hoc #3');
  assert.equal(r2.startedAt, T0);
  assert.equal(r2.updatedAt, T0 + 5000);
  assert.equal(l.toRuns()[0]!.adhoc, true);
});

test('dispatch / finish / respond lifecycle drives the run input', () => {
  const { l } = make();
  const id = l.dispatch('review', { repo: 'acme/widget-api', number: 7 }, 'Review #7');
  assert.equal(id, 'agent:review:acme/widget-api#7');
  assert.deepEqual(l.toRuns()[0]!.dispatch, { agent: 'review', number: 7 });
  l.finishDispatch(id, '3 comments drafted');
  const fin = l.toRuns()[0]!;
  assert.equal(fin.dispatch!.finished, true);
  assert.equal(l.get(id)!.result, '3 comments drafted');
  l.respond(id);
  assert.equal(l.toRuns()[0]!.dispatch!.responded, true);
  l.remove(id);
  assert.equal(l.list().length, 0);
  const k = l.dispatch('refine', { key: 'ABC-1' }, 'Refine');
  assert.equal(k, 'agent:refine:ABC-1');
  l.finishDispatch(k, 'boom', false);
  assert.equal(l.get(k)!.status, 'failed');
  assert.equal(l.get(k)!.finished, undefined);
});

test('prune: finished or answered records older than 24 h are dropped; running ones and fresh ones stay', () => {
  const { l, store, clock } = make();
  l.startRun('ABC-1', 'a');
  l.startRun('ABC-2', 'b');
  l.finishRun('ABC-2', true);
  const id = l.dispatch('review', { key: 'ABC-3' }, 'c');
  l.respond(id);
  clock.now += KEEP_FINISHED_MS - 1;
  assert.equal(l.toRuns().length, 3, 'just under 24 h');
  clock.now += 2;
  const keys = l.toRuns().map((r) => r.key);
  assert.deepEqual(keys, ['ABC-1'], 'running stays, finished and answered go');
  assert.equal(new WorkLedger(store, () => clock.now).list().length >= 1, true);
});

test('onChange fires on a change, a throwing listener never breaks the ledger, dispose stops it', () => {
  const { l } = make();
  let n = 0;
  l.onChange(() => {
    throw new Error('listener bug');
  });
  const d = l.onChange(() => n++);
  l.startRun('ABC-1', 'a');
  assert.equal(n, 1);
  d.dispose();
  l.startRun('ABC-2', 'b');
  assert.equal(n, 1);
});

test('FileLedgerStore roundtrips, a missing, corrupt or wrong-version file is an empty ledger, and a save never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-ledger-'));
  const store = new FileLedgerStore(dir);
  assert.deepEqual(store.load(), []);
  const l = new WorkLedger(store, () => T0);
  l.startRun('ABC-1', 'a');
  l.gate('ABC-1', 'decision', 'ok?');
  const again = new WorkLedger(new FileLedgerStore(dir), () => T0);
  assert.deepEqual(again.list(), l.list());
  fs.writeFileSync(path.join(dir, LEDGER_FILE), '{not json');
  assert.deepEqual(new FileLedgerStore(dir).load(), []);
  fs.writeFileSync(path.join(dir, LEDGER_FILE), JSON.stringify({ version: 2, records: [{ id: 'x' }] }));
  assert.deepEqual(new FileLedgerStore(dir).load(), [], 'a version it does not know');
  fs.writeFileSync(path.join(dir, LEDGER_FILE), JSON.stringify({ version: 1, records: 'nope' }));
  assert.deepEqual(new FileLedgerStore(dir).load(), []);
  const blocked = path.join(dir, 'a-file');
  fs.writeFileSync(blocked, 'x');
  assert.doesNotThrow(() => new FileLedgerStore(path.join(blocked, 'sub')).save([]));
});

// ---- tech debt T6: track ---------------------------------------------------------------------------------------------------------

test('T6 track: Running while the work runs, finished (ok) after, with the judge\'s result line', async () => {
  const { l } = make();
  let during: string | undefined;
  const out = await l.track('refine', { key: 'ABC-1' }, 'Refine ABC-1', async () => {
    during = l.get('agent:refine:ABC-1')?.status;
    return 42;
  }, (n) => ({ ok: n === 42, result: 'got 42' }));
  assert.equal(out, 42);
  assert.equal(during, 'running');
  const r = l.get('agent:refine:ABC-1')!;
  assert.equal(r.status, 'done');
  assert.equal(r.finished, true);
  assert.equal(r.result, 'got 42');
});

test('T6 track: a judge that says not-ok marks it failed; the default judge says ok', async () => {
  const { l } = make();
  await l.track('check', { key: 'ABC-2' }, 'Check', async () => 'bad', () => ({ ok: false, result: 'nothing found' }));
  assert.equal(l.get('agent:check:ABC-2')!.status, 'failed');
  assert.equal(l.get('agent:check:ABC-2')!.result, 'nothing found');
  await l.track('check', { key: 'ABC-3' }, 'Check', async () => 'fine');
  assert.equal(l.get('agent:check:ABC-3')!.status, 'done');
});

test('T6 track: a throw marks it failed with the message and is rethrown', async () => {
  const { l } = make();
  await assert.rejects(
    l.track('write', { key: 'ABC-4' }, 'Write', async () => {
      throw new Error('model said no');
    }),
    /model said no/,
  );
  const r = l.get('agent:write:ABC-4')!;
  assert.equal(r.status, 'failed');
  assert.equal(r.result, 'model said no');
});

test('T6 track: a second track on a Running record neither restarts nor finishes it', async () => {
  const { l, clock } = make();
  const id = l.dispatch('review', { repo: 'acme/widget-api', number: 7 }, 'Review #7'); // the cockpit button recorded it first
  clock.now += 9000;
  const out = await l.track('review', { repo: 'acme/widget-api', number: 7 }, 'Review #7 again', async () => 'x');
  assert.equal(out, 'x');
  const r = l.get(id)!;
  assert.equal(r.status, 'running', 'the command underneath did not finish the outer record');
  assert.equal(r.startedAt, T0, 'not restarted');
  assert.equal(r.title, 'Review #7');
  assert.equal(r.finished, undefined);
});

test('T6 track: a second track after the first FINISHED starts a fresh run', async () => {
  const { l, clock } = make();
  await l.track('review', { key: 'ABC-5' }, 'Review', async () => 1);
  clock.now += 1000;
  await l.track('review', { key: 'ABC-5' }, 'Review', async () => {
    assert.equal(l.get('agent:review:ABC-5')!.status, 'running');
    return 2;
  });
  assert.equal(l.get('agent:review:ABC-5')!.status, 'done');
});

test('/M4: several pipeline runs at once each have their own row, stage and gate: a decision on one bumps THAT row to Needs you and no other', () => {
  const { l } = make();
  l.startRun('ABC-1', 'one');
  l.startRun('ABC-2', 'two');
  l.startRun('ABC-3', 'three');
  l.noteLine('ABC-1', '[jobs-devagent] pipeline committed abc123');
  l.noteLine('ABC-2', '3 tests passed');
  l.gate('ABC-2', 'decision', 'J.O.B.S: commit 2 file(s) to feature/ABC-2?');
  const by = (k: string) => l.list().find((r) => r.key === k)!;
  assert.deepEqual(['running', 'waiting', 'running'], [by('ABC-1').status, by('ABC-2').status, by('ABC-3').status]);
  assert.equal(by('ABC-2').gate, 'decision');
  assert.equal(by('ABC-1').gate, undefined);
  assert.notEqual(by('ABC-1').stage, by('ABC-2').stage, 'each row has its own stage bar');
  // A second decision on the first run does not release the second's gate.
  l.gate('ABC-1', 'decision', 'push?');
  l.clearGate('ABC-1');
  assert.equal(by('ABC-2').status, 'waiting');
  l.clearGate('ABC-2');
  assert.deepEqual(['running', 'running', 'running'], [by('ABC-1').status, by('ABC-2').status, by('ABC-3').status]);
  // Finishing one leaves the others running.
  l.finishRun('ABC-3', true);
  assert.deepEqual(['running', 'running', 'done'], [by('ABC-1').status, by('ABC-2').status, by('ABC-3').status]);
});

test('A run that stopped for the person (a diverged branch, a patch that does not apply) is Needs you with the reason; starting it again clears that', () => {
  const { l } = make();
  l.startRun('ABC-1', 'one');
  l.needsYou('ABC-1', 'ABC-1 and origin/ABC-1 have diverged: a.txt');
  const r = () => l.list().find((x) => x.key === 'ABC-1')!;
  assert.equal(r().status, 'waiting');
  assert.equal(r().gate, 'hitl');
  assert.match(r().gateText ?? '', /diverged: a\.txt/);
  l.needsYou('ZZZ-9', 'unknown ticket is ignored');
  l.startRun('ABC-1', 'one');
  assert.equal(r().status, 'running');
  assert.equal(r().gate, undefined);
  assert.equal(r().gateText, undefined);
});

test('A promoted ticket\'s work moves into its first worktree once: pending until marked, never for an ordinary run, and the mark survives a restart', () => {
  const { l, store } = make();
  l.startAdhoc('chat-1', 'Ad-Hoc #1');
  l.promote('chat-1', { key: 'ABC-9', assignee: 'me' });
  assert.equal(l.promotionPending('ABC-9'), true);
  assert.equal(l.promotionPending('ABC-1'), false, 'no record');
  l.startRun('ABC-1', 'ordinary');
  assert.equal(l.promotionPending('ABC-1'), false, 'an ordinary run is not a promotion');
  l.markTransferred('ABC-9');
  assert.equal(l.promotionPending('ABC-9'), false);
  assert.equal(new WorkLedger(store, () => T0).promotionPending('ABC-9'), false, 'kept in the store');
  assert.equal(l.has('chat-1'), true);
  assert.equal(l.has('chat-2'), false);
});

// C1 M4 (Q decision 5): a revise returns the pill to Developing; nothing else moves the bar back.
test('a revise event resets the stage to Development (pill Developing), a plan revise to Planning; a stray earlier trace line still cannot move it back', () => {
  const { l } = make();
  l.startRun('ABC-1', 'Do it');
  l.noteLine('ABC-1', '[jobs-devagent] docs: quote ready');
  assert.equal(l.get('run:ABC-1')!.stage, 'Documentation');
  l.noteLine('ABC-1', 'the writer proposed edits');
  assert.equal(l.get('run:ABC-1')!.stage, 'Documentation', 'a stray earlier line: never back');
  l.noteLine('ABC-1', '[jobs-devagent] pipeline sent back for a revision');
  assert.equal(l.get('run:ABC-1')!.stage, 'Development');
  assert.equal(stagePill(l.get('run:ABC-1')!.stage), 'Developing');
  l.noteLine('ABC-1', 'pipeline typecheck ok');
  assert.equal(l.get('run:ABC-1')!.stage, 'Checks', 'and the bar goes forward again from there');
  l.noteLine('ABC-1', '[jobs-devagent] pipeline commit sent back for a revision');
  assert.equal(l.get('run:ABC-1')!.stage, 'Development', 'the commit question\'s revise too');
});

test('only the exact revise lines reset: a line that merely mentions a revision does not', () => {
  assert.equal(isReviseReset('[jobs-devagent] pipeline sent back for a revision'), true);
  assert.equal(isReviseReset('[jobs-devagent] pipeline commit sent back for a revision'), true);
  assert.equal(isReviseReset('the reviewer sent back for a revision'), false);
  assert.equal(isReviseReset('[jobs-devagent] docs: sent back for a revision (no model request)'), false);
  assert.equal(advance('Commit & Push', 'Development'), 'Commit & Push');
  assert.equal(advance('Commit & Push', 'Development', true), 'Development');
  assert.equal(isReviseReset('[jobs-devagent] pipeline plan sent back for a revision'), true);
  assert.equal(reviseResetStage('[jobs-devagent] pipeline plan sent back for a revision'), 'Planning');
  assert.equal(reviseResetStage('[jobs-devagent] pipeline sent back for a revision'), 'Development');
});

test('the session still traces the exact lines the ledger resets on', () => {
  const src = readFileSync(join(__dirname, '..', 'devagent', 'pipeline', 'session.ts'), 'utf8');
  assert.ok(src.includes("'[jobs-devagent] pipeline sent back for a revision'"));
  assert.ok(src.includes("'[jobs-devagent] pipeline commit sent back for a revision'"));
});

test('respondMatching: a queue row (PR or ticket key) clears the agent records it stands for, with or without the host in the repo', () => {
  const { l } = make();
  const a = l.dispatch('review', { repo: 'ghe.example.test/acme/api', number: 189 }, 'x');
  const b = l.dispatch('review', { repo: 'acme/api', number: 189 }, 'x');
  const c = l.dispatch('review', { key: 'ABC-1' }, 'ABC-1');
  const other = l.dispatch('review', { repo: 'acme/web', number: 189 }, 'y');
  const check = l.dispatch('check', { repo: 'acme/api', number: 189 }, 'z');
  for (const id of [a, b, c, other, check]) l.finishDispatch(id, 'done');
  assert.equal(l.respondMatching({ repo: 'ghe.example.test/acme/api', number: 189 }, 'review'), 2);
  assert.equal(l.get(a)!.responded, true);
  assert.equal(l.get(b)!.responded, true);
  assert.equal(l.get(other)!.responded, undefined, 'another repo with the same number stays');
  assert.equal(l.get(check)!.responded, undefined, 'another agent kind stays when one is named');
  assert.equal(l.respondMatching({ key: 'abc-1' }), 1);
  assert.equal(l.get(c)!.responded, true);
  assert.equal(l.respondMatching({ key: 'ABC-1' }), 0, 'already answered: nothing more');
  assert.equal(l.respondMatching({ repo: 'acme/api', number: 189 }), 1, 'no kind: every agent on the PR');
  assert.equal(l.toRuns().filter((r) => r.dispatch && !r.dispatch.responded).length, 1);
});

test('Caveat 9: ad-hoc work that waits on the person is Needs you with its question; working again, it is back under Running', async () => {
  const { buildQueue } = await import('../queue/states.js');
  const { l } = make();
  l.startAdhoc('chat-a', 'Ad-Hoc #4');
  const stateOf = () => buildQueue({ now: T0, me: { jira: 'me' }, runs: l.toRuns() }).items[0]!;
  assert.deepEqual([stateOf().group, stateOf().state], ['running', 'Ongoing']);
  assert.equal(l.adhocWait('chat-a', 'decision', 'Keep the old API or drop it?'), true);
  assert.equal(stateOf().group, 'needs-you');
  assert.equal(stateOf().stateId, 'needs-decision');
  assert.equal(l.get('chat-a')!.gateText, 'Keep the old API or drop it?');
  assert.equal(l.adhocWait('chat-a', 'validation', 'Check the generated config'), true);
  assert.equal(stateOf().stateId, 'needs-hitl');
  assert.equal(l.adhocResume('chat-a'), true);
  assert.deepEqual([stateOf().group, stateOf().state], ['running', 'Ongoing']);
  assert.equal(l.adhocResume('chat-a'), false, 'not waiting: nothing to resume');
  l.startRun('ABC-1', 'x');
  assert.equal(l.adhocWait('run:ABC-1', 'decision', 'q'), false, 'only ad-hoc work');
});

test('Ad-hoc work is put away (closed, or its chat archived) and leaves Running; promoted work and runs are never closed here', async () => {
  const { buildQueue } = await import('../queue/states.js');
  const { l } = make();
  l.startAdhoc('chat-a', 'Ad-Hoc #4');
  assert.equal(l.closeAdhoc('chat-a', 'its chat was archived without a promotion to a ticket'), true);
  assert.equal(buildQueue({ now: T0, me: { jira: 'me' }, runs: l.toRuns() }).items.length, 0);
  assert.match(l.get('chat-a')!.log ?? '', /closed: its chat was archived/);
  assert.equal(l.closeAdhoc('chat-a', 'x'), false, 'already closed');
  l.startAdhoc('chat-a', 'Ad-Hoc #4');
  assert.equal(buildQueue({ now: T0, me: { jira: 'me' }, runs: l.toRuns() }).items[0]!.group, 'running', 'used again: back under Running');
  l.promote('chat-a', { key: 'ABC-1', assignee: 'me' });
  assert.equal(l.closeAdhoc('chat-a', 'x'), false, 'a promotion is a ticket now');
});

import { clipLine } from './ledger.js';

test('The ticket\'s review moves forward through its steps; a long result is cut at a word, never mid-word', () => {
  const { l } = make();
  l.dispatch('review', { key: 'ABC-1' }, 'ABC-1: 5 pull requests');
  assert.ok(l.openReview('abc-1'));
  l.noteReviewStep('ABC-1', 2, 'read r1#1');
  l.noteReviewStep('ABC-1', 1);
  assert.equal(l.get('agent:review:ABC-1')!.reviewStep, 2, 'never back');
  assert.match(l.get('agent:review:ABC-1')!.log ?? '', /read r1#1/);
  l.respond('agent:review:ABC-1');
  assert.equal(l.openReview('ABC-1'), undefined, 'answered: no open review');
  assert.equal(clipLine('The review of 5 pull requests runs. Post each pull request yourself.', 40), 'The review of 5 pull requests runs…');
  assert.equal(clipLine('short', 40), 'short');
});

test('A review in its chat stays Running until its verdict is out, then it is ready (Needs you)', () => {
  const { l } = make();
  const id = l.dispatch('review', { key: 'ABC-1' }, 'ABC-1: 5 pull requests');
  l.noteReviewStep('ABC-1', 0, 'reviewing 5 pull requests in the chat Review - ABC-1');
  l.noteReviewStep('ABC-1', 2, 'read r1#1');
  assert.equal(l.get(id)!.status, 'running');
  assert.notEqual(l.get(id)!.finished, true);
  l.noteReviewStep('ABC-1', 3, 'verdict on 3 of 3 criteria');
  assert.equal(l.get(id)!.status, 'running', 'the verdict call is step 3 (Verdict): it does not end the review');
  l.noteReviewStep('ABC-1', 4, '[jobs-review] review complete', 'The verdict is ready in the chat Review - ABC-1.'); // the deep review's `done`
  assert.equal(l.get(id)!.status, 'done');
  assert.equal(l.get(id)!.finished, true);
  assert.match(l.get(id)!.result ?? '', /verdict is ready in the chat Review - ABC-1/);
  assert.ok(l.openReview('ABC-1'), 'still open until every PR is posted');
});

import { buildSteps } from '../devagent/pipeline/steps.js';

test('A takeover run starts with Checkout & Pull; its setup lines stay there until "step research"; the bar never goes back to it', () => {
  const none = { planning: false, validation: false, docs: false, commitPush: false, pr: false } as unknown as Parameters<typeof buildSteps>[0];
  assert.deepEqual(buildSteps(none, { takeover: true }).slice(0, 2).map((s) => s.label), ['Checkout & Pull', 'Research']);
  assert.equal(buildSteps(none)[0]!.label, 'Research', 'any other run keeps its nine');
  assert.equal(parseStage('[jobs-devagent] step checkout-pull'), 'Checkout & Pull');
  assert.equal(advance('Research', 'Checkout & Pull'), 'Research', 'never back');
  assert.equal(advance('Checkout & Pull', 'Research'), 'Research');
  const { l } = make();
  const id = l.startRun('ABC-1', 't').id;
  l.noteLine('ABC-1', '[jobs-devagent] step checkout-pull');
  assert.equal(l.get(id)!.stage, 'Checkout & Pull');
  l.noteLine('ABC-1', '[jobs-devagent] setup: takeover: continuing feature/ABC-1-x from origin');
  l.noteLine('ABC-1', '[jobs-devagent] setup: created the worktree on feature/ABC-1-x from origin/feature/ABC-1-x');
  assert.equal(l.get(id)!.stage, 'Checkout & Pull', 'setup lines belong to Checkout & Pull');
  l.noteLine('ABC-1', '[jobs-devagent] step research');
  assert.equal(l.get(id)!.stage, 'Research');
});

import { reviewInProgress } from './ledger.js';

test('A review running in its chat (heard from lately) is only switched to, never sent again; a ready, failed or stale one is dispatched', () => {
  const now = T0 + 10 * 3_600_000;
  assert.equal(reviewInProgress({ status: 'running', updatedAt: now - 60_000 }, now), true);
  assert.equal(reviewInProgress({ status: 'done', updatedAt: now - 60_000 }, now), false);
  assert.equal(reviewInProgress({ status: 'failed', updatedAt: now - 60_000 }, now), false);
  assert.equal(reviewInProgress({ status: 'running', updatedAt: now - 3 * 3_600_000 }, now), false, 'stale: the chat is gone');
});

test('An open PR of the ticket syncs a failed or quiet run to delivered, once; a live run is left alone', () => {
  const { l, clock } = make();
  l.startRun('ABC-9', 'Decouple');
  l.noteLine('ABC-9', '[jobs-devagent] step development');
  assert.equal(l.deliveredOutside('ABC-9', { repo: 'acme/api', number: 196 }), false, 'a live run is not touched');
  l.finishRun('ABC-9', false);
  assert.equal(l.deliveredOutside('ABC-9', { repo: 'acme/api', number: 196 }), true);
  const r = l.get('run:ABC-9')!;
  assert.equal(r.status, 'done');
  assert.equal(r.stage, 'PR');
  assert.match(r.log ?? '', /acme\/api#196 is open for ABC-9/);
  assert.equal(l.deliveredOutside('ABC-9', { repo: 'acme/api', number: 196 }), false, 'once');
  // a run that went quiet (no line for over two hours) is synced too
  l.startRun('ABC-10', 'Other');
  clock.now += 3 * 3_600_000;
  assert.equal(l.deliveredOutside('ABC-10', { repo: 'acme/api', number: 197 }), true);
  assert.equal(l.deliveredOutside('ABC-11', { repo: 'acme/api', number: 198 }), false, 'no run, nothing to sync');
});

test('A stopped run is waiting on the person at its stage; resuming puts it back to running; an open PR settles it', () => {
  const { l } = make();
  l.startRun('ABC-9', 'Decouple');
  l.noteLine('ABC-9', '[jobs-devagent] step development');
  l.stopped('ABC-9', 'The model proposed no edits. Nothing was changed.');
  let r = l.get('run:ABC-9')!;
  assert.deepEqual([r.status, r.gate, r.stage], ['waiting', 'stopped', 'Development']);
  assert.match(r.log ?? '', /stopped at Development, waiting for you: The model proposed no edits/);
  assert.equal(l.toRuns().find((x) => x.key === 'ABC-9')!.gate, 'stopped');
  l.startRun('ABC-9', 'Decouple');
  r = l.get('run:ABC-9')!;
  assert.equal(r.status, 'running');
  assert.equal(r.gate, undefined);
  l.stopped('ABC-9', 'checks failed');
  assert.equal(l.deliveredOutside('ABC-9', { repo: 'acme/api', number: 196 }), true, 'finished by hand: the PR settles a stopped run');
});

test('A ticket\'s review is settled once every PR carries my review from after it started and none needs one again', () => {
  const { l, clock } = make();
  l.dispatch('review', { key: 'ABC-9' }, 'ABC-9: 2 pull requests');
  const started = clock.now;
  assert.equal(l.reviewSettled('ABC-9', [{ reviewedAt: started + 10, needsReview: false }, { needsReview: true }]), false, 'one still needs a review');
  assert.equal(l.reviewSettled('ABC-9', [{ reviewedAt: started - 10, needsReview: false }, { reviewedAt: started + 10, needsReview: false }]), false, 'a review from before it started is not its verdict');
  assert.equal(l.reviewSettled('ABC-9', []), false);
  assert.equal(l.reviewSettled('ABC-9', [{ reviewedAt: started + 10, needsReview: false }, { reviewedAt: started + 20, needsReview: false }]), true);
  const r = l.get('agent:review:ABC-9')!;
  assert.deepEqual([r.status, r.finished, r.responded, r.result], ['done', true, true, 'all 2 pull requests reviewed']);
  assert.equal(l.toRuns().some((x) => x.key === 'ABC-9' && x.status === 'running'), false);
  assert.equal(l.reviewSettled('ABC-9', [{ reviewedAt: started + 10, needsReview: false }]), false, 'once');
});

test('A promotion held for the person: Needs you at Commit & Push with what Resume needs; Resume runs it; Don\'t start leaves it done', async () => {
  const { PROMOTED_GATE } = await import('./ledger.js');
  const l = new WorkLedger(new MemoryLedgerStore(), () => 1000);
  l.startAdhoc('chat-a', 'Debug Menu');
  l.promote('chat-a', { key: 'ABC-21', assignee: 'me' });
  const p = { repo: 'host/o/app', branch: 'feature/x', base: 'main', title: 'Debug menu', dir: '/ws/app' };
  assert.equal(l.holdPromotion('ABC-21', p), true);
  const held = l.get('chat-a')!;
  assert.deepEqual([held.status, held.gate, held.stage], ['waiting', PROMOTED_GATE, 'Commit & Push']);
  assert.match(held.gateText!, /Resume runs its checks and documentation, then pushes it and opens its draft pull request; Don't start leaves ABC-21 as it is/);
  assert.deepEqual(l.promotionOf('ABC-21'), p);
  assert.equal(l.toRuns().find((r) => r.key === 'ABC-21')?.status, 'waiting');
  l.startPromotion('ABC-21');
  assert.deepEqual([l.get('chat-a')!.status, l.get('chat-a')!.gate, l.get('chat-a')!.stage], ['running', undefined, 'Commit & Push']);
  l.noteLine('ABC-21', '[jobs-adhoc] Opening the pull request');
  assert.equal(l.get('chat-a')!.stage, 'PR', 'the run\'s own progress moves the bar');
  l.logRun('ABC-21', '[jobs-jira] ABC-21 moved to In Progress');
  assert.equal(l.get('chat-a')!.stage, 'PR', 'a Jira line never moves it');
  assert.equal(l.leavePromotion('ABC-21'), false, 'a running promotion is not "left"');

  const l2 = new WorkLedger(new MemoryLedgerStore(), () => 1000);
  l2.startAdhoc('chat-b', 'Spike');
  l2.promote('chat-b', { key: 'ABC-22', assignee: 'me' });
  l2.holdPromotion('ABC-22', { ...p, title: 'Spike' });
  assert.equal(l2.leavePromotion('ABC-22'), true);
  const left = l2.get('chat-b')!;
  assert.deepEqual([left.status, left.gate, left.promotion, left.result], ['done', undefined, undefined, 'ABC-22 was left as created: not started']);
});

test('A chat run on a PR ends from the STORED record (a reload empties the window\'s memory): a new head, the PR gone, or (fix) pipelines that no longer fail', () => {
  const store = new MemoryLedgerStore();
  const first = new WorkLedger(store, () => 1000);
  first.dispatch('fix', { repo: 'host/o/app', number: 8 }, 'fix it', { head: 'aaa' });
  first.dispatch('address', { repo: 'host/o/app', number: 9 }, 'comments', { head: 'bbb' });
  first.dispatch('address', { repo: 'host/o/app', number: 10 }, 'plan being drafted');
  const l = new WorkLedger(store, () => 2000); // the window reloaded
  const row = (number: number, headSha: string, ci = 'failing') => ({ repo: 'o/app', number, headSha, ci });
  assert.deepEqual(l.chatRunsOver([row(8, 'aaa'), row(9, 'bbb', 'passing'), row(10, 'ccc')]), [], 'same head, still failing; a plan being drafted is not a chat run');
  assert.deepEqual(l.chatRunsOver([row(8, 'new'), row(9, 'bbb')]).map((o) => [o.agent, o.number, o.why]), [['fix', 8, 'New commits reached the pull request.']]);
  assert.deepEqual(l.chatRunsOver([row(8, 'aaa', 'passing'), row(9, 'bbb')]).map((o) => o.why), ['Its pipelines no longer fail.']);
  assert.deepEqual(l.chatRunsOver([row(8, 'aaa', 'pending'), row(9, 'bbb')]).map((o) => o.why), ['Its pipelines are running again.']);
  assert.deepEqual(l.chatRunsOver([row(8, 'aaa')]).map((o) => [o.agent, o.why]), [['address', 'The pull request is no longer listed.']]);
  // A fix dispatched before the head was stored (the field case): it ends once its pipelines no longer fail.
  const old = new WorkLedger(new MemoryLedgerStore(), () => 1000);
  old.dispatch('fix', { repo: 'host/o/app', number: 308 }, 'old');
  assert.deepEqual(old.chatRunsOver([row(308, 'whatever', 'failing')]), []);
  assert.deepEqual(old.chatRunsOver([row(308, 'whatever', 'passing')]).map((o) => o.number), [308]);
});

test('A promoted record with no stage (promoted before promotions had one) is settled by its open PR at once; a held promotion is not', () => {
  const l = new WorkLedger(new MemoryLedgerStore(), () => 1000);
  l.startAdhoc('chat-a', 'Debug Menu');
  l.promote('chat-a', { key: 'ABC-21', assignee: 'me' });
  assert.equal(l.deliveredOutside('ABC-21', { repo: 'o/app', number: 8 }), true);
  assert.deepEqual([l.get('chat-a')!.status, l.get('chat-a')!.stage], ['done', 'PR']);
  const h = new WorkLedger(new MemoryLedgerStore(), () => 1000);
  h.startAdhoc('chat-b', 'Spike');
  h.promote('chat-b', { key: 'ABC-22', assignee: 'me' });
  h.holdPromotion('ABC-22', { repo: 'o/app', branch: 'b', base: 'main', title: 't' });
  assert.equal(h.deliveredOutside('ABC-22', { repo: 'o/app', number: 9 }), false);
});

test('An address run keeps the head it started from and whether the person took it over, through a reload; the queue shows it Running, "With you"', async () => {
  const { l, store, clock } = make();
  l.dispatch('address', { repo: 'h/acme/app', number: 7 }, '[ABC-7] x', { head: 'abc123', withYou: true });
  const again = new WorkLedger(store, () => clock.now);
  const rec = again.list().find((r) => r.agent === 'address')!;
  assert.deepEqual([rec.head, rec.withYou, rec.status], ['abc123', true, 'running']);
  const { buildQueue } = await import('../queue/states.js');
  const item = buildQueue({ now: clock.now, me: { github: 'alice-dev' }, runs: again.toRuns() }).items.find((i) => i.kind === 'agent')!;
  assert.deepEqual([item.group, item.state], ['running', 'With you']);
  assert.match(item.reason, /you took it over in its chat: you and the agent are addressing it there/);
  l.dispatch('address', { repo: 'h/acme/app', number: 8 }, 'y', { head: 'def' });
  const plain = buildQueue({ now: clock.now, me: { github: 'alice-dev' }, runs: l.toRuns() }).items.find((i) => i.ref.number === 8)!;
  assert.equal(plain.state, 'Addressing', 'an approved plan running in the background is still "Addressing"');
});

test('N3: a finished run with open steps is kept, then pruned after 30 days with an Activity line; it never vanishes silently', () => {
  const store = new MemoryLedgerStore();
  const clock = { now: T0 };
  const lines: string[] = [];
  const l = new WorkLedger(store, () => clock.now, { onPruned: (line) => lines.push(line) });
  assert.equal(KEEP_OPEN_STEPS_MS, 30 * 24 * 3_600_000);
  l.startRun('ABC-1', 'a');
  l.patchRun('ABC-1', { steps: [{ id: 'development', label: 'Development' }, { id: 'pr', label: 'PR' }] as never, progress: [{ step: 'development', phases: [{ id: 'w', label: 'Write', status: 'failed' }] }] as never });
  l.finishRun('ABC-1', true);
  l.startRun('ABC-2', 'b');
  l.finishRun('ABC-2', true);
  clock.now += KEEP_FINISHED_MS + 1;
  assert.deepEqual(l.toRuns().map((r) => r.key), ['ABC-1'], 'a day on: the clean one goes, the one with open steps waits for the person');
  assert.deepEqual(lines, [], 'nothing was pruned silently or noisily yet');
  clock.now += KEEP_OPEN_STEPS_MS - KEEP_FINISHED_MS - 1000;
  assert.deepEqual(l.toRuns().map((r) => r.key), ['ABC-1'], 'just under 30 days');
  clock.now += 2000;
  assert.deepEqual(l.toRuns().map((r) => r.key), [], 'after 30 days it is pruned');
  assert.equal(lines.length, 1, lines.join(' | '));
  assert.match(lines[0]!, /ABC-1/);
  assert.match(lines[0]!, /Development/, 'it names the steps that were still open');
  assert.match(lines[0]!, /30 days/);
});

test('M4a: a review call is a row on its step, a move to a later step is one trail move, the same step adds none', () => {
  const { l } = make();
  const id = l.dispatch('review', { key: 'ABC-1' }, 'ABC-1: 2 pull requests');
  l.noteReviewStep('ABC-1', 0, '[jobs-review] reviewing 2 pull requests');
  l.noteReviewStep('ABC-1', 2, 'read r1#1');
  l.noteReviewStep('ABC-1', 2, 'read r1#2');
  l.noteReviewStep('ABC-1', 1);
  const r = l.get(id)!;
  assert.deepEqual(r.progress?.map((p) => [p.step, p.phases.map((x) => x.label)]), [['review-0', ['reviewing 2 pull requests']], ['review-2', ['read r1#1', 'read r1#2']]], 'a call with no line and no move adds nothing');
  assert.deepEqual(r.trail?.map((m) => `${m.from}>${m.to}${m.back ? ' back' : ''}`), ['Description & criteria>Code, quality, intent, edge cases']);
});

// The order production runs: the review reads the description, finds, gives its verdict (the chat's `jobsMarkCriteria`, step 3), and only then validates and posts.
test('M4-fix: a review in production order: read, findings, verdict, then validate & post; only `done` and a posted PR reach the last step and end it', () => {
  const { l } = make();
  const id = l.dispatch('review', { key: 'ABC-7' }, 'ABC-7: 1 pull request');
  l.noteReviewStep('ABC-7', 0, '[jobs-review] reviewing 1 pull request');
  l.noteReviewStep('ABC-7', 1, 'read the description and the acceptance criteria');
  l.noteReviewStep('ABC-7', 2, 'read r1#1 (diff and checkout)');
  l.noteReviewStep('ABC-7', 3, 'verdict on 2 of 2 criteria');
  const r = l.get(id)!;
  assert.equal(r.status, 'running', 'the verdict call does not end the review');
  assert.equal(r.reviewStep, 3);
  assert.deepEqual(r.progress!.map((p) => [p.step, p.phases.length]), [['review-0', 1], ['review-1', 1], ['review-2', 1], ['review-3', 1]], 'exactly one row per call, the verdict on the Verdict chip');
  l.noteReviewStep('ABC-7', 4, '[jobs-review] review complete', 'ready');
  assert.equal(l.get(id)!.status, 'done');
  assert.equal(l.get(id)!.progress!.find((p) => p.step === 'review-4')!.phases.length, 1);
});

test('M4-fix: a touch-up that needs no commit ends after the reply window, as done, with the reason; a new head still ends it first', () => {
  const { l, clock } = make();
  const id = l.dispatch('touchup', { repo: 'org/app', number: 5 }, 'touch', { head: 'h1', branch: 'feature/t' });
  const same = [{ repo: 'org/app', number: 5, headSha: 'h1' }];
  clock.now += 2 * 3_600_000 - 1;
  assert.deepEqual(l.chatRunsOver(same), [], 'inside the window: still touching up');
  clock.now += 1;
  const over = l.chatRunsOver(same);
  assert.deepEqual(over.map((o) => [o.id, o.agent, o.why]), [[id, 'touchup', 'Ended: no new commit within 2 h.']]);
  l.finishDispatch(id, over[0]!.why, true);
  assert.equal(l.get(id)!.status, 'done');
  assert.match(l.get(id)!.result ?? '', /no new commit within 2 h/);
  const fix = l.dispatch('fix', { repo: 'org/app', number: 6 }, 'fix', { head: 'h1' });
  clock.now += 10 * 3_600_000;
  assert.deepEqual(l.chatRunsOver([{ repo: 'org/app', number: 6, headSha: 'h1', ci: 'failing' }]).filter((o) => o.id === fix), [], 'only a touch-up has the time cap');
});

test('A closed ticket settles its stopped run and finished agents; a working run is left alone', () => {
  const { l, clock } = make();
  l.startRun('ABC-9', 'Decouple');
  l.noteLine('ABC-9', '[jobs-devagent] step planning');
  l.stopped('ABC-9', 'Its run was no longer going in this window');
  const agent = l.dispatch('address', { key: 'ABC-9', repo: 'acme/api', number: 196 }, 'ABC-9: comments');
  l.finishDispatch(agent, 'replied');
  l.startRun('ABC-10', 'Working');
  assert.deepEqual(l.closedOutside('ABC-9', 'Resolved').sort(), [agent, 'run:ABC-9'].sort());
  assert.equal(l.toRuns().filter((r) => r.key === 'ABC-9').every((r) => r.status === 'done' && !r.gate && !r.unconfirmed?.length && (!r.dispatch || r.dispatch.responded)), true);
  assert.match(l.get('run:ABC-9')!.log ?? '', /ABC-9 is Resolved on the board/);
  assert.deepEqual(l.closedOutside('ABC-9', 'Resolved'), [], 'once');
  assert.deepEqual(l.closedOutside('ABC-10', 'Done'), [], 'a run still working is left alone');
  clock.now += 3 * 3_600_000;
  assert.deepEqual(l.closedOutside('ABC-10', 'Done'), ['run:ABC-10'], 'until it has gone quiet');
});

test('The run\'s own pull request (from its worktree\'s branch) is not "delivered outside the run"', () => {
  const { l } = make();
  l.startRun('ABC-30', 'ABC-30');
  l.patchRun('ABC-30', { worktrees: [{ repo: 'this repo', path: '/w/app-worktrees/feature-ABC-30-fix' }] });
  l.stopped('ABC-30', 'the criteria checker: 2 of 3 met');
  assert.equal(l.deliveredOutside('ABC-30', { repo: 'o/app', number: 5, headRef: 'feature/ABC-30-fix' }), false);
  assert.equal(l.list().find((r) => r.key === 'ABC-30')!.gate, 'stopped', 'its stop stays the person\'s');
  assert.equal(l.deliveredOutside('ABC-30', { repo: 'o/app', number: 6, headRef: 'feature/ABC-30-other' }), true, 'another branch\'s PR still settles a stopped run');
});

test('A continued run keeps the steps the earlier run did (marked earlier) and its path, with one restart move', () => {
  const l = new WorkLedger(new MemoryLedgerStore(), () => T0);
  l.startRun('ABC-9', 'a');
  l.patchRun('ABC-9', { steps: [{ id: 'research', label: 'Research' }, { id: 'planning', label: 'Planning' }] as never });
  l.patchRun('ABC-9', { progress: [{ step: 'research', phases: [{ id: 'r', label: 'Read', status: 'done' }] }, { step: 'planning', phases: [{ id: 'p', label: 'Plan', status: 'done' }] }] as never });
  l.noteLine('ABC-9', '[jobs-devagent] step research');
  l.noteLine('ABC-9', '[jobs-devagent] step planning');
  const trailBefore = l.get('run:ABC-9')!.trail?.length ?? 0;
  assert.ok(trailBefore > 0);
  l.patchRun('ABC-9', { steps: [{ id: 'planning', label: 'Planning' }] as never });
  l.patchRun('ABC-9', { progress: [{ step: 'planning', phases: [{ id: 'p2', label: 'Plan again', status: 'running' }] }] as never });
  const r = l.get('run:ABC-9')!;
  assert.deepEqual(r.progress!.map((p) => [p.step, !!p.earlier]), [['research', true], ['planning', false]]);
  assert.equal(r.trail!.length, trailBefore + 1, 'the earlier path is kept');
  assert.equal(r.trail!.at(-1)!.restart, true);
});

test('An agent\'s question marks its item (by record, else the ticket\'s live run or agent) until it is answered; it survives a reload', () => {
  const { l, store } = make();
  l.startRun('ABC-7', 'Retry logic');
  const id = l.dispatch('refine', { key: 'ABC-8' }, 'Refine it');
  l.startAdhoc('chat-1', 'Ad-Hoc #1');
  assert.equal(l.askOpen({ key: 'ABC-7' }, 'g1', 'Ship behind a flag?'), 'run:ABC-7');
  assert.equal(l.askOpen({ key: 'abc-8' }, 'g2', 'Which scope?'), id, 'a dispatched agent of the ticket, any case');
  assert.equal(l.askOpen({ id: 'chat-1' }, 'g3', 'Rename it?'), 'chat-1');
  assert.equal(l.askOpen({ key: 'ABC-99' }, 'g4', 'x'), undefined, 'no record: nothing to mark');
  const runs = new WorkLedger(store, () => T0).toRuns();
  assert.deepEqual(runs.filter((r) => r.asking).map((r) => r.asking).sort(), ['Rename it?', 'Ship behind a flag?', 'Which scope?']);
  l.askClose('g1', 'chose Behind a flag via the cockpit');
  assert.equal(l.toRuns().find((r) => r.key === 'ABC-7')!.asking, undefined);
  assert.match(l.get('run:ABC-7')!.log ?? '', /\[jobs-ask\] waiting for your answer: Ship behind a flag\?[\s\S]*\[jobs-ask\] answered: chose Behind a flag via the cockpit/);
});

test('A question nobody can answer any more leaves its row: asked here and no longer pending, or asked in a window that is gone', () => {
  const { l } = make();
  l.startRun('ABC-7', 'Retry logic');
  l.startRun('ABC-8', 'Other');
  l.askOpen({ key: 'ABC-7' }, 'gme-1', 'Mine, still open?', 'me');
  l.askOpen({ key: 'ABC-7' }, 'gme-2', 'Mine, gone after a reload?', 'me');
  l.askOpen({ key: 'ABC-8' }, 'gold-1', 'Theirs, window gone?', 'old');
  l.askOpen({ key: 'ABC-8' }, 'glive-1', 'Theirs, window alive?', 'live');
  assert.equal(l.dropStaleAsks('me', (id) => id === 'gme-1', (owner) => owner === 'live'), 2);
  assert.deepEqual(l.toRuns().map((r) => r.asking), ['Mine, still open?', 'Theirs, window alive?']);
  assert.match(l.get('run:ABC-8')!.log ?? '', /a question was closed: the window that asked it was reloaded or closed/);
  assert.equal(l.dropStaleAsks('me', () => true, () => true), 0, 'nothing more to drop');
});

test('V08: Discard on a PR\'s Verdict card clears the ticket-level in-depth review too (Needs review, Review offered again); the ticket\'s record stays while another PR of the ticket holds a draft', () => {
  const { l } = make();
  const id = l.dispatch('review', { key: 'ABC-1' }, 'ABC-1: 2 pull requests');
  l.noteReviewStep('ABC-1', 4, '[jobs-review] review complete', 'The verdict is ready.');
  assert.ok(l.openReview('ABC-1'), 'Review ready: the ticket review is open');
  // another PR of the ticket still holds its draft: the ticket's record stays, so that PR stays visible
  assert.equal(l.respondOnDiscard({ repo: 'acme/api', number: 5 }, 'ABC-1', true), 0);
  assert.ok(l.openReview('ABC-1'), 'the other PR still has an undecided draft: the row stays');
  assert.equal(l.get(id)!.responded, undefined);
  // the only draft: Discard returns the row to Needs review (no open review: Review is offered again)
  assert.equal(l.respondOnDiscard({ repo: 'acme/api', number: 5 }, 'ABC-1', false), 1);
  assert.equal(l.openReview('ABC-1'), undefined);
  assert.equal(l.get(id)!.responded, true);
  // no ticket key (a PR with no ticket): only the PR-level records answer
  const p = l.dispatch('review', { repo: 'acme/api', number: 9 }, 'x');
  l.finishDispatch(p, 'done');
  assert.equal(l.respondOnDiscard({ repo: 'acme/api', number: 9 }, undefined, false), 1);
});
