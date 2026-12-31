// B8/M1: the production adapters, tested with fake process/MCP runners. The
// exact command lines and MCP tool calls they would issue are asserted.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardedRunner, assertBranch, assertRepo, refusalFor, researchRefusalFor } from './allowList.js';
import { GhCodingAgent, buildIssueBody } from './codingAgent.js';
import { markWrite } from '../provenance/marker.js';
import { FakeJira, restIssue } from '../jira/fakeJira.js';
import { FixedStopCheck, FixedRepoResolver, RecordingRunner, RecordingSleeper } from './fakePorts.js';
import { GhGitInspector, MAX_DIFF_BYTES } from './gitInspector.js';
import { McpConnectionToolCaller } from './mcpTools.js';
import { GhRepoResolver, JiraTicketSource } from './ticketSource.js';
import type { PlanDto, TicketDto } from './ports.js';
import { FakeMcpConnection } from '../wizard/fakePorts.js';

const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
const fail = (stderr: string) => ({ code: 1, stdout: '', stderr });

const ticket: TicketDto = {
  id: 'ABC-42',
  title: 'Add a health check',
  description: 'Touch `src/health.ts`.',
  repo: 'example-org/example-repo',
  labels: [],
};
const plan: PlanDto = {
  milestones: [{ name: 'Implement', breakpoint: 'files exist' }],
  planned_files: ['src/health.ts'],
};

// ---------------------------------------------------------------- allow-list

test('the allow-list names gh read/issue-create commands and refuses merge and everything else', () => {
  assert.equal(refusalFor('gh', ['pr', 'view', 'b', '--repo', 'o/r']), undefined);
  assert.equal(refusalFor('gh', ['issue', 'create', '--repo', 'o/r']), undefined);
  assert.equal(refusalFor('gh', ['issue', 'list', '--repo', 'o/r']), undefined);
  assert.match(refusalFor('gh', ['pr', 'merge', '12']) ?? '', /needs the person's click on the Merge button/);
  assert.match(refusalFor('gh', ['issue', 'view', '1', 'merge']) ?? '', /merging is allowed only as the command behind the Merge button/);
  assert.match(refusalFor('curl', ['https://example.invalid']) ?? '', /only 'gh' and 'git'/);
  assert.match(refusalFor('git', ['push']) ?? '', /allow-list/);
  // `repos/o/r` itself is a read the ticket-branch scan makes (fix 61); a repo's other routes stay refused.
  assert.match(refusalFor('gh', ['api', 'repos/o/r/hooks']) ?? '', /allow-list/);
});

test('every branch and path name git accepts is accepted; options, `..`, control characters and force refspecs are not', () => {
  for (const b of ['fix/#123-acentua\u00e7\u00e3o', 'feature/a+b', 'user@host/x', "o'neil/fix", 'a,b=c!(d)']) {
    assert.equal(assertBranch(b), b);
    assert.equal(refusalFor('git', ['push', '--set-upstream', 'origin', b]), undefined, b);
    assert.equal(refusalFor('git', ['diff', `origin/main...${b}`]), undefined, b);
    assert.equal(refusalFor('gh', ['api', '-X', 'POST', `repos/o/r/branches/${encodeURIComponent(b)}/rename`, '-f', `new_name=${b}`]), undefined, b);
    assert.equal(refusalFor('gh', ['api', `repos/o/r/compare/main...${encodeURIComponent(b)}`]), undefined, b);
  }
  for (const b of ['-x', '+main', 'a..b', 'a b', 'a\tb', 'a\nb', 'a:b', 'a~1', 'a^', 'a?', 'a*', 'a[0]', 'a\\b', '/a', 'a/', 'a//b', 'a.', 'a.lock', '.a', 'a/.b', 'a@{1}', '@']) {
    assert.throws(() => assertBranch(b), /refused/, JSON.stringify(b));
    assert.notEqual(refusalFor('git', ['push', '--set-upstream', 'origin', b]), undefined, JSON.stringify(b));
  }
  assert.notEqual(refusalFor('gh', ['api', 'repos/o/r/compare/main...%2E%2E']), undefined);

  const sha = 'a'.repeat(40);
  const dest = (d: string) => researchRefusalFor('git', ['worktree', 'add', '--detach', d, 'origin/fix/#1']);
  for (const d of ['C:\\Users\\example-user\u00e9\\AppData\\Local\\Temp\\jobs-research-a\\api-1', "C:\\Users\\example-user'Neil\\Temp\\a b\\api-1", '/tmp/a&b (1)/api']) {
    assert.equal(dest(d), undefined, d);
    assert.equal(researchRefusalFor('git', ['worktree', 'remove', d]), undefined, d);
  }
  for (const d of ['-d', 'C:\\t\\..\\x', '../x', 'a\nb']) assert.notEqual(dest(d), undefined, JSON.stringify(d));
  for (const f of ['src/\u00fcbersicht.ts', "docs/o'neil notes.md", 'app/[...slug]/p\u00e1gina.tsx', 'a#b/c&d.ts']) {
    assert.equal(researchRefusalFor('git', ['show', `${sha}:${f}`]), undefined, f);
    assert.equal(researchRefusalFor('git', ['blame', '--porcelain', '-L', '1,2', '--', f]), undefined, f);
  }
  for (const f of ['-x', '../x', 'a/../x', 'a\\..\\x', '/etc/x', 'C:/x', ':(top)x', 'a\u0000b']) {
    assert.notEqual(researchRefusalFor('git', ['blame', '--porcelain', '-L', '1,2', '--', f]), undefined, JSON.stringify(f));
  }
});

test('GuardedRunner refuses before reaching the inner runner', async () => {
  const inner = new RecordingRunner(() => ok(''));
  const runner = new GuardedRunner(inner);
  await assert.rejects(runner.run('gh', ['pr', 'merge', '1']), /refused/);
  assert.equal(inner.calls.length, 0);
  await runner.run('gh', ['repo', 'view']);
  assert.equal(inner.calls.length, 1);
});

test('repo and branch arguments that look like options are refused', () => {
  assert.throws(() => assertRepo('--web'), /refused/);
  assert.throws(() => assertRepo('no-slash'), /refused/);
  assert.throws(() => assertBranch('-x'), /refused/);
  assert.throws(() => assertBranch('a..b'), /refused/);
  assert.equal(assertBranch('copilot/fix-1'), 'copilot/fix-1');
});

// ---------------------------------------------------------- ticket source (Jira client)

test('the ticket source reads the issue through the Jira client and maps it', async () => {
  const jira = new FakeJira({ issues: { 'ABC-42': restIssue('ABC-42', { summary: 'Add a health check', description: 'Touch `src/health.ts`.', labels: ['backend'] }) } });
  const got = await new JiraTicketSource(jira, new FixedRepoResolver()).getTicket('ABC-42');
  assert.deepEqual(jira.calls.map((c) => [c.op, c.args.key, c.args.fields]), [['issue', 'ABC-42', ['summary', 'description', 'labels', 'issuetype']]]);
  assert.equal(got.id, 'ABC-42');
  assert.equal(got.title, 'Add a health check');
  assert.equal(got.repo, 'example-org/example-repo');
  assert.deepEqual(got.labels, ['backend']);
  assert.equal(got.description, 'Touch `src/health.ts`.');
});

test('the ticket source tolerates a null description and label objects', async () => {
  const jira = new FakeJira({ issues: { 'ABC-1': { key: 'ABC-1', fields: { summary: 'S', description: null, labels: [{ name: 'security' }] } } } });
  const got = await new JiraTicketSource(jira, new FixedRepoResolver()).getTicket('ABC-1');
  assert.equal(got.title, 'S');
  assert.deepEqual(got.labels, ['security']);
  assert.equal(got.description, '');
});

test('the ticket source rejects a malformed key without calling the tracker', async () => {
  const jira = new FakeJira();
  await assert.rejects(new JiraTicketSource(jira, new FixedRepoResolver()).getTicket('abc; drop'), /not a ticket key/);
  assert.equal(jira.calls.length, 0);
});

test('the ticket source surfaces Jira errors and a mismatched key', async () => {
  const errored = new FakeJira({ fail: { issue: new Error('HTTP 404: Issue does not exist') } });
  await assert.rejects(new JiraTicketSource(errored, new FixedRepoResolver()).getTicket('ABC-9'), /does not exist/);
  const wrong = new FakeJira({ issues: { 'ABC-9': { key: 'ABC-10', fields: { summary: 'x' } } } });
  await assert.rejects(new JiraTicketSource(wrong, new FixedRepoResolver()).getTicket('ABC-9'), /not ABC-9/);
});

test('GhRepoResolver runs `gh repo view` in the workspace, or uses the configured repo', async () => {
  const runner = new RecordingRunner(() => ok('example-org/example-repo\n'));
  const repo = await new GhRepoResolver(runner, '/work/space').resolveRepo();
  assert.equal(repo, 'example-org/example-repo');
  assert.deepEqual(runner.lines, ['gh repo view --json nameWithOwner --jq .nameWithOwner']);
  assert.equal(runner.calls[0].cwd, '/work/space');

  const none = new RecordingRunner(() => fail('not a git repository'));
  assert.equal(await new GhRepoResolver(none, undefined, 'a-org/b-repo').resolveRepo(), 'a-org/b-repo');
  assert.equal(none.calls.length, 0);
  await assert.rejects(new GhRepoResolver(none, undefined).resolveRepo(), /could not tell which GitHub repository/);
});

test('the MCP tool caller does the initialize handshake once, then tools/call', async () => {
  const seen: { method: string; params?: unknown }[] = [];
  const notified: string[] = [];
  const connection = new FakeMcpConnection((method, params) => {
    seen.push({ method, params });
    return { ok: true };
  });
  (connection as unknown as { notify: (m: string) => void }).notify = (m) => notified.push(m);
  const caller = new McpConnectionToolCaller(connection);
  await caller.callTool('jira_get_issue', { issue_key: 'ABC-1' });
  await caller.callTool('jira_get_issue', { issue_key: 'ABC-2' });
  assert.deepEqual(
    seen.map((s) => s.method),
    ['initialize', 'tools/call', 'tools/call'],
  );
  assert.deepEqual(seen[1].params, { name: 'jira_get_issue', arguments: { issue_key: 'ABC-1' } });
  assert.deepEqual(notified, ['notifications/initialized']);
});

// ---------------------------------------------------------------- coding agent

function agentWith(responder: (args: string[]) => { code: number; stdout: string; stderr: string } | undefined, stopped = false) {
  const runner = new RecordingRunner((_c, args) => responder(args));
  const sleeper = new RecordingSleeper();
  const stop = new FixedStopCheck(stopped);
  const agent = new GhCodingAgent(new GuardedRunner(runner), sleeper, stop, { pollIntervalMs: 10_000, stopCheckEveryMs: 5_000 });
  return { agent, runner, sleeper, stop };
}

test('assign creates an issue assigned to @copilot and returns a repo#number handle', async () => {
  const { agent, runner } = agentWith((args) =>
    args[1] === 'list' ? ok('[]') : ok('https://example.invalid/example-org/example-repo/issues/7\n'),
  );
  const { handle } = await agent.assign(ticket, plan, 'live-r1');
  assert.equal(handle, 'example-org/example-repo#7');
  assert.equal(runner.calls.length, 2);
  assert.equal(
    runner.lines[0],
    'gh issue list --repo example-org/example-repo --state open --search [ABC-42] in:title --json number,title --limit 10',
  );
  const args = runner.calls[1].args;
  assert.deepEqual(args.slice(0, 7), ['issue', 'create', '--repo', 'example-org/example-repo', '--title', '[ABC-42] Add a health check', '--body']);
  assert.equal(args[7], markWrite(buildIssueBody(ticket, plan), 'live-r1'));
  assert.match(args[7], /Written by J\.O\.B\.S — run live-r1/);
  assert.deepEqual(args.slice(8), ['--assignee', '@copilot']);
  assert.match(args[7], /Do not merge it/);
});

test('assign refuses a missing or malformed run id before touching gh', async () => {
  const { agent, runner } = agentWith(() => ok('[]'));
  await assert.rejects(agent.assign(ticket, plan, 'bad id!'), /needs a run id/);
  assert.equal(runner.calls.length, 0);
});

test('assign reuses an open issue already titled for the ticket instead of starting a second agent', async () => {
  const { agent, runner } = agentWith(() => ok(JSON.stringify([{ number: 9, title: '[ABC-42] Add a health check' }])));
  const { handle } = await agent.assign(ticket, plan, 'live-r1');
  assert.equal(handle, 'example-org/example-repo#9');
  assert.equal(runner.calls.length, 1, 'no issue create when one is already open');
});

test('assign reports a gh failure and refuses a malformed repo', async () => {
  const { agent } = agentWith(() => fail('boom'));
  await assert.rejects(agent.assign(ticket, plan, 'live-r1'), /gh issue create failed: boom/);
  await assert.rejects(agent.assign({ ...ticket, repo: '--x' }, plan, 'live-r1'), /refused/);
});

test('poll waits in stop-checked slices, then reports pending when no PR is linked', async () => {
  const { agent, runner, sleeper } = agentWith(() => ok(JSON.stringify({ state: 'OPEN', closedByPullRequestsReferences: [] })));
  const result = await agent.poll('example-org/example-repo#7');
  assert.deepEqual(result, { status: 'pending' });
  assert.deepEqual(sleeper.sleeps, [5_000, 5_000]);
  assert.deepEqual(runner.lines, ['gh issue view 7 --repo example-org/example-repo --json state,closedByPullRequestsReferences']);
});

test('poll reports pr_opened with the PR url and branch once a PR is linked', async () => {
  const { agent, runner } = agentWith((args) =>
    args[0] === 'issue'
      ? ok(JSON.stringify({ state: 'OPEN', closedByPullRequestsReferences: [{ number: 12 }] }))
      : ok(JSON.stringify({ headRefName: 'copilot/fix-7', url: 'https://example.invalid/pr/12', state: 'OPEN' })),
  );
  const result = await agent.poll('example-org/example-repo#7');
  assert.deepEqual(result, { status: 'pr_opened', pr_url: 'https://example.invalid/pr/12', branch: 'copilot/fix-7' });
  assert.equal(runner.lines[1], 'gh pr view 12 --repo example-org/example-repo --json headRefName,url,state');
});

test('poll reports failure for a closed issue with no PR and for a closed PR', async () => {
  const closedIssue = agentWith(() => ok(JSON.stringify({ state: 'CLOSED', closedByPullRequestsReferences: [] })));
  assert.equal((await closedIssue.agent.poll('example-org/example-repo#7')).status, 'failed');
  const closedPr = agentWith((args) =>
    args[0] === 'issue'
      ? ok(JSON.stringify({ state: 'OPEN', closedByPullRequestsReferences: [{ number: 3 }] }))
      : ok(JSON.stringify({ headRefName: 'b', url: 'u', state: 'CLOSED' })),
  );
  assert.equal((await closedPr.agent.poll('example-org/example-repo#7')).status, 'failed');
});

test('poll returns pending immediately, running nothing, when the kill switch is latched', async () => {
  const { agent, runner } = agentWith(() => ok('{}'), true);
  assert.deepEqual(await agent.poll('example-org/example-repo#7'), { status: 'pending' });
  assert.equal(runner.calls.length, 0);
});

test('poll rejects a handle that is not repo#number', async () => {
  const { agent } = agentWith(() => ok('{}'));
  await assert.rejects(agent.poll('nonsense'), /not a coding-agent handle/);
});

// ---------------------------------------------------------------- git inspector

test('the git inspector reads commits, files and the diff through gh pr view/diff', async () => {
  const runner = new RecordingRunner((_c, args) => {
    if (args[0] === 'pr' && args[1] === 'diff') return ok('+ added line\n');
    if (args.includes('commits')) return ok(JSON.stringify({ commits: [{ oid: 'abcdef1234', messageHeadline: 'add health' }] }));
    if (args.includes('files')) return ok(JSON.stringify({ files: [{ path: 'src/health.ts' }] }));
    return ok(JSON.stringify({ headRefName: 'copilot/fix-7' }));
  });
  const git = new GhGitInspector(new GuardedRunner(runner));
  assert.equal(await git.branchExists('example-org/example-repo', 'copilot/fix-7'), true);
  assert.deepEqual(await git.commits('example-org/example-repo', 'copilot/fix-7'), ['abcdef1 add health']);
  assert.deepEqual(await git.diffFiles('example-org/example-repo', 'copilot/fix-7'), ['src/health.ts']);
  assert.equal(await git.diffContent('example-org/example-repo', 'copilot/fix-7'), '+ added line\n');
  assert.deepEqual(runner.lines, [
    'gh pr view copilot/fix-7 --repo example-org/example-repo --json headRefName',
    'gh pr view copilot/fix-7 --repo example-org/example-repo --json commits',
    'gh pr view copilot/fix-7 --repo example-org/example-repo --json files',
    'gh pr diff copilot/fix-7 --repo example-org/example-repo',
  ]);
});

test('a branch with no pull request is "does not exist" with empty commits/files/diff, not an error', async () => {
  const runner = new RecordingRunner(() => fail('no pull requests found for branch "gone"'));
  const git = new GhGitInspector(runner);
  assert.equal(await git.branchExists('example-org/example-repo', 'gone'), false);
  assert.deepEqual(await git.commits('example-org/example-repo', 'gone'), []);
  assert.deepEqual(await git.diffFiles('example-org/example-repo', 'gone'), []);
  assert.equal(await git.diffContent('example-org/example-repo', 'gone'), '');
});

test('a real gh failure is an error, and an oversized diff fails closed', async () => {
  const broken = new GhGitInspector(new RecordingRunner(() => fail('HTTP 500')));
  await assert.rejects(broken.branchExists('example-org/example-repo', 'b'), /gh pr view failed/);
  const huge = new GhGitInspector(new RecordingRunner(() => ok('x'.repeat(MAX_DIFF_BYTES + 1))));
  await assert.rejects(huge.diffContent('example-org/example-repo', 'b'), /too large to scan/);
});
