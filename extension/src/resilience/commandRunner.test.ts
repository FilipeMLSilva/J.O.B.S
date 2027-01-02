//

import assert from 'node:assert/strict';
import { Pace } from '../pace/pace.js';
import { setPace } from '../pace/shared.js';
import { afterEach, beforeEach, test } from 'node:test';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { planFor, TIMED_OUT_CODE } from './commandPolicy.js';
import { resetReportedOnce, runWithPolicy } from './commandRunner.js';
import { setTunableSource, type TunableKey } from './tunables.js';
import type { ResilienceEvent } from './report.js';

// its own line to GitHub, without the quiet an earlier one left
const freshPace = (): void => setPace(new Pace({ rules: () => ({ atOnce: 9, perMinute: 999, writeGapMs: 0 }) }));
beforeEach(freshPace);
afterEach(() => {
  setPace(undefined);
  setTunableSource(undefined);
  resetReportedOnce();
});

const ok = { code: 0, stdout: 'fine', stderr: '' };
const fail = (stderr: string, code = 1) => ({ code, stdout: '', stderr });

function rig(results: { code: number; stdout: string; stderr: string }[]) {
  freshPace();
  const reports: ResilienceEvent[] = [];
  const waits: number[] = [];
  let calls = 0;
  const timeouts: (number | undefined)[] = [];
  const run = (command: string, args: string[]) =>
    runWithPolicy(
      command,
      args,
      async (t) => {
        timeouts.push(t);
        return results[Math.min(calls++, results.length - 1)]!;
      },
      { sink: { report: (e) => void reports.push(e) }, sleep: async (ms) => void waits.push(ms), random: () => 0.5 },
    );
  return { run, reports, waits, get calls() { return calls; }, timeouts };
}

test('r01 shape: a gh read that fails once with a 502 is repeated, works, and leaves a "recovered" report with the raw text', async () => {
  const r = rig([fail('HTTP 502: Bad Gateway (https://ghe.example.test/api/v3/repos/acme/widget-api/pulls)'), ok]);
  const out = await r.run('gh', ['pr', 'list', '--repo', 'ghe.example.test/acme/widget-api', '--head', 'feature/x']);
  assert.equal(out.code, 0);
  assert.equal(r.calls, 2);
  assert.equal(r.waits.length, 1);
  assert.equal(r.reports.length, 1);
  const rep = r.reports[0]!;
  assert.deepEqual([rep.kind, rep.outcome, rep.attempts, rep.subject, rep.via], ['gh_transient', 'recovered', 2, 'pr list', 'retry']);
  assert.match(rep.sample ?? '', /HTTP 502: Bad Gateway/);
});

test('a gh read that keeps failing is repeated a bounded number of times, then the error names the cause AND the next step, with a gave-up report', async () => {
  const r = rig([fail('HTTP 503: Service Unavailable')]);
  const out = await r.run('gh', ['repo', 'view', '--json', 'nameWithOwner']);
  assert.equal(r.calls, 3, 'retry.gh.attempts is 3 in all');
  assert.equal(r.waits.length, 2);
  assert.notEqual(out.code, 0);
  assert.match(out.stderr, /HTTP 503: Service Unavailable/);
  assert.match(out.stderr, /Next step: check the network \(VPN\)/);
  assert.match(out.stderr, /tried 3 times/);
  assert.deepEqual([r.reports[0]!.kind, r.reports[0]!.outcome, r.reports[0]!.attempts], ['gh_transient', 'gave-up', 3]);
});

test('the number of tries is a tunable read at call time', async () => {
  setTunableSource((k) => (k === ('retry.gh.attempts' satisfies TunableKey) ? 5 : undefined));
  const r = rig([fail('HTTP 502'), fail('HTTP 502'), fail('HTTP 502'), fail('HTTP 502'), ok]);
  assert.equal((await r.run('gh', ['pr', 'view', '7'])).code, 0);
  assert.equal(r.calls, 5);
});

test('pr create and pr edit are repeated (gh refuses a second PR for the same head); a review, a comment, an api write are never', async () => {
  const create = rig([fail('HTTP 502: Bad Gateway'), ok]);
  assert.equal((await create.run('gh', ['pr', 'create', '--repo', 'o/r', '--base', 'main', '--head', 'f', '--title', 't', '--body', 'b'])).code, 0);
  assert.equal(create.calls, 2);
  for (const args of [
    ['pr', 'review', '5', '--repo', 'o/r', '--comment', '--body', 'x'],
    ['pr', 'comment', '5', '--body', 'x'],
    ['issue', 'create', '--title', 't'],
    ['api', '--hostname', 'h', '-X', 'POST', 'repos/o/r/issues', '-f', 'title=t'],
    ['api', 'graphql', '-f', 'query=mutation { addComment }'],
  ]) {
    const r = rig([fail('HTTP 502: Bad Gateway')]);
    const out = await r.run('gh', args);
    assert.equal(r.calls, 1, `${args.slice(0, 2).join(' ')} must not be repeated`);
    assert.equal(out.stderr, 'HTTP 502: Bad Gateway', 'and its own words are left alone');
  }
  const read = rig([fail('HTTP 502'), ok]);
  assert.equal((await read.run('gh', ['api', '--hostname', 'h', 'repos/o/r/pulls'])).code, 0);
  assert.equal(read.calls, 2);
});

test('an error a repeat cannot fix is not repeated: not signed in, rate limit, not installed. Each says the next step and is reported once per process', async () => {
  const auth = rig([fail('HTTP 401: Requires authentication')]);
  const a1 = await auth.run('gh', ['pr', 'list']);
  assert.equal(auth.calls, 1);
  assert.match(a1.stderr, /gh auth login --hostname/);
  await auth.run('gh', ['pr', 'list']);
  assert.equal(auth.reports.length, 1, 'once per process, not once per call');

  const limited = rig([fail('HTTP 403: API rate limit exceeded for user ID 1.')]);
  const l = await limited.run('gh', ['pr', 'list']);
  assert.equal(limited.calls, 1);
  assert.match(l.stderr, /wait for the rate limit to reset/);

  const missing = rig([fail('gh is not installed (not on PATH and not in any usual install folder)', 127)]);
  const m = await missing.run('gh', ['pr', 'list']);
  assert.equal(missing.calls, 1);
  assert.match(m.stderr, /install the GitHub CLI/);
  assert.equal(missing.reports[0]!.outcome, 'gave-up');
});

test('a gh that hangs is stopped at the time limit (a tunable) and repeated once, not three times', async () => {
  const r = rig([fail('gh did not finish within 120 s and was stopped', TIMED_OUT_CODE)]);
  const out = await r.run('gh', ['pr', 'list']);
  assert.equal(r.calls, 2, 'a timeout is tried twice at most');
  assert.deepEqual(r.timeouts, [120_000, 120_000]);
  assert.match(out.stderr, /Next step: check the network and the host's status/);
  assert.match(out.stderr, /timeout\.gh\.ms/);
  setTunableSource((k) => (k === 'timeout.gh.ms' ? 30_000 : undefined));
  const again = rig([ok]);
  await again.run('gh', ['pr', 'list']);
  assert.deepEqual(again.timeouts, [30_000]);
});

test('git: a network failure on fetch/pull/push is repeated; a hook that prints "timed out" is not taken for a network failure', async () => {
  const fetch = rig([fail('fatal: unable to access \'https://h/o/r.git/\': Could not resolve host: h'), ok]);
  assert.equal((await fetch.run('git', ['fetch', 'origin', 'feature/x'])).code, 0);
  assert.equal(fetch.reports[0]!.kind, 'git_transient');
  assert.equal(fetch.reports[0]!.subject, 'fetch');

  const commit = rig([fail('husky - pre-commit hook exited with code 1\nTest suite timed out after 30s')]);
  const c = await commit.run('git', ['commit', '-m', 'ABC-1 x']);
  assert.equal(commit.calls, 1, 'a commit the hook rejected is never repeated');
  assert.equal(c.stderr, 'husky - pre-commit hook exited with code 1\nTest suite timed out after 30s');
  assert.equal(commit.reports.length, 0);

  const prePush = rig([fail('remote: pre-push hook declined: lint failed. connection timed out in test')]);
  await prePush.run('git', ['push', '-u', 'origin', 'feature/x']);
  assert.equal(prePush.calls, 1);

  const push = rig([fail('fatal: unable to access \'https://h/o/r.git/\': Failed to connect to h port 443: Connection timed out'), ok]);
  assert.equal((await push.run('git', ['push', '-u', 'origin', 'feature/x'])).code, 0);
  assert.equal(push.calls, 2);
});

test('git: a lock error means the command did not run, so ANY git verb is repeated', async () => {
  const r = rig([fail("fatal: Unable to create 'C:/repo/.git/index.lock': File exists."), ok]);
  assert.equal((await r.run('git', ['status', '--porcelain'])).code, 0);
  assert.equal(r.calls, 2);
  assert.equal(r.reports[0]!.outcome, 'recovered');
  const stuck = rig([fail("fatal: Unable to create 'C:/repo/.git/index.lock': File exists.")]);
  const out = await stuck.run('git', ['add', '-A']);
  assert.match(out.stderr, /another git process holds a lock/);
});

test('git: a hook that hangs is stopped, NOT repeated, and the report is a hook_timeout that names the tunable', async () => {
  const r = rig([fail('git did not finish within 1800 s and was stopped', TIMED_OUT_CODE)]);
  const out = await r.run('git', ['commit', '-m', 'ABC-1 x']);
  assert.equal(r.calls, 1);
  assert.deepEqual(r.timeouts, [1_800_000]);
  assert.match(out.stderr, /timeout\.git\.hookMs/);
  assert.equal(r.reports[0]!.kind, 'hook_timeout');
});

test('git: working-tree verbs get 30 minutes and are not repeated after it; reads keep 60 s; a local one does not blame the network', async () => {
  const long = [['worktree', 'add', 'd', '-b', 'b'], ['clone', 'u', 'd'], ['switch', 'x'], ['checkout', 'x'], ['merge', 'x'], ['commit', '-m', 'x'], ['push', 'origin', 'x'], ['fetch', 'origin'], ['pull']];
  for (const args of long) {
    const r = rig([fail('git did not finish and was stopped', TIMED_OUT_CODE)]);
    const out = await r.run('git', args);
    assert.deepEqual(r.timeouts, [1_800_000], `${args[0]} runs once with the long limit`);
    assert.equal(r.calls, 1);
    assert.match(out.stderr, /large repository|check the network/);
  }
  for (const args of [['status', '--porcelain'], ['worktree', 'list'], ['log', '-1']]) {
    const r = rig([fail('git did not finish and was stopped', TIMED_OUT_CODE)]);
    const out = await r.run('git', args);
    assert.equal(r.timeouts[0], 60_000, `${args.join(' ')} is a read`);
    assert.doesNotMatch(out.stderr, /network/);
  }
  const local = rig([fail('git did not finish and was stopped', TIMED_OUT_CODE)]);
  const said = (await local.run('git', ['switch', 'x'])).stderr;
  assert.match(said, /hooks or a large repository/);
  assert.doesNotMatch(said, /network/);
});

test('any other program (uvx, uv) runs once, with no limit and no report', async () => {
  const r = rig([fail('HTTP 502')]);
  const out = await r.run('uvx', ['mcp-atlassian']);
  assert.equal(r.calls, 1);
  assert.deepEqual(r.timeouts, [undefined]);
  assert.equal(out.stderr, 'HTTP 502');
  assert.equal(r.reports.length, 0);
  assert.equal(planFor('uvx', []), undefined);
});

test('NodeCommandRunner routes gh and git through the policy and leaves other programs alone', async () => {
  const calls: string[] = [];
  const results = [fail('HTTP 504: Gateway Timeout'), ok];
  class Probe extends NodeCommandRunner {
    protected override async runOnce(command: string, args: string[], _opts?: unknown, timeoutMs?: number) {
      calls.push(`${command} ${args[0]} t=${timeoutMs}`);
      return results[Math.min(calls.length - 1, results.length - 1)]!;
    }
  }
  const runner = new Probe();
  const prevSleep = (await import('./retry.js')).backoffMs;
  assert.ok(prevSleep);
  setTunableSource((k) => (k === 'retry.baseMs' ? 10 : k === 'retry.capMs' ? 100 : undefined));
  const out = await runner.run('gh', ['pr', 'list']);
  assert.equal(out.code, 0);
  assert.deepEqual(calls, ['gh pr t=120000', 'gh pr t=120000']);
  calls.length = 0;
  await runner.run('uvx', ['x']);
  assert.deepEqual(calls, ['uvx x t=undefined']);
});
