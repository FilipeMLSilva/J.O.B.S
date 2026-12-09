// The GitHub Actions run a ticket links, read for the planner through gh's read-only `run view` shapes; anything else on `gh run` refused.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { refusalFor, RUN_VIEW_FIELDS } from '../live/allowList.js';
import { actionsRunsIn, createActionsSource, failedLogTail, runSummary } from './actionsSource.js';
import type { CommandRunner } from '../wizard/ports.js';

const URL_JOB = 'https://ghe.example.test/acme/mobile-app/actions/runs/1001/job/2002';
const TICKET = { key: 'ABC-2094', title: 'Fix failed GitHub Actions job in mobile-app', description: `Failed run: ${URL_JOB}\nAlso https://github.com/acme/web/actions/runs/7 and ${URL_JOB} again.` };

test('The runs a ticket links: host kept for an Enterprise host, none for github.com, each once', () => {
  assert.deepEqual(actionsRunsIn(`${TICKET.title}\n${TICKET.description}`), [
    { repo: 'ghe.example.test/acme/mobile-app', run: '1001', job: '2002', url: URL_JOB },
    { repo: 'acme/web', run: '7', url: 'https://github.com/acme/web/actions/runs/7' },
  ]);
  assert.deepEqual(actionsRunsIn('no run here, only https://ghe.example.test/acme/mobile-app/pull/3'), []);
});

test('The allow-list: gh run view only in its three read shapes; rerun, cancel, download and other field lists are refused', () => {
  const repo = 'ghe.example.test/acme/mobile-app';
  assert.equal(refusalFor('gh', ['run', 'view', '1001', '--repo', repo, '--json', RUN_VIEW_FIELDS]), undefined);
  assert.equal(refusalFor('gh', ['run', 'view', '1001', '--repo', repo, '--log-failed']), undefined);
  assert.equal(refusalFor('gh', ['run', 'view', '--job', '2002', '--repo', repo, '--log-failed']), undefined);
  for (const args of [
    ['run', 'rerun', '1001', '--repo', repo],
    ['run', 'cancel', '1001', '--repo', repo],
    ['run', 'download', '1001', '--repo', repo],
    ['run', 'view', '1001', '--repo', repo, '--json', 'jobs,url,token'],
    ['run', 'view', '1001', '--repo', repo, '--log'],
    ['run', 'view', '1001', '--repo', '--log-failed'],
    ['run', 'view', '-1', '--repo', repo, '--log-failed'],
    ['run', 'view', '1001', '--repo', repo, '--log-failed', '--web'],
  ]) assert.match(refusalFor('gh', args) ?? '', /only to read a run/, args.join(' '));
});

test('What the planner reads: the run summary with the failed jobs and steps, and the end of each failed step\'s log', async () => {
  const json = {
    workflowName: 'E2E daily',
    displayTitle: 'Nightly',
    conclusion: 'failure',
    event: 'schedule',
    headBranch: 'main',
    headSha: '0a1b2c3d4aaaa',
    jobs: [
      { databaseId: 2002, name: 'Detox', conclusion: 'failure', steps: [{ name: 'Setup Ruby', conclusion: 'success' }, { name: 'Setup E2E', conclusion: 'failure' }] },
      { databaseId: 1, name: 'Lint', conclusion: 'success', steps: [] },
    ],
  };
  assert.equal(runSummary(json), 'Workflow: E2E daily (Nightly)\nResult: failure · trigger schedule · branch main · commit 0a1b2c3d4a\nJob "Detox": failure; failed steps: Setup E2E (failure)');
  const log = ['Detox\tSetup E2E\t2026-11-30T02:10:00.0000000Z installing gems', ...Array.from({ length: 80 }, (_, i) => `Detox\tSetup E2E\t2026-11-30T02:10:01.0000000Z line ${i}`), 'Detox\tSetup E2E\t2026-11-30T02:10:02.0000000Z LoadError: libssl.3.dylib not found (openssl@3)'].join('\n');
  const tail = failedLogTail(log, 5);
  assert.match(tail, /^--- Detox \/ Setup E2E \(last 5 of 82 lines\) ---\nline 76\nline 77\nline 78\nline 79\nLoadError: libssl\.3\.dylib not found \(openssl@3\)$/);
  const calls: string[][] = [];
  const gh: CommandRunner = {
    run: async (_c, args) => {
      calls.push(args);
      return args.includes('--json') ? { code: 0, stdout: JSON.stringify(json), stderr: '' } : { code: 0, stdout: log, stderr: '' };
    },
  };
  const traced: string[] = [];
  const blocks = await createActionsSource({ gh: () => gh, report: () => undefined, trace: (l) => traced.push(l), maxRuns: 1 }).gather(TICKET, { maxChars: 10_000 });
  assert.deepEqual(calls, [
    ['run', 'view', '1001', '--repo', 'ghe.example.test/acme/mobile-app', '--json', RUN_VIEW_FIELDS],
    ['run', 'view', '--job', '2002', '--repo', 'ghe.example.test/acme/mobile-app', '--log-failed'],
  ], 'the linked job\'s log, in the allowed shapes');
  for (const c of calls) assert.equal(refusalFor('gh', c), undefined);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.source, 'actions');
  assert.equal(blocks[0]!.ref, 'acme/mobile-app run 1001 job 2002', 'the ref names the run, never the host');
  assert.match(blocks[0]!.text, /Failed steps: Setup E2E|failed steps: Setup E2E[\s\S]*LoadError: libssl\.3\.dylib not found/);
  assert.equal(await createActionsSource({ gh: () => gh, report: () => undefined }).gather({ ...TICKET, description: 'nothing linked' }, { maxChars: 10_000 }).then((b) => b.length), 0);
  const denied: CommandRunner = { run: async () => ({ code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials\n' }) };
  assert.deepEqual(await createActionsSource({ gh: () => denied, report: () => undefined, trace: (l) => traced.push(l) }).gather(TICKET, { maxChars: 10_000 }), []);
  assert.match(traced.join('\n'), /run 1001 of ghe\.example\.test\/acme\/mobile-app could not be read \(HTTP 401: Bad credentials\); sign in with gh auth login/);
});
