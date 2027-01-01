// Push and pull request for a verified branch (publish.ts) against REAL git: a temp repository with a bare origin, real
// hooks, and a scripted `gh`. Each approval is its own prompt, a decline publishes nothing, a pre-push rejection fails the
// step with the hook's words and a breakage report, an existing pull request is reused, and the opt-in setting skips the
// two approvals (never a guard) and says so in the trace and in submission.md.

import '../../testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { refusalFor } from '../../live/allowList.js';
import type { CommandResult } from '../../wizard/types.js';
import type { DevAgentInput, DevAgentResult, DevAgentUi } from '../engine.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { PipelineGit, pipelineGitRefusal } from './gitOps.js';
import type { PublishLifecycle } from '../../jira/lifecycleFeed.js';
import { AUTO_ALLOW_SETTING, AUTO_ALLOW_WARNING, DEFAULT_PR_TITLE, deliver, prSummaryOf, renderPrBody, renderPrTitle, writeNotReached, type PublishSettings, type VerifiedFacts, deliverMany } from './publish.js';
import { PipelineSession, pipelineResultText, type PostCommitChecks } from './session.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

interface World {
  dir: string;
  origin: string;
  storage: string;
  done: () => void;
}

/** A work repo on a ticket branch with a bare origin whose HEAD is main, plus an empty storage folder. */
function makeWorld(branch = 'feature/ABC-123-add-a-health-check'): World {
  const p = cloneWorld('jobs-publish-', `publish:${branch}`, (root) => {
    const dir = join(root, 'widget-app');
    const origin = join(root, 'origin.git');
    const storage = join(root, 'storage');
    mkdirSync(dir);
    mkdirSync(storage);
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 'dev@example.invalid');
    git(dir, 'config', 'user.name', 'Dev');
    git(dir, 'config', 'commit.gpgsign', 'false');
    git(dir, 'config', 'core.autocrlf', 'false');
    writeFileSync(join(dir, 'README.md'), 'widget-app\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
    git(dir, 'remote', 'add', 'origin', origin.replace(/\\/g, '/'));
    git(dir, 'push', '-q', 'origin', 'main');
    git(dir, 'remote', 'set-head', 'origin', 'main');
    git(dir, 'switch', '-q', '-c', branch);
    return { root, dir, origin, storage };
  });
  return { ...p, done: () => rmSync(p.root, { recursive: true, force: true }) };
}

function hook(dir: string, name: string, script: string): void {
  mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
  const path = join(dir, '.git', 'hooks', name);
  writeFileSync(path, `#!/bin/sh\n${script}\n`);
  chmodSync(path, 0o755);
}

const originBranches = (w: World): string[] => git(w.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split(/\r?\n/).filter(Boolean);

/** Answers a prompt by matching its title; an unmatched one is declined. */
class ScriptedUi implements DevAgentUi {
  asked: { title: string; detail: string }[] = [];
  constructor(private readonly answers: [RegExp, boolean][]) {}
  async confirm(title: string, detail: string): Promise<boolean> {
    this.asked.push({ title, detail });
    return this.answers.find(([re]) => re.test(title))?.[1] ?? false;
  }
  info(): void {}
  warn(): void {}
  error(): void {}
}

const PLAN_YES = [/approve the plan/, true] as [RegExp, boolean];
const VALIDATE_YES = [/validate the acceptance criteria/, true] as [RegExp, boolean];
/** The ONE question for the commit and the push (Stage M). */
const YES = [/commit and push/, true] as [RegExp, boolean];
const PR_YES = [/pull request/, true] as [RegExp, boolean];

interface GhCall {
  args: string[];
}

interface Opts {
  answers?: [RegExp, boolean][];
  settings?: Partial<PublishSettings>;
  /** Pull requests `gh pr list` reports as already open. */
  open?: { number: number; url: string; title: string }[];
  createFails?: string;
  scanFound?: boolean;
  verdicts?: { acc: string; met: boolean; reason: string }[];
  lifecycle?: PublishLifecycle;
  /** A Self-Review that passes, so the run is verified (without one the change is "not verified: Self-Review not run"). */
  reviewed?: boolean;
  /** How many `gh pr list` / `gh pr create` calls fail first (a dropped connection, an expired sign-in). */
  listFails?: number;
  createDrops?: number;
}

function rig(w: World, opts: Opts = {}) {
  // The plan and the validation come first and are approved here; `opts.answers` scripts the rest (commit and push is ONE question, the pull request another).
  const ui = new ScriptedUi([PLAN_YES, VALIDATE_YES, ...(opts.answers ?? [YES, PR_YES])]);
  const gh: GhCall[] = [];
  const traces: string[] = [];
  const sidecarCalls: { method: string; params: Record<string, unknown> }[] = [];
  const verdicts = opts.verdicts ?? [{ acc: 'ACC-1', met: true, reason: 'src/health.ts exports ok' }, { acc: 'ACC-2', met: true, reason: 'the tests pass' }];
  const checks: PostCommitChecks = {
    runner: { run: async () => ({ code: 0, output: 'ok', timedOut: false, ms: 1 }) },
    root: w.dir,
    commands: async () => ({ test: 'npm test', source: 'the repo profile' }),
    checkout: () => ({ cwd: w.dir, addDirs: [] }),
  };
  const engine = {
    async run(_input: DevAgentInput): Promise<DevAgentResult> {
      mkdirSync(join(w.dir, 'src'), { recursive: true });
      writeFileSync(join(w.dir, 'src', 'health.ts'), 'export const ok = true;\n');
      return { kind: 'applied', summary: 'Add a health check constant.', files: [{ path: 'src/health.ts', added: 1, removed: 0 }], uncommitted: ['src/health.ts'] };
    },
  };
  const session = new PipelineSession({
    engine,
    git: new PipelineGit(new NodeCommandRunner(), w.dir),
    tickets: { getTicket: async (id) => ({ id, title: 'Add a health check', description: 'Acceptance criteria:\nACC-1: There is a health constant.\nACC-2: The tests pass.', repo: 'acme/widget-app', labels: [] }) },
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        sidecarCalls.push({ method, params: params as Record<string, unknown> });
        if (method === 'adhoc/branchName') return { branch: 'feature/ABC-123-add-a-health-check' } as T;
        if (method === 'review/scanSecrets') return (opts.scanFound && String((params as { diff?: string }).diff).includes('health') && sidecarCalls.some((c) => c.method === 'devagent/validate') ? { found: true, count: 1, labels: ['token'] } : { found: false, count: 0, labels: [] }) as T;
        if (method === 'devagent/validate') return { status: 'validated', verdicts, unmet: [] } as T;
        if (method === 'devagent/deliveryFailed') return { incidentReport: '<storage>/incident-reports/devagent-delivery.md' } as T;
        if (method === 'devagent/secretBlocked') return { incidentReport: '<storage>/incident-reports/devagent-secret.md' } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    storagePath: w.storage,
    ui,
    settings: () => ({ commitMessage: '{TICKET} {headline}', branchPattern: 'feature/{TICKET}-{slug}' }),
    trace: (line) => traces.push(line),
    checks,
    ...(opts.reviewed ? { selfReview: { review: async () => ({ ok: true as const, verdict: 'pass' as const, findings: [], criteria: [{ n: 1, met: true }, { n: 2, met: true }], model: 'review-test' }) } } : {}),
    publish: {
      cwd: w.dir,
      repo: async () => 'ghe.example.test/acme/widget-app',
      settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: false, ...opts.settings }),
      now: () => new Date('2026-10-08T09:00:00.000Z'),
      ...(opts.lifecycle ? { lifecycle: opts.lifecycle } : {}),
      gh: {
        async run(command: string, args: string[]): Promise<CommandResult> {
          assert.equal(command, 'gh');
          gh.push({ args });
          if (args[0] === 'pr' && args[1] === 'list' && opts.listFails && opts.listFails-- > 0) return { code: 1, stdout: '', stderr: 'error connecting to ghe.example.test' };
          if (args[0] === 'pr' && args[1] === 'create' && opts.createDrops && opts.createDrops-- > 0) return { code: 1, stdout: '', stderr: 'HTTP 401: sign in again' };
          if (args[0] === 'pr' && args[1] === 'list') return { code: 0, stdout: JSON.stringify(opts.open ?? []), stderr: '' };
          if (args[0] === 'pr' && args[1] === 'edit') return { code: 0, stdout: '', stderr: '' };
          if (args[0] === 'pr' && args[1] === 'create') {
            return opts.createFails ? { code: 1, stdout: '', stderr: opts.createFails } : { code: 0, stdout: 'https://ghe.example.test/acme/widget-app/pull/7\n', stderr: '' };
          }
          return { code: 1, stdout: '', stderr: `unscripted gh ${args.join(' ')}` };
        },
      },
    },
  });
  return { session, ui, gh, traces, sidecarCalls, submission: () => readFileSync(join(w.storage, 'submission.md'), 'utf8') };
}

const FACTS: VerifiedFacts = {
  key: 'ABC-123',
  title: 'Add a `health` check [v2]',
  summary: 'Add a health check constant.',
  branch: 'feature/ABC-123-add-a-health-check',
  sha: 'abc1234',
  message: 'ABC-123 Add a health check',
  filesChanged: ['src/health.ts', 'package.json'],
  commands: ['npm run build', 'npm test'],
  verdicts: [{ acc: 'ACC-1', met: true, reason: 'src/health.ts exports ok' }, { acc: 'ACC-2', met: true, reason: '' }],
};

test('the PR title is `[KEY] - <ticket title verbatim>` by default and follows jobs.git.prTitle', () => {
  assert.equal(DEFAULT_PR_TITLE, '[{TICKET}] - {title}');
  assert.equal(renderPrTitle(DEFAULT_PR_TITLE, 'abc-123', 'Add a `health` check [v2]'), '[ABC-123] - Add a `health` check [v2]');
  assert.equal(renderPrTitle('', 'ABC-123', 'Fix  it'), '[ABC-123] - Fix  it', 'an empty template falls back, and the title is not re-spaced');
  assert.equal(renderPrTitle('{ticket}: {title}', 'ABC-123', 'Fix $& it'), 'abc-123: Fix $& it', 'a `$&` in a title is text, not a replacement pattern');
});

test('the PR body is deterministic and holds the summary, ACC verdicts, files with diffstat, the test result and the Generated by line', () => {
  const stat = ' package.json | 2 +-\n src/health.ts | 1 +\n 2 files changed, 2 insertions(+), 1 deletion(-)\n';
  const body = renderPrBody(FACTS, stat);
  assert.equal(renderPrBody(FACTS, stat), body, 'same input, same body: no model, no clock, no randomness');
  assert.match(body, /## Summary\n\nAdd a health check constant\./);
  assert.match(body, /\| Criterion \| Result \| Proved by \| How \|\n\|---\|---\|---\|---\|\n\| ACC-1 \| Met \| J\.O\.B\.S \(the tests and the code\) \| src\/health\.ts exports ok \|\n\| ACC-2 \| Met \|/);
  assert.match(body, /## Files changed\n\n```\n package\.json \| 2 \+-/, 'the diffstat keeps its leading space');
  assert.match(body, /## Tests\n\n- `npm run build`: passed\n- `npm test`: passed/);
  assert.match(body, /Generated by J\.O\.B\.S from the verified commit abc1234 on feature\/ABC-123/);
  assert.doesNotMatch(body, /## Accountability/, 'nothing went on unverified: no section');
  assert.doesNotMatch(body, /## Also addressed/);
  // Beyond the criteria, for the reviewer: what, how, where, and what covers it
  assert.match(renderPrBody({ ...FACTS, beyond: [{ what: 'An oversized file no longer shows the backend alert', detail: 'onError skips InvalidFileError', files: ['src/health.ts'], test: 'cypress/e2e/images.cy.ts' }, { what: 'Logs the raw server text', detail: 'through logger.error.', files: ['package.json'] }] }, stat), /## Also addressed\n\n- \*\*An oversized file no longer shows the backend alert\.\*\* onError skips InvalidFileError\. Files: `src\/health\.ts`\. Covered by `cypress\/e2e\/images\.cy\.ts`\.\n- \*\*Logs the raw server text\.\*\* through logger\.error\. Files: `package\.json`\. Not covered by a test\.\n\n## Files changed/);
  // A criterion nobody verified is named, on the developer, in the PR
  assert.match(renderPrBody({ ...FACTS, accountable: ['ACC-2 went on unverified: proceeded by the developer (on them)'] }, stat), /## Accountability\n\n- ACC-2 went on unverified: proceeded by the developer \(on them\)\n/);
  assert.match(body, /Written by J\.O\.B\.S — run ABC-123-abc1234/, 'the provenance marker every write carries');
  assert.match(renderPrBody({ ...FACTS, commands: [] }, ''), /- no test command was run/);
  assert.match(renderPrBody(FACTS, ''), /- src\/health\.ts\n- package\.json/, 'without a diffstat the files are listed');
});

// The proof carried into the PR: who proved each criterion, each suite's result, the artifacts.
test('the PR body with evidence: Proved by names a person\'s tick, Test results replace the bare list, the Proof section lists the artifacts', () => {
  const body = renderPrBody(
    {
      ...FACTS,
      verdicts: [{ acc: 'ACC-1', met: true, reason: 'x', proof: { by: 'person', who: 'you (the user)', kind: 'note', ref: '', what: 'checked on the simulator', checked: 'ACC-1', at: 0 } }],
      evidence: { suites: [{ command: 'yarn test:e2e', kind: 'e2e', status: 'passed', detail: '12 passing' }], prepared: [], artifacts: [{ rel: 'cypress/screenshots/a.png', file: '/k/a.png', sha256: 'f'.repeat(64), bytes: 2048, kind: 'image' }] },
    },
    '',
  );
  assert.match(body, /\| ACC-1 \| Met \| you \(the user\) \| checked on the simulator \|/);
  assert.match(body, /## Test results[\s\S]*\| `yarn test:e2e` \| e2e \| passed: 12 passing \|/);
  assert.match(body, /## Tests\n\n- `npm run build`: passed/, 'what Checks verified on the final change stays listed');
  assert.match(body, /## Proof[\s\S]*`cypress\/screenshots\/a\.png` \(2 KB/);
});

test('the git allow-list gains exactly `git push -u origin <branch>`: no force, no other remote, no refspec, no bare push', () => {
  assert.equal(pipelineGitRefusal(['push', '-u', 'origin', 'feature/ABC-1-x']), undefined);
  for (const args of [
    ['push'],
    ['push', 'origin', 'feature/ABC-1-x'],
    ['push', '--force', 'origin', 'feature/ABC-1-x'],
    ['push', '-f', 'origin', 'feature/ABC-1-x'],
    ['push', '-u', 'origin', '--force'],
    ['push', '-u', 'origin', '+feature/ABC-1-x'],
    ['push', '-u', 'origin', 'HEAD:main'],
    ['push', '-u', 'origin', 'feature/ABC-1-x', '--no-verify'],
    ['push', '--no-verify', '-u', 'origin', 'feature/ABC-1-x'],
    ['push', '-u', 'upstream', 'feature/ABC-1-x'],
    ['push', '--delete', 'origin', 'feature/ABC-1-x'],
    ['push', '--mirror', 'origin'],
  ]) {
    assert.match(pipelineGitRefusal(args) ?? '', /allow-list/, `must be refused: git ${args.join(' ')}`);
  }
});

test('the gh allow-list never merges, never opens a browser, and refuses a pull request whose head is a protected branch', () => {
  const create = (head: string) => ['pr', 'create', '--repo', 'h.example.test/o/r', '--base', 'main', '--head', head, '--title', 't', '--body', 'b'];
  assert.equal(refusalFor('gh', create('feature/ABC-1-x')), undefined);
  assert.match(refusalFor('gh', create('main')) ?? '', /protected branch/);
  assert.match(refusalFor('gh', create('release/1.2')) ?? '', /protected branch/);
  assert.match(refusalFor('gh', [...create('feature/ABC-1-x'), '--web']) ?? '', /--web/);
  assert.match(refusalFor('gh', ['pr', 'merge', '7']) ?? '', /merg|allow-list/);
});

test('verified, then ONE commit-and-push question, then the pull request asks: both approved, pushed with -u, one gh pr create, the URL is shown', async () => {
  const w = makeWorld();
  try {
    const t = rig(w);
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.equal(r.kind === 'delivered' ? r.prUrl : '', 'https://ghe.example.test/acme/widget-app/pull/7');
    assert.equal(t.ui.asked.length, 4, 'the plan, the validation, ONE commit-and-push question, then the pull request');
    assert.match(t.ui.asked[0].title, /approve the plan/);
    assert.match(t.ui.asked[1].title, /validate the acceptance criteria/);
    assert.match(t.ui.asked[2].title, /commit and push 1 file in 1 repo \(feature\/ABC-123-add-a-health-check\)/);
    assert.match(t.ui.asked[3].title, /open a pull request on ghe\.example\.test/);
    assert.match(t.ui.asked[3].detail, /Title: \[ABC-123\] - Add a health check/);
    assert.deepEqual(originBranches(w).sort(), ['feature/ABC-123-add-a-health-check', 'main']);
    assert.equal(git(w.dir, 'rev-parse', '--abbrev-ref', 'feature/ABC-123-add-a-health-check@{upstream}'), 'origin/feature/ABC-123-add-a-health-check', '-u set the upstream');
    const create = t.gh.filter((c) => c.args[1] === 'create');
    assert.equal(create.length, 1);
    assert.deepEqual(create[0].args.slice(0, 11), ['pr', 'create', '--draft', '--repo', 'ghe.example.test/acme/widget-app', '--base', 'main', '--head', 'feature/ABC-123-add-a-health-check', '--title', '[ABC-123] - Add a health check']);
    assert.ok(!create[0].args.includes('--hostname'), '--hostname is for gh api only; the host rides inside --repo');
    assert.ok(!t.gh.some((c) => c.args.includes('merge')), 'never merges');
    const list = t.gh.find((c) => c.args[1] === 'list')!;
    assert.deepEqual(list.args.slice(0, 7), ['pr', 'list', '--repo', 'ghe.example.test/acme/widget-app', '--head', 'feature/ABC-123-add-a-health-check', '--state']);
    const text = pipelineResultText(r);
    assert.match(text, /^delivered\./);
    assert.match(text, /pull\/7/);
    assert.match(text, /Not merged/);
    const body = create[0].args[create[0].args.indexOf('--body') + 1];
    assert.match(body, /\| ACC-1 \| Met \|/);
    assert.match(body, /\| ACC-2 \| Met \|/);
    const sub = t.submission();
    assert.match(sub, /Command: `git push -u origin feature\/ABC-123-add-a-health-check`/);
    assert.match(sub, /Remote: origin \(.*origin\.git\)/);
    assert.match(sub, /Approval: approved\n- Result: pushed/);
    assert.match(sub, /- Host: ghe\.example\.test\n- Repository: ghe\.example\.test\/acme\/widget-app\n- Base: main/);
    assert.match(sub, /### Title\n\n\[ABC-123\] - Add a health check\n/);
    assert.ok(sub.includes(body.split('\n')[0]) && sub.includes('> | ACC-1 | Met |'), 'the body as sent is in the transcript');
    assert.match(sub, /Result: opened https:\/\/ghe\.example\.test\/acme\/widget-app\/pull\/7/);
    assert.ok(!t.traces.some((l) => /auto-allowed/.test(l)));
  } finally {
    w.done();
  }
});

test('a declined commit-and-push publishes nothing: no commit, no push, no gh call, no pull request prompt; the work stays in the worktree', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { answers: [[/commit and push/, false], PR_YES] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'uncommitted');
    assert.match(r.kind === 'uncommitted' ? r.reason : '', /declined the commit/);
    assert.deepEqual(originBranches(w), ['main'], 'the branch is not pushed');
    assert.equal(git(w.dir, 'rev-list', '--count', 'main..HEAD'), '0', 'nothing was committed');
    assert.equal(t.gh.length, 0);
    assert.equal(t.ui.asked.length, 3, 'the plan, the validation and the commit-and-push question; the pull request never was');
    assert.match(t.submission(), /Nothing was submitted to GitHub: this run ended as uncommitted/);
  } finally {
    w.done();
  }
});

test('a declined pull request leaves the branch pushed and opens nothing', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { answers: [YES, [/pull request/, false]] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified');
    assert.match(r.kind === 'verified' ? (r.notDelivered ?? '') : '', /declined the pull request/);
    assert.ok(originBranches(w).includes('feature/ABC-123-add-a-health-check'));
    assert.equal(t.gh.filter((c) => c.args[1] === 'create').length, 0);
  } finally {
    w.done();
  }
});

test('a pre-push hook that rejects fails the step with the hook\'s own message and a breakage report; no pull request is attempted', async () => {
  const w = makeWorld();
  try {
    hook(w.dir, 'pre-push', 'echo "pre-push: lint failed on src/health.ts" >&2\nexit 1');
    const t = rig(w);
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivery_failed');
    if (r.kind !== 'delivery_failed') return;
    assert.equal(r.step, 'push');
    assert.equal(r.pushed, false);
    assert.match(r.detail, /pre-push: lint failed on src\/health\.ts/);
    assert.equal(r.incidentReport, '<storage>/incident-reports/devagent-delivery.md');
    assert.deepEqual(t.sidecarCalls.find((c) => c.method === 'devagent/deliveryFailed')?.params, { storagePath: w.storage, step: 'push' });
    assert.deepEqual(originBranches(w), ['main']);
    assert.equal(t.gh.length, 0, 'gh was never called');
    assert.match(pipelineResultText(r), /pre-push: lint failed/);
    assert.match(pipelineResultText(r), /breakage report was written/);
    assert.equal(git(w.dir, 'log', '--format=%s', 'main..HEAD'), 'ABC-123 Add a health check', 'the verified work stays committed locally');
    assert.match(t.submission(), /Result: failed: .*pre-push: lint failed/s);
  } finally {
    w.done();
  }
});

test('an open pull request for the branch is reused, not duplicated: the push still asks, the pull request does not', async () => {
  const w = makeWorld();
  try {
    const open = [{ number: 4, url: 'https://ghe.example.test/acme/widget-app/pull/4', title: '[ABC-123] - Add a health check' }];
    const t = rig(w, { open });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered');
    assert.equal(r.kind === 'delivered' ? r.prUrl : '', open[0].url);
    assert.equal(r.kind === 'delivered' ? r.reused : false, true);
    assert.equal(t.gh.filter((c) => c.args[1] === 'create').length, 0, 'no second pull request');
    assert.equal(t.ui.asked.length, 3, 'the plan, the validation and commit-and-push were asked; there is no pull request to approve');
    assert.match(pipelineResultText(r), /the open pull request was reused/);
    assert.match(t.submission(), /Approval: not needed: an open pull request for the branch already exists and is reused/);
  } finally {
    w.done();
  }
});

test('A reused pull request whose description J.O.B.S wrote says what this delivery proved; one the person wrote is left alone', async () => {
  for (const [body, edits] of [['Tests: not verified\n\n---\n_Written by J.O.B.S — run ABC-123-0abc_', 1], ['Tests: not verified\n\n---\n_Written by J.O.B.S — run ABC-123-0abc_\n\nReviewer: start with api.ts', 1], ['My own words', 0]] as const) {
    const w = makeWorld();
    try {
      const t = rig(w, { open: [{ number: 4, url: 'https://ghe.example.test/acme/widget-app/pull/4', title: '[ABC-123] - Add a health check', body } as never] });
      assert.equal((await t.session.run({ ticketKey: 'ABC-123' })).kind, 'delivered');
      const edit = t.gh.filter((c) => c.args[1] === 'edit');
      assert.equal(edit.length, edits, body);
      if (edits) assert.deepEqual(edit[0]!.args.slice(0, 5), ['pr', 'edit', '4', '--repo', 'ghe.example.test/acme/widget-app']);
      if (edits) assert.equal(edit[0]!.args.at(-1)!.endsWith('Reviewer: start with api.ts'), body.includes('Reviewer:'), 'what a person added under it stays');
      if (edits) assert.ok(!edit[0]!.args.at(-1)!.includes('Tests: not verified'), 'the old text goes');
    } finally {
      w.done();
    }
  }
});

test('gh pr create failing fails the step with gh\'s words and a breakage report; the branch stays pushed', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { createFails: 'GraphQL: Title does not match the required pattern (createPullRequest)' });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivery_failed');
    if (r.kind !== 'delivery_failed') return;
    assert.equal(r.step, 'pr');
    assert.equal(r.pushed, true);
    assert.match(r.detail, /Title does not match the required pattern/);
    assert.deepEqual(t.sidecarCalls.find((c) => c.method === 'devagent/deliveryFailed')?.params, { storagePath: w.storage, step: 'pr' });
    assert.ok(originBranches(w).includes('feature/ABC-123-add-a-health-check'));
  } finally {
    w.done();
  }
});

test('opt-in auto-allow: no prompt for the push or the pull request, each is traced "auto-allowed by setting", and submission.md says so', async () => {
  const w = makeWorld();
  try {
    // A verified run (Self-Review passed): a change that is not verified always asks for its pull request (the test below)
    const t = rig(w, { answers: [YES], settings: { allowWithoutAsking: true }, reviewed: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    // Stage M: the commit-and-push question is not covered by the allow-all setting (the commit is not), so it is asked and answers the push too; the PR is auto-allowed.
    assert.deepEqual(t.ui.asked.map((a) => a.title).filter((x) => /pull request/.test(x)), [], 'the pull request was not asked');
    assert.equal(t.ui.asked.filter((a) => /commit and push/.test(a.title)).length, 1);
    const auto = t.traces.filter((l) => /auto-allowed by setting/.test(l));
    assert.equal(auto.length, 1);
    assert.match(auto[0], /pull request auto-allowed by setting/);
    assert.ok(originBranches(w).includes('feature/ABC-123-add-a-health-check'));
    const sub = t.submission();
    assert.equal((sub.match(/auto-allowed by setting \(jobs\.dev\.allowPushAndPrWithoutAsking\); you are accountable/g) ?? []).length, 1);
    assert.match(sub, /Auto-allow \(jobs\.dev\.allowPushAndPrWithoutAsking\): ON/);
  } finally {
    w.done();
  }
});

test('auto-allow never bypasses a guard: a probable secret, a protected branch, the default branch and a moved checkout all stop the push', async () => {
  // A probable secret in the branch diff.
  const w = makeWorld();
  try {
    const t = rig(w, { answers: [YES], settings: { allowWithoutAsking: true }, scanFound: true });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    // The secret is caught when the work is staged, before the commit, so nothing is committed or pushed.
    assert.equal(r.kind, 'uncommitted');
    assert.match(r.kind === 'uncommitted' ? r.reason : '', /probable secret/);
    assert.equal(git(w.dir, 'rev-list', '--count', 'main..HEAD'), '0');
    assert.deepEqual(originBranches(w), ['main']);
    assert.equal(t.gh.length, 0);
    assert.equal(t.traces.filter((l) => /auto-allowed/.test(l)).length, 0, 'nothing was auto-allowed: the guard came first');
  } finally {
    w.done();
  }
  // The default and a protected branch, straight at deliver() with auto-allow on.
  for (const branch of ['main', 'release/2.0', 'develop']) {
    const x = makeWorld(branch === 'main' ? 'feature/ABC-9-x' : branch);
    try {
      if (branch === 'main') git(x.dir, 'switch', '-q', 'main');
      const traces: string[] = [];
      const calls: string[] = [];
      const result = await deliver(
        {
          git: new PipelineGit(new NodeCommandRunner(), x.dir),
          ui: new ScriptedUi([]),
          sidecar: { request: async <T>(): Promise<T> => ({ found: false, count: 0, labels: [] }) as T },
          storagePath: x.storage,
          trace: (l) => traces.push(l),
          publish: { gh: { run: async (_c, a) => (calls.push(a.join(' ')), { code: 0, stdout: '[]', stderr: '' }) }, repo: async () => 'h.example.test/o/r', settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: true }) },
        },
        { ...FACTS, branch },
      );
      assert.equal(result.kind, 'failed', branch);
      assert.match(result.kind === 'failed' ? result.detail : '', /never pushes it/, branch);
      assert.deepEqual(originBranches(x), ['main'], branch);
      assert.deepEqual(calls, [], branch);
      // PipelineGit.push is the last line of defence even if a caller skipped every check.
      const direct = await new PipelineGit(new NodeCommandRunner(), x.dir).push(branch);
      assert.equal(direct.ok, false, `PipelineGit.push(${branch})`);
    } finally {
      x.done();
    }
  }
  // The checkout moved to another branch after the run.
  const y = makeWorld();
  try {
    git(y.dir, 'switch', '-q', '-c', 'feature/ABC-777-other');
    const result = await deliver(
      {
        git: new PipelineGit(new NodeCommandRunner(), y.dir),
        ui: new ScriptedUi([]),
        sidecar: { request: async <T>(): Promise<T> => ({ found: false, count: 0, labels: [] }) as T },
        storagePath: y.storage,
        trace: () => undefined,
        publish: { gh: { run: async () => ({ code: 0, stdout: '[]', stderr: '' }) }, repo: async () => 'h.example.test/o/r', settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: true }) },
      },
      FACTS,
    );
    assert.equal(result.kind, 'failed');
    assert.match(result.kind === 'failed' ? result.detail : '', /no longer on feature\/ABC-123/);
  } finally {
    y.done();
  }
});

test('every run writes submission.md: one that never reached the push says so', async () => {
  const w = makeWorld();
  try {
    await writeNotReached({ gh: { run: async () => ({ code: 0, stdout: '', stderr: '' }) }, repo: async () => 'o/r', settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: false }), now: () => new Date('2026-10-08T09:00:00.000Z') }, w.storage, 'abc-5', 'checks_failed');
    const text = readFileSync(join(w.storage, 'submission.md'), 'utf8');
    assert.match(text, /^# J\.O\.B\.S submission transcript: ABC-5/);
    assert.match(text, /Nothing was submitted to GitHub: this run ended as checks_failed/);
  } finally {
    w.done();
  }
});

test('the PR title setting is read by deliver: a custom jobs.git.prTitle changes the title and the gh argv', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { settings: { prTitle: '{ticket}: {title}' } });
    await t.session.run({ ticketKey: 'ABC-123' });
    const create = t.gh.find((c) => c.args[1] === 'create')!;
    assert.equal(create.args[create.args.indexOf('--title') + 1], 'abc-123: Add a health check');
  } finally {
    w.done();
  }
});

test('the warning the user asked for names the risk, the accountability and what still holds', () => {
  assert.match(AUTO_ALLOW_WARNING, /without asking/);
  assert.match(AUTO_ALLOW_WARNING, /You are accountable/);
  assert.match(AUTO_ALLOW_WARNING, /secret scan/);
  assert.match(AUTO_ALLOW_WARNING, /never merges/);
  assert.equal(AUTO_ALLOW_SETTING, 'jobs.dev.allowPushAndPrWithoutAsking');
});

test('a checkout with no origin remote has nowhere to push: verified, not delivered, no prompt, and submission.md says why', async () => {
  const w = makeWorld();
  try {
    git(w.dir, 'remote', 'remove', 'origin');
    const t = rig(w);
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'verified');
    assert.match(pipelineResultText(r), /no `origin` remote.*Nothing is pushed/s);
    assert.equal(t.ui.asked.length, 3, 'the plan, the validation and the commit were asked; nothing about a push');
    assert.equal(t.gh.length, 0);
    assert.match(t.submission(), /Nothing was submitted to GitHub: this checkout has no `origin` remote/);
  } finally {
    w.done();
  }
});
// ---- stage J: the ticket moves to In Review with the pull request --------------------------------------------------------------

function lifecycleSpy(line: string | undefined = 'After the pull request opens, J.O.B.S also moves ABC-123 to In Review in Jira (it never merges).') {
  const opened: { key: string; repo: string; url: string; title: string }[] = [];
  const lifecycle: PublishLifecycle = {
    approvalLine: (key) => (key === 'ABC-123' ? line : undefined),
    opened: async (key, pr) => (opened.push({ key, ...pr }), `${key} moved to In Review in Jira`),
  };
  return { opened, lifecycle };
}

test('Jira: the PR approval carries the ticket move in words, and the ticket moves once the pull request is opened (no second question)', async () => {
  const w = makeWorld();
  try {
    const spy = lifecycleSpy();
    const r = rig(w, { lifecycle: spy.lifecycle });
    const out = await r.session.run({ ticketKey: 'ABC-123' });
    void out;
    const prAsk = r.ui.asked.find((a) => /pull request/.test(a.title))!;
    assert.match(prAsk.detail, /also moves ABC-123 to In Review in Jira/);
    assert.equal(r.ui.asked.filter((a) => /Jira|In Review/.test(a.title)).length, 0, 'no separate Jira question');
    assert.equal(spy.opened.length, 1);
    assert.deepEqual([spy.opened[0]!.key, spy.opened[0]!.url], ['ABC-123', 'https://ghe.example.test/acme/widget-app/pull/7']);
    assert.match(r.submission(), /opened https:\/\/ghe\.example\.test\/acme\/widget-app\/pull\/7; ABC-123 moved to In Review in Jira/);
  } finally {
    w.done();
  }
});

test('Jira: a declined commit-and-push or a declined pull request never moves the ticket', async () => {
  for (const answers of [[[/commit and push/, false] as [RegExp, boolean]], [YES, [/pull request/, false] as [RegExp, boolean]]]) {
    const w = makeWorld();
    try {
      const spy = lifecycleSpy();
      const r = rig(w, { answers, lifecycle: spy.lifecycle });
      await r.session.run({ ticketKey: 'ABC-123' });
      assert.equal(spy.opened.length, 0);
    } finally {
      w.done();
    }
  }
});

test('Jira: a reused pull request also goes through the move (the lifecycle is idempotent), and a lifecycle that throws never fails the delivery', async () => {
  const w = makeWorld();
  try {
    const spy = lifecycleSpy();
    const r = rig(w, { open: [{ number: 7, url: 'https://ghe.example.test/acme/widget-app/pull/7', title: 't' }], lifecycle: spy.lifecycle });
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.equal(spy.opened.length, 1);
  } finally {
    w.done();
  }
  const w2 = makeWorld();
  try {
    const boom: PublishLifecycle = { approvalLine: () => undefined, opened: async () => { throw new Error('Jira is down'); } };
    const r = rig(w2, { lifecycle: boom });
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.match(r.submission(), /opened https:\/\/ghe\.example\.test\/acme\/widget-app\/pull\/7/);
    assert.ok(r.traces.some((t) => /the Jira move for ABC-123 failed: Jira is down/.test(t)));
  } finally {
    w2.done();
  }
});

test('Jira: without a lifecycle (Jira not set up) the PR approval is exactly what it was', async () => {
  const w = makeWorld();
  try {
    const r = rig(w, {});
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.doesNotMatch(r.ui.asked.find((a) => /pull request/.test(a.title))!.detail, /Jira/);
  } finally {
    w.done();
  }
});

// ---- "fix ready" for an ITSM ticket's progress is the push, before the pull request ------------------------------------------------

test('B4: the lifecycle is told "pushed" once the branch is pushed (before the pull request opens); a declined push or a rejected push never tells it; a throwing one never fails the delivery', async () => {
  const w = makeWorld();
  try {
    const events: string[] = [];
    const lifecycle: PublishLifecycle = { approvalLine: () => undefined, opened: async () => (events.push('opened'), undefined), pushed: async (key, branch) => void events.push(`pushed:${key}:${branch.startsWith('feature/') ? 'feature' : branch}`) };
    const r = rig(w, { lifecycle });
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.deepEqual(events, ['pushed:ABC-123:feature', 'opened'], 'fix ready comes first, then the pull request');
  } finally {
    w.done();
  }
  const declined = makeWorld();
  try {
    const events: string[] = [];
    const lifecycle: PublishLifecycle = { approvalLine: () => undefined, opened: async () => undefined, pushed: async () => void events.push('pushed') };
    const r = rig(declined, { answers: [[/commit and push/, false]], lifecycle });
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.deepEqual(events, [], 'nothing was pushed, so nothing is ready');
  } finally {
    declined.done();
  }
  const boom = makeWorld();
  try {
    const lifecycle: PublishLifecycle = { approvalLine: () => undefined, opened: async () => undefined, pushed: async () => { throw new Error('the cockpit is closing'); } };
    const r = rig(boom, { lifecycle });
    await r.session.run({ ticketKey: 'ABC-123' });
    assert.match(r.submission(), /opened https:\/\/ghe\.example\.test\/acme\/widget-app\/pull\/7/);
    assert.ok(r.traces.some((t) => /the fix-ready note for ABC-123 failed: the cockpit is closing/.test(t)));
  } finally {
    boom.done();
  }
});

test('It says what changed and what was not verified', () => {
  const told = { ...FACTS, summary: 'Read the uncommitted diff and keep it. Do not rewrite the hand-made change.', message: 'ABC-1 Install openssl@3 before Setup Ruby' };
  assert.equal(prSummaryOf(told), 'ABC-1 Install openssl@3 before Setup Ruby');
  assert.equal(prSummaryOf(FACTS), FACTS.summary.trim(), 'a real summary stays');
  const body = renderPrBody({ ...told, commands: [], verdicts: [], unverified: 'the tests check still fails (you chose to go on)' }, '');
  assert.match(body, /## Summary\n\nABC-1 Install openssl@3/);
  assert.match(body, /## Acceptance criteria\n\n- not judged: the tests check still fails/);
  assert.match(body, /## Tests\n\n- not verified: the tests check still fails/);
  assert.doesNotMatch(body, /no test command was run|Do not rewrite/);
});

test('A guard keeps that question for the person, even with auto-allow on', async () => {
  const w = makeWorld();
  try {
    const ui = new ScriptedUi([]);
    const calls: string[] = [];
    const result = await deliver(
      {
        git: new PipelineGit(new NodeCommandRunner(), w.dir),
        ui,
        sidecar: { request: async <T>(): Promise<T> => ({ found: false, count: 0, labels: [] }) as T },
        storagePath: w.storage,
        trace: () => undefined,
        publish: { gh: { run: async (_c, a) => (calls.push(a.join(' ')), { code: 0, stdout: '[]', stderr: '' }) }, repo: async () => 'h.example.test/o/r', settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: true }) },
      },
      { ...FACTS, unverified: 'the tests check still fails (you chose to go on)' },
    );
    assert.deepEqual(ui.asked.map((a) => a.title), ['J.O.B.S: open a pull request on h.example.test?'], 'the push was auto-allowed; the pull request was asked');
    assert.equal(result.kind, 'not_delivered', JSON.stringify(result));
    assert.ok(!calls.some((c) => c.startsWith('pr create')), 'nothing was opened without the person');
  } finally {
    w.done();
  }
});

test('Commit & Push names what is already on the branch too', async () => {
  const w = makeWorld();
  try {
    mkdirSync(join(w.dir, 'src'), { recursive: true });
    writeFileSync(join(w.dir, 'src', 'manual.ts'), 'export const byHand = 1;\n');
    git(w.dir, 'add', '-A');
    git(w.dir, 'commit', '-q', '-m', 'ABC-123 by hand');
    const t = rig(w, { reviewed: true });
    await t.session.run({ ticketKey: 'ABC-123' });
    const q = t.ui.asked.find((a) => /commit and push/.test(a.title));
    assert.match(q?.title ?? '', /commit and push 2 files \(1 in this commit, 1 already on the branch\)/, t.ui.asked.map((a) => a.title).join('\n'));
    assert.match(q?.detail ?? '', /1 file\(s\) in this commit:\nsrc\/health\.ts[\s\S]*Already on the branch \(committed earlier, pushed with it\), 1 file\(s\):\nsrc\/manual\.ts/);
  } finally {
    w.done();
  }
});

test('J5-11: a gh step that fails after the push is put to the person, and Try again opens the pull request in the same run', async () => {
  const w = makeWorld();
  try {
    const t = rig(w, { listFails: 1, createDrops: 1, answers: [YES, [/failed\. Try again/, true], [/open a pull request/, true]] });
    const r = await t.session.run({ ticketKey: 'ABC-123' });
    assert.equal(r.kind, 'delivered', pipelineResultText(r));
    assert.equal(t.gh.filter((c) => c.args[1] === 'create').length, 2);
    assert.equal(t.gh.filter((c) => c.args[1] === 'list').length, 3, 'the second create looked for the pull request first');
    assert.equal(t.ui.asked.filter((a) => /Try again/.test(a.title)).length, 2);
  } finally {
    w.done();
  }
});

test('J5-12: with several repos a rejected push is put to the person too, and the repos after it are pushed', async () => {
  const pushes: string[] = [];
  let rejects = 1;
  const git = (repo: string) => ({
    currentBranch: async () => ({ kind: 'branch', name: FACTS.branch }),
    defaultBranch: async () => 'main',
    remoteUrl: async () => 'origin-url',
    branchDiff: async () => '',
    diffStat: async () => '',
    push: async () => (pushes.push(repo), repo === 'acme/api' && rejects-- > 0 ? { ok: false, message: 'rejected: sign in again' } : { ok: true }),
  });
  const ui = new ScriptedUi([[/push 2 branches/, true], [/was rejected\. Push again/, true], [/open 2 pull requests/, true]]);
  const r = await deliverMany(
    {
      ui,
      sidecar: { request: async () => ({}) as never },
      storagePath: '<storage>',
      trace: () => undefined,
      publish: { cwd: '.', repo: async () => 'x', settings: () => ({ prTitle: DEFAULT_PR_TITLE, allowWithoutAsking: false }), writeFile: async () => undefined, gh: { run: async (_c: string, a: string[]) => ({ code: 0, stdout: a[1] === 'list' ? '[]' : 'https://ghe.example.test/acme/x/pull/1\n', stderr: '' }) } },
    },
    ['acme/api', 'acme/web'].map((repo) => ({ repo, git: git(repo) as never, ghRepo: async () => `ghe.example.test/${repo}`, facts: FACTS })),
  );
  assert.equal(r.kind, 'delivered', JSON.stringify(r));
  assert.deepEqual(pushes, ['acme/api', 'acme/api', 'acme/web']);
});

test('a criterion met only by handing its work to the product owner is not published as built and tested', () => {
  const reason = 'handed over to PO mode as draft(s) T-1 "Restrict egress": the PO refines and creates them in Jira';
  const body = renderPrBody({ ...FACTS, verdicts: [{ acc: 'ACC-1', met: true, reason: 'the tests show it' }, { acc: 'ACC-2', met: true, reason }] }, '');
  assert.match(body, /\| ACC-1 \| Met \| J\.O\.B\.S \(the tests and the code\)/);
  assert.match(body, /\| ACC-2 \| Handed over, not built here \| - \| handed over to PO mode/);
});
