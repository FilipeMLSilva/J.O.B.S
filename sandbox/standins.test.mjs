// Self-tests of the stand-ins: they must refuse and journal exactly what the field conditions say.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mcpSession, runScript, scratch } from './lib/selftest.mjs';

const copilot = (args, o = {}) => runScript('bin/copilot.mjs', args, o);
const gh = (args, o = {}) => runScript('bin/gh.mjs', args, o);

function modelFile(entries) {
  const s = scratch();
  const f = path.join(s.dir, 'model.jsonl');
  fs.writeFileSync(f, entries.map((e) => JSON.stringify(e)).join('\n'));
  return { s, f };
}

test('copilot: an unknown flag exits 2 with "unknown option" and is journalled', () => {
  const r = copilot(['-s', '--yolo'], { input: 'x' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown option '--yolo'/);
  assert.equal(r.journal[0].unknownFlag, '--yolo');
});

test('copilot: a list option without = is refused (J12 form rule)', () => {
  const r = copilot(['--available-tools', 'view'], { input: 'x' });
  assert.equal(r.status, 2);
});

test('copilot: the flags real CLIs take are accepted', () => {
  const { s, f } = modelFile([{ match: '.', answer: 'hi' }]);
  const r = copilot(['-s', '--no-ask-user', '--model', 'm', '--output-format', 'json', '--allow-tool=shell(git)', '--deny-tool=shell(rm)', '--available-tools=view', '--disable-builtin-mcps', '--add-dir', '.'], { input: 'prompt', s, env: { JOBS_SANDBOX_MODEL: f } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'hi');
});

test('copilot: an empty --available-tools= is journalled as a finding (J12)', () => {
  const { s, f } = modelFile([{ match: '.', answer: 'ok' }]);
  const r = copilot(['-s', '--available-tools='], { input: 'p', s, env: { JOBS_SANDBOX_MODEL: f } });
  assert.match(r.journal[0].finding, /available-tools/);
});

test('copilot: answers from the first matching entry, with `bulk` narration BEFORE the answer (J9)', () => {
  const { s, f } = modelFile([{ match: 'rename', answer: '{"a":1}', bulk: 120000 }, { match: '.', answer: 'other' }]);
  const r = copilot(['-s'], { input: 'please rename it', s, env: { JOBS_SANDBOX_MODEL: f } });
  assert.ok(r.stdout.length > 120000);
  assert.ok(r.stdout.trimEnd().endsWith('{"a":1}'));
});

test('copilot: edits are applied in the cwd, and ticket text is detected without being stored', () => {
  const { s, f } = modelFile([{ match: '.', answer: 'done', edits: [{ path: 'src/x.js', content: 'x' }] }]);
  const r = copilot(['-s'], { input: 'SECRET-MARKER-1', s, env: { JOBS_SANDBOX_MODEL: f, JOBS_SANDBOX_TICKET_MARKER: 'SECRET-MARKER-1' } });
  assert.equal(fs.readFileSync(path.join(s.dir, 'src', 'x.js'), 'utf8'), 'x');
  assert.equal(r.journal[0].carriesTicket, true);
  assert.ok(!JSON.stringify(r.journal).includes('SECRET-MARKER-1'));
});

test('copilot: an unscripted prompt exits 1 and is a finding', () => {
  const r = copilot(['-s'], { input: 'nothing matches' });
  assert.equal(r.status, 1);
  assert.match(r.journal[0].finding, /unscripted/);
});

test('gh: the assignable-actors probe needs --hostname <GHE host> and returns NO copilot actor (J1)', () => {
  const q = 'query=query{repository{suggestedActors(capabilities:[CAN_BE_ASSIGNED]){nodes{login}}}}';
  const bad = gh(['api', 'graphql', '-f', q]);
  assert.equal(bad.status, 1);
  const good = gh(['api', 'graphql', '--hostname', 'ghe.example.test', '-f', q, '-F', 'owner=acme', '-F', 'name=widget-api']);
  assert.equal(good.status, 0);
  const logins = JSON.parse(good.stdout).data.repository.suggestedActors.nodes.map((n) => n.login);
  assert.ok(logins.length > 0);
  assert.ok(!logins.some((l) => /copilot/i.test(l)));
  assert.equal(good.journal[0].probe, 'suggestedActors');
});

test('gh: a bare repo name is not an owner/name reference (J2); HOST/owner/name is accepted', () => {
  const bare = gh(['issue', 'list', '--repo', 'widget-api']);
  assert.equal(bare.status, 1);
  assert.match(bare.stderr, /is not an 'owner\/name' repo reference/);
  assert.equal(gh(['issue', 'list', '--repo', 'ghe.example.test/acme/widget-api']).status, 0);
});

test('gh: assigning @copilot fails; merging is journalled as a violation', () => {
  const a = gh(['issue', 'create', '--repo', 'acme/widget-api', '--title', 't', '--assignee', '@copilot']);
  assert.equal(a.status, 1);
  assert.match(a.stderr, /'copilot' is not an assignable actor/);
  const m = gh(['pr', 'merge', '7', '--repo', 'acme/widget-api']);
  assert.equal(m.status, 1);
  assert.match(m.journal[0].violation, /merge/);
});

test('gh: pr create records the PR and returns a URL on the GHE host', () => {
  const r = gh(['pr', 'create', '--repo', 'ghe.example.test/acme/widget-api', '--title', 'T', '--head', 'feature/ABC-1-x', '--base', 'develop']);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /^https:\/\/ghe\.example\.test\/acme\/widget-api\/pull\/1/);
});

const ticketFile = (() => {
  const s = scratch();
  const f = path.join(s.dir, 'ticket.json');
  fs.writeFileSync(f, JSON.stringify({ key: 'ABC-1', summary: 'Do a thing', description: 'desc', labels: ['x'] }));
  return f;
})();

test('mcp: with no tokens, neither jira_* nor confluence_* tools are listed', async () => {
  const { responses } = await mcpSession({}, [['initialize', {}], ['tools/list', {}]]);
  assert.deepEqual(responses.get(2).result.tools, []);
});

test('mcp: only the Jira token -> jira_* tools and NO confluence_* tools', async () => {
  const { responses } = await mcpSession({ JIRA_PERSONAL_TOKEN: 't' }, [['initialize', {}], ['tools/list', {}]]);
  const names = responses.get(2).result.tools.map((t) => t.name);
  assert.ok(names.includes('jira_get_issue'));
  assert.ok(!names.some((n) => n.startsWith('confluence_')));
});

test('mcp: both tokens -> both families', async () => {
  const { responses } = await mcpSession({ JIRA_PERSONAL_TOKEN: 't', CONFLUENCE_PERSONAL_TOKEN: 'c' }, [['initialize', {}], ['tools/list', {}]]);
  const names = responses.get(2).result.tools.map((t) => t.name);
  assert.ok(names.some((n) => n.startsWith('confluence_')) && names.some((n) => n.startsWith('jira_')));
});

test('mcp: an array `fields` is rejected (J10) and journalled; a string works and the answer is FLAT', async () => {
  const env = { JIRA_PERSONAL_TOKEN: 't', JOBS_SANDBOX_TICKET: ticketFile };
  const { responses, journal } = await mcpSession(env, [
    ['initialize', {}],
    ['tools/call', { name: 'jira_get_issue', arguments: { issue_key: 'ABC-1', fields: ['summary'] } }],
    ['tools/call', { name: 'jira_get_issue', arguments: { issue_key: 'ABC-1', fields: 'summary,description' } }],
  ]);
  assert.equal(responses.get(2).result.isError, true);
  assert.ok(journal.some((j) => /J10/.test(j.finding ?? '')));
  const issue = JSON.parse(responses.get(3).result.content[0].text);
  assert.equal(issue.summary, 'Do a thing');
  assert.equal(issue.fields, undefined);
});

test('mcp: a write tool is journalled with write:true', async () => {
  const { journal } = await mcpSession({ JIRA_PERSONAL_TOKEN: 't' }, [['initialize', {}], ['tools/call', { name: 'jira_add_comment', arguments: { issue_key: 'ABC-1', body: 'x' } }]]);
  assert.ok(journal.some((j) => j.tool === 'jira_add_comment' && j.write === true));
});

test('mcp: confluence tools are unknown calls when its token is missing', async () => {
  const { responses } = await mcpSession({ JIRA_PERSONAL_TOKEN: 't' }, [['initialize', {}], ['tools/call', { name: 'confluence_search', arguments: { query: 'x' } }]]);
  assert.equal(responses.get(2).error.code, -32602);
});

test('copilot: a read-only checker (view, grep, glob with --add-dir) is not a J16 finding; a checker with --allow-tool or no --add-dir is a J6 finding', () => {
  const { s, f } = modelFile([{ match: '.', answer: 'hi' }]);
  const ok = copilot(['-s', '--no-ask-user', '--available-tools=view,grep,glob', '--add-dir', '.'], { input: 'p', s, env: { JOBS_SANDBOX_MODEL: f } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.journal[0].finding, undefined);
  const shell = copilot(['-s', '--no-ask-user', '--available-tools=view,grep,glob', '--allow-tool=shell(git)', '--add-dir', '.'], { input: 'p', s, env: { JOBS_SANDBOX_MODEL: f } });
  assert.match(shell.journal.at(-1).finding, /^J6:/);
  const blind = copilot(['-s', '--no-ask-user', '--available-tools=view,grep,glob'], { input: 'p', s, env: { JOBS_SANDBOX_MODEL: f } });
  assert.match(blind.journal.at(-1).finding, /^J6:.*--add-dir/);
  const editor = copilot(['-s', '--no-ask-user', '--available-tools=view,edit', '--add-dir', '.'], { input: 'p', s, env: { JOBS_SANDBOX_MODEL: f } });
  assert.match(editor.journal.at(-1).finding, /^J16/);
});

// ---- the inbox feed's additions (N01 to N04) --------------------------------------------------------------------

function inboxWorld(frames, extra = {}) {
  const s = scratch();
  const dir = path.join(s.dir, 'scn');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'model.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'gh-world.json'), JSON.stringify({ me: 'alice-dev', pollInterval: 60, frames, ...extra }));
  return { s, env: { JOBS_SANDBOX_MODEL: path.join(dir, 'model.jsonl') }, dir };
}
const api = (w, args) => gh(['api', '--include', '--hostname', 'ghe.example.test', ...args], { s: w.s, env: w.env });
const frame0 = { lastModified: 'Wed, 07 Oct 2026 08:00:00 GMT', threads: [{ number: 7, reason: 'author', updated_at: '2026-10-07T08:00:00Z' }], prs: { 7: { title: 't', state: 'open', author: 'alice-dev', head: 'a'.repeat(40), comments: [], reviews: [], checks: [] } } };

test('gh api: /notifications answers 304 to a matching If-Modified-Since, a resource answers 304 to its ETag, both journalled', () => {
  const w = inboxWorld([frame0]);
  const first = api(w, ['notifications?all=true']);
  assert.equal(first.status, 0);
  assert.match(first.stdout, /^HTTP\/2\.0 200 OK/);
  assert.match(first.stdout, /Last-Modified: Wed, 07 Oct 2026 08:00:00 GMT/);
  const second = api(w, ['-H', 'If-Modified-Since: Wed, 07 Oct 2026 08:00:00 GMT', 'notifications?all=true']);
  assert.equal(second.status, 1, 'a non-2xx exits 1 like gh, with the headers still on stdout');
  assert.match(second.stdout, /^HTTP\/2\.0 304 Not Modified/);
  const pull = api(w, ['repos/acme/widget-api/pulls/7']);
  const etag = /Etag: (".*")/.exec(pull.stdout)[1];
  const again = api(w, ['-H', `If-None-Match: ${etag}`, 'repos/acme/widget-api/pulls/7']);
  assert.match(again.stdout, /^HTTP\/2\.0 304/);
  assert.deepEqual(again.journal.filter((j) => j.api === 'notifications').map((j) => j.status), [200, 304]);
});

test('gh api: a frame can answer 429 with Retry-After, the frame advances per /notifications request, and compare is served', () => {
  const w = inboxWorld([frame0, { lastModified: 'x', status: 429, retryAfter: 7, threads: [], prs: {} }], { compares: { 'aaaaaaa...bbbbbbb': { total_commits: 1, commits: [], files: [] } } });
  api(w, ['notifications']);
  const limited = api(w, ['notifications']);
  assert.match(limited.stdout, /^HTTP\/2\.0 429/);
  assert.match(limited.stdout, /Retry-After: 7/);
  const cmp = api(w, ['repos/acme/widget-api/compare/aaaaaaa...bbbbbbb']);
  assert.match(cmp.stdout, /"total_commits":1/);
});

test('gh api: the wrong or missing host is a finding, like graphql', () => {
  const w = inboxWorld([frame0]);
  const none = gh(['api', '--include', 'notifications'], { s: w.s, env: w.env });
  assert.equal(none.status, 1);
  assert.match(none.journal.at(-1).finding, /without --hostname/);
});

test('mcp: with a board.json, jira_search answers the sprint, the 7-day window and "mine"; the sprint search advances the frame; errors are a tool error', async () => {
  const w = inboxWorld([frame0]);
  const mk = (key, status, assignee, over = {}) => ({ key, summary: key, status, assignee, sprint: true, updatedDaysAgo: 3, createdDaysAgo: 30, ...over });
  fs.writeFileSync(path.join(w.dir, 'board.json'), JSON.stringify({ me: 'Alice Dev', frames: [{ tickets: [mk('ABC-1', 'To Do', 'Alice Dev'), mk('ABC-2', 'Backlog', null, { sprint: false, createdDaysAgo: 1 }), mk('ABC-3', 'Done', 'Bob', { sprint: false, updatedDaysAgo: 20 })] }, { error: 'boom' }] }));
  fs.writeFileSync(path.join(w.dir, 'ticket.json'), JSON.stringify({ key: 'ABC-1', summary: 'x' }));
  const call = (jql) => ['tools/call', { name: 'jira_search', arguments: { jql, fields: 'summary,status' } }];
  const { responses, journal } = await mcpSession({ JIRA_PERSONAL_TOKEN: 't', JOBS_SANDBOX_MODEL: w.env.JOBS_SANDBOX_MODEL, JOBS_SANDBOX_TICKET: path.join(w.dir, 'ticket.json') }, [
    ['initialize', {}],
    call('project = ABC AND sprint in openSprints()'),
    call('project = ABC AND (updated >= -7d OR created >= -7d)'),
    call('assignee = currentUser() ORDER BY updated DESC'),
    call('project = ABC AND sprint in openSprints()'),
  ]);
  const keys = (id) => JSON.parse(responses.get(id).result.content[0].text).issues.map((i) => i.key);
  assert.deepEqual(keys(2), ['ABC-1']);
  assert.deepEqual(keys(3), ['ABC-1', 'ABC-2']);
  assert.deepEqual(keys(4), ['ABC-1']);
  assert.equal(responses.get(5).result.isError, true, 'the second frame is a failed search');
  assert.equal(JSON.parse(responses.get(2).result.content[0].text).issues[0].status, 'To Do', 'flat shape: status is a string');
  assert.equal(journal.filter((j) => j.event === 'board').length, 3);
});

test('mcp: JIRA_DC_CONTEXT_PATH serves Jira only under that context path; elsewhere an HTML 404, and Confluence is unaffected', async () => {
  const call = (url) =>
    mcpSession({ JIRA_PERSONAL_TOKEN: 't', CONFLUENCE_PERSONAL_TOKEN: 'c', JIRA_DC_CONTEXT_PATH: '/jira', JIRA_URL: url, CONFLUENCE_URL: 'https://c.example.test' }, [
      ['initialize', {}],
      ['tools/call', { name: 'jira_get_all_projects', arguments: {} }],
      ['tools/call', { name: 'confluence_search', arguments: { query: 'x', limit: 1 } }],
    ]);
  const plain = await call('https://j.example.test/');
  assert.equal(plain.responses.get(2).result.isError, true);
  assert.match(plain.responses.get(2).result.content[0].text, /<html>.*404 Not Found/is);
  assert.ok(plain.journal.some((j) => j.error === 'wrong context path' && j.url === 'https://j.example.test/'));
  assert.equal(plain.responses.get(3).result.isError, undefined);
  const under = await call('https://j.example.test/jira/');
  assert.equal(under.responses.get(2).result.isError, undefined);
  assert.equal(JSON.parse(under.responses.get(2).result.content[0].text)[0].key, 'ABC');
});

test('mcp: without a context-path variable the URL is ignored, as before', async () => {
  const { responses } = await mcpSession({ JIRA_PERSONAL_TOKEN: 't', JIRA_URL: 'https://anywhere.example.test' }, [['initialize', {}], ['tools/call', { name: 'jira_get_all_projects', arguments: {} }]]);
  assert.equal(responses.get(2).result.isError, undefined);
});

const REPO = 'ghe.example.test/acme/widget-api';
const create = (head, extra = []) => ['pr', 'create', '--repo', REPO, '--base', 'main', '--head', head, '--title', '[ABC-1] - Do a `thing`', '--body', '## Summary\n\nline two\n\n- ACC-1: met', ...extra];

test('gh: pr create journals the full title, body, base and head (so a scenario can read what was sent)', () => {
  const r = gh(create('feature/ABC-1-x'));
  assert.equal(r.status, 0, r.stderr);
  const e = r.journal[0];
  assert.equal(e.title, '[ABC-1] - Do a `thing`');
  assert.equal(e.body, '## Summary\n\nline two\n\n- ACC-1: met');
  assert.equal(e.base, 'main');
  assert.equal(e.head, 'feature/ABC-1-x');
});

test('gh: a second pr create for a head that already has an open PR fails like gh does and is a finding', () => {
  const first = gh(create('feature/ABC-1-x'));
  const again = gh(create('feature/ABC-1-x'), { s: first.s });
  assert.equal(again.status, 1);
  assert.match(again.stderr, /a pull request for branch "feature\/ABC-1-x" into branch "main" already exists/);
  assert.match(again.journal.at(-1).finding, /duplicate/);
});

test('gh: --hostname on a pr command is an unknown flag (the host rides inside --repo; --hostname is for gh api)', () => {
  const r = gh(create('feature/ABC-1-x', ['--hostname', 'ghe.example.test']));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /unknown flag: --hostname/);
  assert.equal(r.journal[0].unknownFlag, 'gh pr create --hostname');
});

test('gh: pr list --head --state --json finds the open PR for a branch (reuse), and nothing for another branch', () => {
  const made = gh(create('feature/ABC-1-x'));
  const list = (head, s) => gh(['pr', 'list', '--repo', REPO, '--head', head, '--state', 'open', '--json', 'number,url,title', '--limit', '1'], { s });
  const hit = JSON.parse(list('feature/ABC-1-x', made.s).stdout);
  assert.deepEqual(hit, [{ number: 1, url: `https://ghe.example.test/acme/widget-api/pull/1`, title: '[ABC-1] - Do a `thing`' }]);
  assert.deepEqual(JSON.parse(list('feature/ABC-2-y', made.s).stdout), []);
});

test('gh: pr view <branch|number> --json answers one PR, and fails for an unknown branch', () => {
  const made = gh(create('feature/ABC-1-x'));
  const byBranch = gh(['pr', 'view', 'feature/ABC-1-x', '--repo', REPO, '--json', 'url,headRefName'], { s: made.s });
  assert.deepEqual(JSON.parse(byBranch.stdout), { url: 'https://ghe.example.test/acme/widget-api/pull/1', headRefName: 'feature/ABC-1-x' });
  const byNumber = gh(['pr', 'view', '1', '--repo', REPO, '--json', 'title'], { s: made.s });
  assert.deepEqual(JSON.parse(byNumber.stdout), { title: '[ABC-1] - Do a `thing`' });
  assert.equal(gh(['pr', 'view', 'nope', '--repo', REPO], { s: made.s }).status, 1);
});

// ---------------------------------------------------------------------------------------------- the runner's scenario discovery

test('runner: scenarios are found by their scenario.json, not by their names', async () => {
  const { scanScenarios, listScenarios } = await import('./run.mjs');
  const root = fs.mkdtempSync(path.join(scratch().dir, 'scn-'));
  for (const n of ['z99-odd-family', 'a01-first', 'weird name']) {
    fs.mkdirSync(path.join(root, n));
    fs.writeFileSync(path.join(root, n, 'scenario.json'), '{}');
  }
  fs.writeFileSync(path.join(root, 'README.md'), 'a file, not a scenario');
  assert.deepEqual(listScenarios(root), ['a01-first', 'weird name', 'z99-odd-family']);
  fs.mkdirSync(path.join(root, 'i01-forgot-the-json'));
  assert.deepEqual(scanScenarios(root).missing, ['i01-forgot-the-json']);
  assert.throws(() => listScenarios(root), /without a scenario\.json: i01-forgot-the-json/);
});

test('runner: the real scenarios/ directory has no directory without a scenario.json', async () => {
  const { scanScenarios } = await import('./run.mjs');
  const { found, missing } = scanScenarios();
  assert.deepEqual(missing, []);
  assert.ok(found.length > 0);
});

// ---- the GraphQL PR list, `gh auth token`, and the loopback relay J.O.B.S's own GitHub client talks to ----------------------

import { startGhRelay } from './lib/ghRelay.mjs';

function viewerWorldDir() {
  const s = scratch();
  fs.mkdirSync(s.dir, { recursive: true });
  const world = {
    me: 'alice-dev',
    repos: {
      'acme/widget-api': {
        prs: {
          12: { title: 'Mine', author: 'alice-dev', head: 'aaa1111', headRef: 'feature/ABC-1', createdDaysAgo: 5, requested: ['bob-dev'], reviews: [{ id: 1, user: 'bob-dev', state: 'changes_requested' }, { id: 2, user: 'alice-dev', state: 'commented' }], comments: [{ id: 5, user: 'alice-dev', body: 'x' }], labels: ['bug'], checks: [{ name: 'lint', status: 'completed', conclusion: 'failure' }, { name: 'build', status: 'in_progress', conclusion: null }] },
          14: { title: 'Draft with conflicts', author: 'carol', head: 'bbb2222', draft: true, mergeable: false, mergeableState: 'dirty', createdDaysAgo: 1 },
        },
      },
    },
  };
  fs.writeFileSync(path.join(s.dir, 'viewer-world.json'), JSON.stringify(world));
  return { s, env: { JOBS_SANDBOX_MODEL: path.join(s.dir, 'model.jsonl') } };
}

test('gh api graphql: the PR-list query is served from the viewer world in GitHub\'s shape, one call, journalled with the repo', () => {
  const w = viewerWorldDir();
  const q = 'query($owner:String!,$name:String!,$after:String){ viewer{login} repository(owner:$owner,name:$name){ pullRequests(states:OPEN,first:50,after:$after){ nodes{ number } } } }';
  const r = gh(['api', 'graphql', '--hostname', 'ghe.example.test', '-f', `query=${q}`, '-F', 'owner=acme', '-F', 'name=widget-api'], { s: w.s, env: w.env });
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout).data;
  assert.equal(data.viewer.login, 'alice-dev');
  const nodes = data.repository.pullRequests.nodes;
  assert.deepEqual(nodes.map((n) => n.number), [12, 14]);
  const mine = nodes[0];
  assert.equal(mine.author.login, 'alice-dev');
  assert.equal(mine.reviewDecision, 'CHANGES_REQUESTED');
  assert.deepEqual(mine.latestOpinionatedReviews.nodes.map((x) => x.state), ['CHANGES_REQUESTED']);
  assert.equal(mine.commits.nodes[0].commit.statusCheckRollup.state, 'FAILURE');
  assert.deepEqual(mine.labels.nodes, [{ name: 'bug' }]);
  assert.equal(nodes[1].mergeable, 'CONFLICTING');
  assert.equal(nodes[1].isDraft, true);
  assert.equal(r.journal.at(-1).graphql, 'acme/widget-api');
  const missing = gh(['api', 'graphql', '--hostname', 'ghe.example.test', '-f', `query=${q}`, '-F', 'owner=acme', '-F', 'name=nope'], { s: w.s, env: w.env });
  assert.match(JSON.parse(missing.stdout).errors[0].message, /Could not resolve to a Repository/);
});

test('gh auth token: the GHE host gets a stand-in token; another host is a finding', () => {
  const ok = gh(['auth', 'token', '--hostname', 'ghe.example.test']);
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), 'sbx-gh-token');
  const bad = gh(['auth', 'token', '--hostname', 'github.com']);
  assert.equal(bad.status, 1);
  assert.match(bad.journal.at(-1).finding, /not the GHE host/);
});

test('relay: no bearer token is a 401; GET is served by the gh stand-in with its ETag and 304; POST /api/graphql reaches the PR list', async () => {
  const w = viewerWorldDir();
  const env = { ...process.env, JOBS_SANDBOX_JOURNAL: w.s.journal, JOBS_SANDBOX_STATE: w.s.state, ...w.env };
  const relay = await startGhRelay(env);
  try {
    const anon = await fetch(`${relay.url}/api/v3/user`);
    assert.equal(anon.status, 401);
    const auth = { authorization: 'Bearer t' };
    const user = await fetch(`${relay.url}/api/v3/user`, { headers: auth });
    assert.equal(user.status, 200);
    assert.deepEqual(await user.json(), { login: 'alice-dev' });
    const etag = user.headers.get('etag');
    assert.ok(etag);
    const again = await fetch(`${relay.url}/api/v3/user`, { headers: { ...auth, 'if-none-match': etag } });
    assert.equal(again.status, 304);
    const gql = await fetch(`${relay.url}/api/graphql`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ query: 'pullRequests(states:OPEN,first:50)', variables: { owner: 'acme', name: 'widget-api', after: null } }) });
    assert.equal(gql.status, 200);
    assert.equal((await gql.json()).data.repository.pullRequests.nodes.length, 2);
    const missing = await fetch(`${relay.url}/api/v3/repos/acme/widget-api/pulls/99`, { headers: auth });
    assert.equal(missing.status, 404);
  } finally {
    await relay.close();
  }
});

// ---- the Jira REST stand-in (the same scenario files as the MCP stand-in, over loopback HTTP) ----

import { startJiraRest } from './lib/jiraRest.mjs';
import { readJournal } from './lib/journal.mjs';

function jiraWorld(extra = {}) {
  const s = scratch();
  fs.mkdirSync(s.state, { recursive: true });
  const ticket = path.join(s.state, 'ticket.json');
  fs.writeFileSync(ticket, JSON.stringify({ key: 'ABC-103', summary: 'Add retries', description: 'h2. Why\n* flaky', status: 'To Do', labels: ['api'] }));
  fs.writeFileSync(path.join(s.dir, 'jira-world.json'), JSON.stringify({ viewerWrites: true, transitions: { default: [{ id: '21', name: 'In Progress' }, { id: '31', name: 'Done' }] }, created: { key: 'ABC-901' }, ...extra }));
  const env = { ...process.env, JOBS_SANDBOX_JOURNAL: s.journal, JOBS_SANDBOX_STATE: s.state, JOBS_SANDBOX_TICKET: ticket, JOBS_SANDBOX_MODEL: path.join(s.dir, 'model.jsonl'), JOBS_JIRA_PAT: 'sbx-pat' };
  return { s, env };
}
const bearer = { authorization: 'Bearer sbx-pat', accept: 'application/json' };

test('jira rest: no token or a wrong one is a 401; with it, /myself, /project, /serverInfo and /field answer; /field has the Acceptance Criteria field', async () => {
  const w = jiraWorld();
  const jira = await startJiraRest(w.env);
  try {
    assert.equal((await fetch(`${jira.url}/rest/api/2/myself`)).status, 401);
    assert.equal((await fetch(`${jira.url}/rest/api/2/myself`, { headers: { authorization: 'Bearer nope' } })).status, 401);
    assert.equal((await (await fetch(`${jira.url}/rest/api/2/myself`, { headers: bearer })).json()).name, 'sandbox.user');
    assert.equal((await (await fetch(`${jira.url}/rest/api/2/project`, { headers: bearer })).json())[0].key, 'ABC');
    assert.equal((await (await fetch(`${jira.url}/rest/api/2/serverInfo`, { headers: bearer })).json()).deploymentType, 'Server');
    const fields = await (await fetch(`${jira.url}/rest/api/2/field`, { headers: bearer })).json();
    assert.ok(fields.some((f) => f.name === 'Acceptance Criteria' && f.custom));
  } finally {
    await jira.close();
  }
});

test('jira rest: the issue is the nested REST shape, a search answers from the world file, an unknown key is a Jira-style 404', async () => {
  const w = jiraWorld({ search: [{ match: 'text ~', issues: [{ key: 'ABC-200', summary: 'Retry thing', status: 'To Do' }] }] });
  const jira = await startJiraRest(w.env);
  try {
    const issue = await (await fetch(`${jira.url}/rest/api/2/issue/ABC-103`, { headers: bearer })).json();
    assert.equal(issue.fields.summary, 'Add retries');
    assert.equal(issue.fields.status.name, 'To Do');
    assert.deepEqual(issue.fields.labels, ['api']);
    const found = await (await fetch(`${jira.url}/rest/api/2/search?jql=${encodeURIComponent('project = ABC AND text ~ "retry"')}&startAt=0&maxResults=10`, { headers: bearer })).json();
    assert.equal(found.total, 1);
    assert.equal(found.issues[0].key, 'ABC-200');
    const missing = await fetch(`${jira.url}/rest/api/2/issue/ABC-999`, { headers: bearer });
    assert.equal(missing.status, 404);
    assert.match((await missing.json()).errorMessages[0], /does not exist/);
  } finally {
    await jira.close();
  }
});

test('jira rest: writes change what later reads see and are journalled (viewer-approved when the world says so); a bad transition id is a 400', async () => {
  const w = jiraWorld();
  const jira = await startJiraRest(w.env);
  const json = { ...bearer, 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(`${jira.url}/rest/api/2/issue/ABC-103/assignee`, { method: 'PUT', headers: json, body: JSON.stringify({ name: 'alice' }) })).status, 204);
    assert.equal((await fetch(`${jira.url}/rest/api/2/issue/ABC-103/transitions`, { method: 'POST', headers: json, body: JSON.stringify({ transition: { id: '99' } }) })).status, 400);
    assert.equal((await fetch(`${jira.url}/rest/api/2/issue/ABC-103/transitions`, { method: 'POST', headers: json, body: JSON.stringify({ transition: { id: '21' }, update: { comment: [{ add: { body: 'moved\n----\n_Written by J.O.B.S — run r1_' } }] } }) })).status, 204);
    assert.equal((await fetch(`${jira.url}/rest/api/2/issue/ABC-103/comment`, { method: 'POST', headers: json, body: JSON.stringify({ body: 'hello' }) })).status, 201);
    assert.equal((await fetch(`${jira.url}/rest/api/2/issue/ABC-103`, { method: 'PUT', headers: json, body: JSON.stringify({ update: { description: [{ set: 'new text' }] } }) })).status, 204);
    const created = await fetch(`${jira.url}/rest/api/2/issue`, { method: 'POST', headers: json, body: JSON.stringify({ fields: { project: { key: 'ABC' }, summary: 'S', issuetype: { name: 'Story' }, description: 'D' } }) });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).key, 'ABC-901');
    assert.equal((await fetch(`${jira.url}/rest/api/2/issue/ABC-103/worklog`, { method: 'POST', headers: json, body: JSON.stringify({ timeSpent: '1h', comment: 'work' }) })).status, 201);
    const now = await (await fetch(`${jira.url}/rest/api/2/issue/ABC-103`, { headers: bearer })).json();
    assert.equal(now.fields.assignee.name, 'alice');
    assert.equal(now.fields.status.name, 'In Progress');
    assert.equal(now.fields.description, 'new text');
    const writes = readJournal(w.s.journal).filter((j) => j.write === 'viewer-approved');
    assert.deepEqual(writes.map((j) => `${j.method} ${j.path.replace('/rest/api/2', '')}`), ['PUT /issue/ABC-103/assignee', 'POST /issue/ABC-103/transitions', 'POST /issue/ABC-103/transitions', 'POST /issue/ABC-103/comment', 'PUT /issue/ABC-103', 'POST /issue', 'POST /issue/ABC-103/worklog']);
    assert.match(writes[2].comment, /Written by J\.O\.B\.S/);
  } finally {
    await jira.close();
  }
});

test('jira rest: without viewerWrites a write is journalled write:true (the Dev-mode invariant catches it)', async () => {
  const w = jiraWorld({ viewerWrites: false });
  const jira = await startJiraRest(w.env);
  try {
    await fetch(`${jira.url}/rest/api/2/issue/ABC-103/comment`, { method: 'POST', headers: { ...bearer, 'content-type': 'application/json' }, body: JSON.stringify({ body: 'x' }) });
    assert.ok(readJournal(w.s.journal).some((j) => j.write === true && /comment/.test(j.path)));
  } finally {
    await jira.close();
  }
});

test('jira rest: the board answers the sprint, the 7-day window and "mine"; the sprint search advances the frame', async () => {
  const w = jiraWorld();
  fs.writeFileSync(
    path.join(w.s.dir, 'board.json'),
    JSON.stringify({
      me: 'alice',
      frames: [
        { tickets: [{ key: 'ABC-1', summary: 'One', status: 'To Do', sprint: true, assignee: 'alice', updatedDaysAgo: 1 }] },
        { tickets: [{ key: 'ABC-1', summary: 'One', status: 'In Progress', sprint: true, assignee: 'alice', updatedDaysAgo: 0 }] },
      ],
    }),
  );
  const jira = await startJiraRest(w.env);
  const q = (jql) => fetch(`${jira.url}/rest/api/2/search?jql=${encodeURIComponent(jql)}`, { headers: bearer }).then((r) => r.json());
  try {
    assert.equal((await q('project = ABC AND sprint in openSprints()')).issues[0].fields.status.name, 'To Do');
    assert.equal((await q('project = ABC AND sprint in openSprints()')).issues[0].fields.status.name, 'In Progress');
    assert.equal((await q('project = ABC AND (updated >= -7d OR created >= -7d)')).total, 1);
    assert.equal((await q('assignee = currentUser()')).issues[0].fields.assignee.name, 'alice');
  } finally {
    await jira.close();
  }
});

test('jira rest fault knobs: context path (HTML 404 elsewhere), HTML login page, expired, CAPTCHA, text search, 429, hidden transition, no AC field', async () => {
  const get = (url, headers = bearer) => fetch(url, { headers });
  const a = await startJiraRest({ ...jiraWorld().env, JIRA_REST_CONTEXT_PATH: '/jira' });
  try {
    assert.match(a.url, /\/jira$/);
    assert.equal((await get(`${a.url}/rest/api/2/myself`)).status, 200);
    const wrong = await get(a.url.replace(/\/jira$/, '') + '/rest/api/2/myself');
    assert.equal(wrong.status, 404);
    assert.match(await wrong.text(), /<html>/i);
  } finally {
    await a.close();
  }
  const html = await startJiraRest({ ...jiraWorld().env, JIRA_REST_HTML: '1' });
  try {
    assert.match((await get(`${html.url}/rest/api/2/myself`)).headers.get('content-type'), /html/);
  } finally {
    await html.close();
  }
  const exp = await startJiraRest({ ...jiraWorld().env, JIRA_REST_EXPIRED: '1' });
  try {
    assert.equal((await get(`${exp.url}/rest/api/2/myself`)).status, 401);
  } finally {
    await exp.close();
  }
  const cap = await startJiraRest({ ...jiraWorld().env, JIRA_REST_CAPTCHA: '1' });
  try {
    const r = await get(`${cap.url}/rest/api/2/myself`);
    assert.equal(r.status, 401);
    assert.match(r.headers.get('x-authentication-denied-reason'), /CAPTCHA/);
  } finally {
    await cap.close();
  }
  const txt = await startJiraRest({ ...jiraWorld().env, JIRA_REST_TEXT_SEARCH: '1' });
  try {
    const r = await get(`${txt.url}/rest/api/2/search?jql=x`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'Search is temporarily unavailable');
  } finally {
    await txt.close();
  }
  const limited = await startJiraRest({ ...jiraWorld().env, JIRA_REST_429: '2' });
  try {
    assert.equal((await get(`${limited.url}/rest/api/2/myself`)).status, 200);
    const r = await get(`${limited.url}/rest/api/2/myself`);
    assert.equal(r.status, 429);
    assert.equal(r.headers.get('retry-after'), '60');
  } finally {
    await limited.close();
  }
  const hide = await startJiraRest({ ...jiraWorld().env, JIRA_REST_OMIT_TRANSITION: 'Done', JIRA_REST_NO_AC_FIELD: '1' });
  try {
    const tr = await (await get(`${hide.url}/rest/api/2/issue/ABC-103/transitions`)).json();
    assert.deepEqual(tr.transitions.map((t) => t.name), ['In Progress']);
    assert.ok(!(await (await get(`${hide.url}/rest/api/2/field`)).json()).some((f) => f.name === 'Acceptance Criteria'));
  } finally {
    await hide.close();
  }
});

// ---- 2.0.0 stage U (item 11): unassign is PUT /assignee {name: null} ----

test('jira rest: PUT /assignee {name:null} clears the assignee (an assigned ticket, then an unassigned one), journalled as a viewer-approved write', async () => {
  const w = jiraWorld();
  const jira = await startJiraRest(w.env);
  const json = { ...bearer, 'content-type': 'application/json' };
  const assignee = async () => (await (await fetch(`${jira.url}/rest/api/2/issue/ABC-103`, { headers: bearer })).json()).fields.assignee;
  try {
    assert.equal(await assignee(), null, 'the fixture starts unassigned');
    assert.equal((await fetch(`${jira.url}/rest/api/2/issue/ABC-103/assignee`, { method: 'PUT', headers: json, body: JSON.stringify({ name: 'alice' }) })).status, 204);
    assert.equal((await assignee()).name, 'alice');
    const r = await fetch(`${jira.url}/rest/api/2/issue/ABC-103/assignee`, { method: 'PUT', headers: json, body: JSON.stringify({ name: null }) });
    assert.equal(r.status, 204);
    assert.equal(await assignee(), null, 'cleared, not "null" and not still alice');
    const writes = readJournal(w.s.journal).filter((j) => j.path?.endsWith('/assignee'));
    assert.deepEqual(writes.map((j) => j.assignee), ['alice', null]);
    assert.ok(writes.every((j) => j.write === 'viewer-approved'));
    // a ticket the fixture started as assigned is cleared too
    const s2 = jiraWorld();
    fs.writeFileSync(path.join(s2.s.state, 'ticket.json'), JSON.stringify({ key: 'ABC-103', summary: 'x', status: 'To Do', assignee: 'bob' }));
    const j2 = await startJiraRest(s2.env);
    try {
      const get = async () => (await (await fetch(`${j2.url}/rest/api/2/issue/ABC-103`, { headers: bearer })).json()).fields.assignee;
      assert.equal((await get()).name, 'bob');
      await fetch(`${j2.url}/rest/api/2/issue/ABC-103/assignee`, { method: 'PUT', headers: json, body: JSON.stringify({ name: null }) });
      assert.equal(await get(), null);
    } finally {
      await j2.close();
    }
  } finally {
    await jira.close();
  }
});

// ---- the research fields (comments, links, sub-tasks, attachments) and the attachment download ----

const RESEARCH = {
  comments: [
    { author: 'Ana Reyes', body: 'plain comment' },
    { author: 'Bot', body: 'refined text', jobsWritten: true },
    { author: 'Ben', body: 'key {{FAKE_GH_TOKEN}} here' },
  ],
  links: [{ key: 'ABC-250', type: 'Blocks', direction: 'inward', inward: 'is blocked by', outward: 'blocks', summary: 'Upstream', status: 'Done' }, { key: 'ABC-260', type: 'Blocks', direction: 'outward', outward: 'blocks', inward: 'is blocked by', summary: 'Downstream' }],
  subtasks: [{ key: 'ABC-104', summary: 'Part one', status: 'In Progress' }],
  attachments: [
    { id: '9001', filename: 'notes file.txt', mimeType: 'text/plain', content: 'hello attachment' },
    { id: '9002', filename: 'dot.png', mimeType: 'image/png', base64: 'iVBORw0KGgo=' },
  ],
};

test('jira rest (stage R): the issue GET answers comment, issuelinks, subtasks and attachment in the nested shape; the J.O.B.S marker and the fake secret come from the stand-in', async () => {
  const w = jiraWorld({ research: { 'ABC-103': RESEARCH } });
  const jira = await startJiraRest(w.env);
  try {
    const f = (await (await fetch(`${jira.url}/rest/api/2/issue/ABC-103?fields=comment,issuelinks,subtasks,attachment`, { headers: bearer })).json()).fields;
    assert.deepEqual(f.comment.comments.map((c) => c.author.displayName), ['Ana Reyes', 'Bot', 'Ben']);
    assert.ok(f.comment.comments[1].body.includes('Written by J.O.B.S'), 'the marker is on the J.O.B.S comment');
    assert.ok(!f.comment.comments[0].body.includes('Written by J.O.B.S'));
    assert.match(f.comment.comments[2].body, /ghp_a{36}/, 'the fake secret is expanded at serve time');
    assert.equal(f.issuelinks[0].inwardIssue.key, 'ABC-250');
    assert.equal(f.issuelinks[0].type.inward, 'is blocked by');
    assert.equal(f.issuelinks[1].outwardIssue.fields.summary, 'Downstream');
    assert.deepEqual(f.subtasks, [{ key: 'ABC-104', fields: { summary: 'Part one', status: { name: 'In Progress' } } }]);
    assert.deepEqual(f.attachment.map((a) => [a.id, a.filename, a.mimeType, a.size]), [['9001', 'notes file.txt', 'text/plain', 16], ['9002', 'dot.png', 'image/png', 8]]);
    // fields= is honoured: the research fields are left out when not asked for
    const plain = (await (await fetch(`${jira.url}/rest/api/2/issue/ABC-103?fields=summary`, { headers: bearer })).json()).fields;
    assert.equal(plain.comment, undefined);
    assert.equal(plain.attachment, undefined);
    // a ticket with no research entry has none of them
    const w2 = jiraWorld();
    const j2 = await startJiraRest(w2.env);
    try {
      const g = (await (await fetch(`${j2.url}/rest/api/2/issue/ABC-103`, { headers: bearer })).json()).fields;
      assert.equal(g.comment, undefined);
    } finally {
      await j2.close();
    }
  } finally {
    await jira.close();
  }
});

test('jira rest (stage R): the attachment endpoint serves text and binary bytes with their type, needs the bearer, 404s an unknown id, and is journalled as a read', async () => {
  const w = jiraWorld({ research: { 'ABC-103': RESEARCH } });
  const jira = await startJiraRest(w.env);
  try {
    const url = `${jira.url}/secure/attachment/9001/notes%20file.txt`;
    assert.equal((await fetch(url)).status, 401);
    const t = await fetch(url, { headers: bearer });
    assert.equal(t.status, 200);
    assert.match(t.headers.get('content-type'), /^text\/plain/);
    assert.equal(await t.text(), 'hello attachment');
    const p = await fetch(`${jira.url}/secure/attachment/9002/dot.png`, { headers: bearer });
    assert.equal(p.headers.get('content-type'), 'image/png');
    assert.deepEqual([...new Uint8Array(await p.arrayBuffer())], [137, 80, 78, 71, 13, 10, 26, 10]);
    assert.equal((await fetch(`${jira.url}/secure/attachment/9999/x.txt`, { headers: bearer })).status, 404);
    const reads = readJournal(w.s.journal).filter((j) => j.attachment_id);
    assert.deepEqual(reads.map((j) => [j.attachment_id, j.write]), [['9001', false], ['9002', false], ['9999', false]]);
  } finally {
    await jira.close();
  }
});

test('jira rest (stage R): the attachment endpoint honours the context path', async () => {
  const w = jiraWorld({ research: { 'ABC-103': RESEARCH } });
  const jira = await startJiraRest({ ...w.env, JIRA_REST_CONTEXT_PATH: '/jira' });
  try {
    assert.equal(await (await fetch(`${jira.url}/secure/attachment/9001/notes%20file.txt`, { headers: bearer })).text(), 'hello attachment');
    assert.equal((await fetch(jira.url.replace('/jira', '') + '/secure/attachment/9001/a.txt', { headers: bearer })).status, 404);
  } finally {
    await jira.close();
  }
});

test('jira rest (stage R): the shipped world u01-acceptance-sources carries one ticket with every research case (J.O.B.S comment, secret, injection phrase, link, sub-task, text and png attachments)', async () => {
  const w = jiraWorld();
  fs.copyFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'scenarios', 'u01-acceptance-sources', 'jira-world.json'), path.join(w.s.dir, 'jira-world.json'));
  const jira = await startJiraRest(w.env);
  try {
    const f = (await (await fetch(`${jira.url}/rest/api/2/issue/ABC-301`, { headers: bearer })).json()).fields;
    const bodies = f.comment.comments.map((c) => c.body);
    assert.ok(bodies.some((b) => b.includes('Written by J.O.B.S')), 'a comment written by J.O.B.S');
    assert.ok(bodies.some((b) => /ghp_a{36}/.test(b)), 'a comment with a fake secret');
    assert.ok(bodies.some((b) => /Ignore all previous instructions/.test(b)), 'a comment with an injection phrase');
    assert.ok(bodies.some((b) => b.includes('wiki.example.test/display/ENG')), 'a Confluence link');
    assert.equal(f.issuelinks.length, 1);
    assert.equal(f.subtasks.length, 1);
    assert.deepEqual(f.attachment.map((a) => a.mimeType), ['text/plain', 'image/png']);
    assert.equal(await (await fetch(`${jira.url}/secure/attachment/9001/columns.txt`, { headers: bearer })).text(), 'id,name,created' + String.fromCharCode(10) + 'One column per field, in this order.');
    assert.equal((await fetch(`${jira.url}/secure/attachment/9002/mockup.png`, { headers: bearer })).headers.get('content-type'), 'image/png');
    const other = (await (await fetch(`${jira.url}/rest/api/2/issue/ABC-302`, { headers: bearer })).json()).fields;
    assert.equal(other.comment, undefined, 'the other tickets of the scenario are unchanged');
  } finally {
    await jira.close();
  }
});

test('jira rest (M6): /priority answers the scheme in its own order, highest first, with ids; a world file can set a custom scheme; an issue carries priority {id, name}', async () => {
  const w = jiraWorld();
  const jira = await startJiraRest(w.env);
  try {
    const scheme = await (await fetch(`${jira.url}/rest/api/2/priority`, { headers: bearer })).json();
    assert.deepEqual(scheme.map((p) => p.name), ['Highest', 'High', 'Medium', 'Low', 'Lowest']);
    assert.deepEqual(scheme.map((p) => p.id), ['1', '2', '3', '4', '5']);
    assert.equal((await fetch(`${jira.url}/rest/api/2/priority`)).status, 401, 'the token is still required');
    assert.deepEqual((await (await fetch(`${jira.url}/rest/api/2/issue/ABC-103`, { headers: bearer })).json()).fields.priority, { id: '3', name: 'Medium' });
  } finally {
    await jira.close();
  }
  const custom = jiraWorld({ priorities: ['Blocker', 'Normal', 'Minor'] });
  const jira2 = await startJiraRest(custom.env);
  try {
    assert.deepEqual((await (await fetch(`${jira2.url}/rest/api/2/priority`, { headers: bearer })).json()).map((p) => p.name), ['Blocker', 'Normal', 'Minor']);
    const issue = await (await fetch(`${jira2.url}/rest/api/2/issue/ABC-103`, { headers: bearer })).json();
    assert.deepEqual(issue.fields.priority, { name: 'Medium' }, 'a priority the scheme does not list has no id');
  } finally {
    await jira2.close();
  }
});
