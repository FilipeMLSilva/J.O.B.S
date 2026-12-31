// Mutant-killing tests for live/allowList.ts (mutation/REPORT.md): every allowed argv shape is accepted exactly, and the
// near misses (one token off, one token extra, an option-looking or `..` ref, a bad host, a merge) are refused with the
// right message. Invented data only.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardedRunner, SUGGESTED_ACTORS_QUERY, assertBranch, assertRepo, refusalFor } from '../../src/live/allowList';
import { OPEN_PRS_QUERY, REVIEW_THREADS_QUERY } from '../../src/github/queries';

const git = (...args: string[]) => refusalFor('git', args);
const gh = (...args: string[]) => refusalFor('gh', args);
const okGit = (...args: string[]): void => assert.equal(git(...args), undefined, `git ${args.join(' ')}`);
const noGit = (...args: string[]): void => assert.match(git(...args) ?? '', /is not on the live-path allow-list/, `git ${args.join(' ')}`);
const okGh = (...args: string[]): void => assert.equal(gh(...args), undefined, `gh ${args.join(' ')}`);
const noGh = (...args: string[]): void => assert.notEqual(gh(...args), undefined, `gh ${args.join(' ')}`);

test('a command other than gh and git is refused by name', () => {
  assert.equal(refusalFor('curl', ['x']), "command 'curl' is not on the live-path allow-list (only 'gh' and 'git' are)");
  assert.equal(refusalFor('GIT', []), "command 'GIT' is not on the live-path allow-list (only 'gh' and 'git' are)");
});

test('git: each allowed shape passes', () => {
  okGit('rev-parse', '--abbrev-ref', 'HEAD');
  okGit('rev-parse', '--verify', '--quiet', 'refs/heads/feature/ABC-1-x');
  okGit('switch', '-c', 'feature/ABC-1-x');
  okGit('branch', '-m', 'old-name', 'new-name');
  okGit('branch', '--set-upstream-to=origin/feature/ABC-1-x', 'feature/ABC-1-x');
  okGit('fetch', 'origin');
  okGit('push', '--set-upstream', 'origin', 'feature/ABC-1-x');
  okGit('log', '--oneline', 'main..feature/x');
  okGit('diff', '--name-only', 'main...feature/x');
  okGit('diff', 'main...feature/x');
});

test('git: one token off, one token extra or one token missing is refused', () => {
  noGit();
  noGit('rev-parse', '--abbrev-ref');
  noGit('rev-parse', '--abbrev-ref', 'main');
  noGit('rev-parse', '--abbrev-ref', 'HEAD', 'x');
  noGit('rev-parse', '--verify', '--quiet', 'refs/tags/v1');
  noGit('rev-parse', '--verify', '--quiet', 'heads/x');
  noGit('rev-parse', '--verify', '--quiet', 'refs/heads/a..b');
  noGit('rev-parse', '--verify', 'refs/heads/x');
  noGit('rev-parse', '--quiet', '--verify', 'refs/heads/x');
  noGit('switch', 'x');
  noGit('switch', '-c');
  noGit('switch', '-C', 'x');
  noGit('switch', '-c', '-x');
  noGit('switch', '-c', 'a..b');
  noGit('switch', '-c', 'a b');
  noGit('switch', '-c', 'x', 'y');
  noGit('branch', '-m', 'a');
  noGit('branch', '-M', 'a', 'b');
  noGit('branch', '-m', '-a', 'b');
  noGit('branch', '-m', 'a', '-b');
  noGit('branch', '-m', 'a', 'b', 'c');
  noGit('branch', '-d', 'a', 'b');
  noGit('branch', '--set-upstream-to=origin/x');
  noGit('branch', '--set-upstream-to=upstream/x', 'x');
  noGit('branch', '--set-upstream-to=origin/a..b', 'x');
  noGit('branch', '--set-upstream-to=origin/x', '-y');
  noGit('branch', '--set-upstream-to=origin/x', 'y', 'z');
  noGit('fetch');
  noGit('fetch', 'upstream');
  noGit('fetch', 'origin', 'main');
  noGit('push', 'origin', 'x');
  noGit('push', '--set-upstream', 'upstream', 'x');
  noGit('push', '--set-upstream', 'origin', '-x');
  noGit('push', '--set-upstream', 'origin', 'a..b');
  noGit('push', '--set-upstream', 'origin');
  noGit('push', '--force', 'origin', 'x');
  noGit('push', '--set-upstream', 'origin', 'x', 'y');
  noGit('log', 'main..x');
  noGit('log', '--oneline', 'main');
  noGit('log', '--oneline', 'a..b..c');
  noGit('log', '--oneline', '-a..b');
  noGit('log', '--oneline', 'a..-b');
  noGit('log', '--oneline', 'main..x', 'y');
  noGit('diff', '--name-only', 'main..x');
  noGit('diff', '--name-only', 'a...b...c');
  noGit('diff', '--name-only', 'a...');
  noGit('diff', '--stat', 'a...b');
  noGit('diff', 'a..b');
  noGit('diff', 'a...b', 'c');
  noGit('diff', '--name-only');
  noGit('merge', 'x');
  noGit('reset', '--hard');
  noGit('commit', '-m', 'x');
});

test('git: the refusal names the first two words of the command', () => {
  assert.equal(git('reset', '--hard', 'HEAD~1'), "'git reset --hard' is not on the live-path allow-list");
  assert.equal(git('status'), "'git status' is not on the live-path allow-list");
});

test('git: global options that hide a subcommand are refused before the shape is read', () => {
  assert.notEqual(git('-c', 'core.hooksPath=/x', 'fetch', 'origin'), undefined);
  assert.notEqual(git('-C', '..', 'fetch', 'origin'), undefined);
});

test('gh: the listed subcommands pass and anything else is refused with its two words', () => {
  for (const sub of [['issue', 'create'], ['issue', 'list'], ['issue', 'view'], ['pr', 'view'], ['pr', 'diff'], ['pr', 'list'], ['pr', 'edit'], ['repo', 'view']]) okGh(...sub, '1');
  okGh('pr', 'create', '--title', 't');
  assert.equal(gh('pr', 'close', '1'), "'gh pr close' is not on the live-path allow-list");
  assert.equal(gh('issue', 'delete', '1'), "'gh issue delete' is not on the live-path allow-list");
  assert.equal(gh('repo', 'delete'), "'gh repo delete' is not on the live-path allow-list");
  assert.equal(gh('issue'), "'gh issue' is not on the live-path allow-list");
  assert.equal(gh('pr', 'checkout', '1'), "'gh pr checkout' is not on the live-path allow-list");
  assert.equal(gh(), "'gh ' is not on the live-path allow-list");
  assert.equal(gh('auth', 'login'), "'gh auth login' is not on the live-path allow-list");
});

test('gh: a prefix must match in order, from the first word', () => {
  noGh('create', 'issue');
  noGh('x', 'pr', 'view');
  noGh('pr', 'x', 'view');
});

test('gh: merging is allowed only as the Merge button\'s own command (needs the click), and nowhere else in the line', () => {
  assert.match(gh('pr', 'merge', '1') ?? '', /needs the person's click on the Merge button/);
  assert.equal(gh('pr', 'view', '1', 'merge'), 'merging is allowed only as the command behind the Merge button');
  assert.equal(gh('pr', 'edit', '1', '--title', 'merge'), 'merging is allowed only as the command behind the Merge button');
  assert.match(gh('api', '-X', 'PUT', 'merge') ?? '', /merging through gh api is never allowed/);
  assert.match(gh('api', '-X', 'PUT', 'repos/o/r/pulls/1/merge') ?? '', /not on the live-path allow-list/, 'a merge route is no read route and no rename');
});

test('gh pr create: no browser, and never for a protected head', () => {
  assert.match(gh('pr', 'create', '--web') ?? '', /'gh pr create --web' is not allowed/);
  assert.match(gh('pr', 'create', '-w') ?? '', /'gh pr create --web' is not allowed/);
  assert.equal(gh('pr', 'create', '--head', 'main'), "'gh pr create' is refused for main: it is a protected branch (main)");
  assert.equal(gh('pr', 'create', '-H', 'release/1.2'), "'gh pr create' is refused for release/1.2: it is a protected branch (release/*)");
  assert.equal(gh('pr', 'create', '--title', 't', '--head', 'develop', '--base', 'x'), "'gh pr create' is refused for develop: it is a protected branch (develop)");
  assert.equal(gh('pr', 'create', '--base', 'main', '--head', 'feature/x'), undefined, 'main as the base is the normal case');
  assert.equal(gh('pr', 'create', '--head', 'feature/x'), undefined);
  assert.equal(gh('pr', 'create', '--title', 'main'), undefined, 'a title is not a head');
  assert.equal(gh('pr', 'create', '--head'), undefined, 'a head flag with no value has nothing to check');
  assert.equal(gh('pr', 'create', '--head', 'feature/x', '--body', 'main'), undefined);
  assert.equal(gh('pr', 'view', '--head', 'main'), undefined, 'only create checks the head');
  assert.equal(gh('pr', 'create', '--head', 'main', '--head', 'feature/x'), "'gh pr create' is refused for main: it is a protected branch (main)");
  assert.equal(gh('pr', 'create', '--head', 'feature/x', '--head', 'master'), "'gh pr create' is refused for master: it is a protected branch (master)");
  assert.equal(gh('pr', 'create', '--head', 'feature/x', '-H', 'master'), "'gh pr create' is refused for master: it is a protected branch (master)");
  assert.equal(gh('pr', 'create', '--title', 't', 'x', '-H', 'main', 'z'), "'gh pr create' is refused for main: it is a protected branch (main)");
});

test('gh pr review: a comment, an approval or a change request, each with a body (caveat 1); nothing else', () => {
  const REVIEW = ['pr', 'review', '12', '--repo', 'acme/widget-api', '--comment', '--body', 'Looks fine'];
  okGh(...REVIEW);
  okGh('pr', 'review', '12', '--repo', 'ghe.example.test/acme/widget-api', '--comment', '--body', 'x');
  okGh('pr', 'review', '12', '--repo', 'acme/widget-api', '--approve', '--body', 'x');
  okGh('pr', 'review', '12', '--repo', 'acme/widget-api', '--request-changes', '--body', 'x');
  const WHY = "'gh pr review' is allowed only as: <n> --repo [host/]o/r --comment|--approve|--request-changes --body <text>";
  assert.equal(gh(...REVIEW.slice(0, 7)), WHY, 'no body text');
  assert.equal(gh(...REVIEW, 'extra'), WHY);
  assert.equal(gh('pr', 'review', '12', '--repo', 'acme/widget-api', '--approve', '--body', ''), WHY, 'an approval needs its body too');
  assert.equal(gh('pr', 'review', '12', '--repo', 'acme/widget-api', '--dismiss', '--body', 'x'), WHY);
  assert.equal(gh('pr', 'review', '12', '--repo', 'acme/widget-api', '--comment', '--body', ''), WHY, 'empty body');
  assert.equal(gh('pr', 'review', '12', '--repo', 'acme/widget-api', '--comment', '-b', 'x'), WHY);
  assert.equal(gh('pr', 'review', '12', '-R', 'acme/widget-api', '--comment', '--body', 'x'), WHY);
  assert.equal(gh('pr', 'review', 'x12', '--repo', 'acme/widget-api', '--comment', '--body', 'x'), WHY);
  assert.equal(gh('pr', 'review', '12x', '--repo', 'acme/widget-api', '--comment', '--body', 'x'), WHY);
  assert.equal(gh('pr', 'review', '', '--repo', 'acme/widget-api', '--comment', '--body', 'x'), WHY);
  assert.equal(gh('pr', 'review', '12', '--repo', '--evil', '--comment', '--body', 'x'), WHY);
  assert.equal(gh('pr', 'review', '12', '--repo', 'not a repo', '--comment', '--body', 'x'), WHY);
  assert.equal(gh('pr', 'review', '12', '--repo', 'acme/widget-api', '--comment', '--body'), WHY);
});

const HOST = 'ghe.example.test';
const GRAPHQL = ['api', 'graphql', '--hostname', HOST, '-f', `query=${SUGGESTED_ACTORS_QUERY}`, '-F', 'owner=acme', '-F', 'name=widget-api'];

test('gh api graphql: only the assignable-actors probe and the PR listing queries, exactly', () => {
  okGh(...GRAPHQL);
  const swap = (i: number, v: string): string[] => GRAPHQL.map((x, j) => (j === i ? v : x));
  const WHY = "'gh api graphql' is allowed only as the assignable-actors probe or the PR listing queries: --hostname <host> -f query=<the probe query> -F owner=<o> -F name=<n>";
  for (const bad of [
    GRAPHQL.slice(0, 9),
    [...GRAPHQL, 'x'],
    swap(2, '--host'),
    swap(3, '-evil.example'),
    swap(3, 'bad host'),
    swap(3, ''),
    swap(4, '-F'),
    swap(5, 'query=query{viewer{login}}'),
    swap(5, `query=${SUGGESTED_ACTORS_QUERY} `),
    swap(6, '-f'),
    swap(7, 'owner=ac me'),
    swap(7, 'owner='),
    swap(7, 'acme'),
    swap(7, 'name=acme'),
    swap(7, 'xowner=acme'),
    swap(7, 'owner=acme/evil'),
    swap(8, '-f'),
    swap(9, 'name=a b'),
    swap(9, 'name='),
    swap(9, 'owner=widget-api'),
    swap(9, 'widget-api'),
    swap(9, 'xname=widget-api'),
  ]) assert.equal(gh(...bad), WHY, bad.join(' '));
  okGh(...swap(3, 'ghe.example.test:8443'));
  okGh(...swap(3, 'localhost'));
  okGh(...swap(7, 'owner=a.b_c-d'));
  assert.equal(gh('api', 'graphql'), WHY);
});

test('gh api: the read-only GET routes pass, with their optional flags', () => {
  okGh('api', 'user');
  okGh('api', 'notifications');
  okGh('api', 'notifications?all=true&participating=false');
  okGh('api', '--include', 'notifications');
  okGh('api', '--hostname', HOST, 'user');
  okGh('api', '--hostname', 'ghe.example.test:8443', 'user');
  okGh('api', '-H', 'If-None-Match: "abc"', 'notifications');
  okGh('api', '-H', 'If-Modified-Since: Mon, 05 Oct 2026 10:00:00 GMT', 'notifications');
  okGh('api', '--include', '--hostname', HOST, '-H', 'If-None-Match: x', 'repos/acme/widget-api/pulls');
  okGh('api', 'repos/acme/widget-api/pulls');
  okGh('api', 'repos/acme/widget-api/pulls?state=open&per_page=50');
  okGh('api', 'repos/acme/widget-api/pulls/12');
  okGh('api', 'repos/acme/widget-api/pulls/12/comments');
  okGh('api', 'repos/acme/widget-api/pulls/12/reviews');
  okGh('api', 'repos/acme/widget-api/pulls/12/files');
  okGh('api', 'repos/acme/widget-api/pulls/12/commits');
  okGh('api', 'repos/acme/widget-api/pulls/12/commits?page=2');
  okGh('api', 'repos/acme/widget-api/issues/12/comments');
  okGh('api', 'repos/acme/widget-api/compare/main...feature-x');
  okGh('api', 'repos/acme/widget-api');
  okGh('api', 'repos/acme/widget-api/branches?per_page=100&page=2');
  okGh('api', 'repos/acme/widget-api/compare/main...feature%2FABC-7-x');
  okGh('api', 'repos/acme/widget-api/commits/0123abc/check-runs');
  okGh('api', 'repos/acme/widget-api/commits/0123456789abcdef0123456789abcdef01234567/check-runs');
});

test('gh api: anything off the read shapes is refused with the allow-list message', () => {
  const WHY = "'gh api' is not on the live-path allow-list (only a branch rename, and the inbox feed's read-only GETs, are)";
  for (const bad of [
    ['api'],
    ['api', '--include'],
    ['api', '--hostname', HOST],
    ['api', '--hostname'],
    ['api', '--hostname', '-x', 'user'],
    ['api', '--hostname', 'bad host', 'user'],
    ['api', '--hostname', 'a..b!', 'user'],
    ['api', '-H', 'X-Evil: 1', 'user'],
    ['api', '-H', 'If-None-Match: ' + 'x'.repeat(201), 'user'],
    ['api', '-H', 'If-None-Match: x\r\nX-Evil: 1', 'user'],
    ['api', '-H', 'If-None-Match:', 'user'],
    ['api', '-H', 'If-None-Match x', 'user'],
    ['api', '-H', 'Xif-None-Match: x', 'user'],
    ['api', '-H'],
    ['api', '-X', 'GET', 'user'],
    ['api', '-f', 'a=b', 'user'],
    ['api', '--input', 'x', 'user'],
    ['api', 'user', 'notifications'],
    ['api', 'users'],
    ['api', 'xuser'],
    ['api', 'user/x'],
    ['api', 'userx'],
    ['api', 'notifications?x y'],
    ['api', 'notifications?a=b#c'],
    ['api', 'notificationsx'],
    ['api', 'repos/acme/widget-api/branches/main'],
    ['api', 'repos/acme/widget-api/branches/main/protection'],
    ['api', 'repos/acme/widget-api/compare/main...feature%2Gx'],
    ['api', 'repos/acme/widget-api/compare/main...feature%2F..%2Fx/../y'],
    ['api', 'repos/acme/widget-api/pullsx'],
    ['api', 'xrepos/acme/widget-api/pulls'],
    ['api', 'repos/acme/widget-api/pulls/x'],
    ['api', 'repos/acme/widget-api/pulls/12/merge'],
    ['api', 'repos/acme/widget-api/pulls/12/comments/3'],
    ['api', 'repos/acme/widget-api/pulls/12x'],
    ['api', 'repos/acme/widget-api/pulls/12/'],
    ['api', 'repos/acme/widget-api/pulls?state=open/x'],
    ['api', 'repos/acme/widget-api/issues/12'],
    ['api', 'repos/acme/widget-api/issues/x/comments'],
    ['api', 'repos/acme/widget-api/issues/12/commentsx'],
    ['api', 'repos/acme/widget-api/compare/main..feature'],
    ['api', 'repos/acme/widget-api/compare/main...'],
    ['api', 'repos/acme/widget-api/compare/...x'],
    ['api', 'repos/acme/widget-api/compare/a b...c'],
    ['api', 'repos/acme/widget-api/commits/012abc/check-runs'],
    ['api', 'repos/acme/widget-api/commits/0123456789abcdef0123456789abcdef012345678/check-runs'],
    ['api', 'repos/acme/widget-api/commits/0123abcg/check-runs'],
    ['api', 'repos/acme/widget-api/commits/0123ABC/check-runs'],
    ['api', 'repos/acme/widget-api/commits/0123abc/check-runsx'],
    ['api', 'repos/ac me/widget-api/pulls'],
    ['api', 'repos/acme/wid get/pulls'],
    ['api', 'repos/acme//pulls'],
    ['api', 'repos/a/b/c/pulls'],
  ]) assert.equal(gh(...bad), WHY, bad.join(' '));
});

const RENAME = ['api', '-X', 'POST', 'repos/acme/widget-api/branches/feature%2Fx/rename', '-f', 'new_name=feature/y'];

test('gh api: the one write is a branch rename, exactly', () => {
  const WHY = "'gh api' is not on the live-path allow-list (only a branch rename, and the inbox feed's read-only GETs, are)";
  okGh(...RENAME);
  okGh('api', '-X', 'POST', 'repos/a.b/c_d-e/branches/x.y-z_%2F/rename', '-f', 'new_name=a');
  const swap = (i: number, v: string): string[] => RENAME.map((x, j) => (j === i ? v : x));
  for (const bad of [
    RENAME.slice(0, 5),
    [...RENAME, 'x'],
    swap(1, '--method'),
    swap(2, 'PUT'),
    swap(2, 'post'),
    swap(2, 'DELETE'),
    swap(3, 'repos/acme/widget-api/branches/x/renamex'),
    swap(3, 'repos/acme/widget-api/branches//rename'),
    swap(3, 'repos/acme/widget-api/branches/a/b/rename'),
    swap(3, 'xrepos/acme/widget-api/branches/x/rename'),
    swap(3, 'repos/acme/widget-api/branch/x/rename'),
    swap(3, 'repos/acme/branches/x/rename'),
    swap(3, 'repos/ac me/widget-api/branches/x/rename'),
    swap(3, 'repos/acme/widget api/branches/x/rename'),
    swap(3, 'repos/acme/widget-api/branches/x y/rename'),
    swap(4, '-F'),
    swap(5, 'name=feature/y'),
    swap(5, 'xnew_name=feature/y'),
    swap(5, 'new_name='),
    swap(5, 'new_name=-x'),
    swap(5, 'new_name=a..b'),
    swap(5, 'new_name=a b'),
  ]) assert.equal(gh(...bad), WHY, bad.join(' '));
});

test('GuardedRunner: a refused line never reaches the inner runner; an allowed one does with its options', async () => {
  const seen: unknown[][] = [];
  const inner = { run: async (...a: unknown[]) => (seen.push(a), { code: 0, stdout: 'out', stderr: '' }) };
  const runner = new GuardedRunner(inner as never);
  await assert.rejects(() => runner.run('git', ['reset', '--hard']), { message: "refused: 'git reset --hard' is not on the live-path allow-list" });
  await assert.rejects(() => runner.run('rm', ['-rf', '/']), /refused: command 'rm' is not on the live-path allow-list/);
  assert.equal(seen.length, 0);
  const opts = { cwd: '/x', env: { A: 'b' } };
  assert.deepEqual(await runner.run('git', ['fetch', 'origin'], opts), { code: 0, stdout: 'out', stderr: '' });
  assert.deepEqual(seen, [['git', ['fetch', 'origin'], opts]]);
});

test('assertBranch and assertRepo: plain names pass, option-looking and dotted-parent ones are refused with the name in the message', () => {
  for (const good of ['feature/ABC-1_x.y', 'fix/correção', 'fix/#42']) assert.equal(assertBranch(good), good);
  for (const bad of ['', '-x', '+x', 'a..b', 'a b', 'a:b', 'a\nb', 'a~1', 'x.lock']) assert.throws(() => assertBranch(bad), { message: `refused: '${bad}' is not a plain branch name` }, JSON.stringify(bad));
  assert.equal(assertRepo('acme/widget-api'), 'acme/widget-api');
  assert.equal(assertRepo('https://ghe.example.test/acme/widget-api.git'), 'ghe.example.test/acme/widget-api');
});

test('git: each shape needs its own first word and flags; a wrong word or one extra token is refused', () => {
  noGit('bogus', '--abbrev-ref', 'HEAD');
  noGit('rev-parse', '--bogus', 'HEAD');
  noGit('bogus', '--verify', '--quiet', 'refs/heads/x');
  noGit('rev-parse', '--bogus', '--quiet', 'refs/heads/x');
  noGit('rev-parse', '--verify', '--bogus', 'refs/heads/x');
  noGit('rev-parse', '--verify', '--quiet', 'refs/heads/x', 'extra');
  noGit('rev-parse', '--verify', '--quiet', 'prefix/refs/heads/x');
  noGit('bogus', '-c', 'x');
  noGit('bogus', '-m', 'a', 'b');
  noGit('bogus', '--set-upstream-to=origin/x', 'y');
  noGit('branch', '--set-upstream-to=upstream/origin/x', 'y');
  noGit('bogus', 'origin');
  noGit('bogus', '--set-upstream', 'origin', 'x');
  noGit('bogus', '--oneline', 'a..b');
  noGit('log', '--bogus', 'a..b');
  noGit('bogus', '--name-only', 'a...b');
  noGit('diff', '--name-only', 'a...b', 'extra');
  noGit('bogus', 'a...b');
  noGit('diff', '--bogus', 'a...b');
});

test('gh api graphql: BOTH allowed queries pass, and any other document is refused', () => {
  const LISTING = ['api', 'graphql', '--hostname', HOST, '-f', `query=${OPEN_PRS_QUERY}`, '-F', 'owner=acme', '-F', 'name=widget-api'];
  okGh(...LISTING);
  okGh(...LISTING, '-F', 'after=Y3Vyc29y');
  okGh(...GRAPHQL);
  okGh('api', 'graphql', '--hostname', HOST, '-f', `query=${REVIEW_THREADS_QUERY}`, '-F', 'id=PR_kwDOabc123');
  for (const query of ['query{viewer{login}}', 'mutation{addStar(input:{starrableId:"x"}){clientMutationId}}', `${OPEN_PRS_QUERY}
mutation M{deleteRepository(input:{}){clientMutationId}}`]) {
    assert.match(gh('api', 'graphql', '--hostname', HOST, '-f', `query=${query}`, '-F', 'owner=acme', '-F', 'name=widget-api') ?? '', /allowed only as the assignable-actors probe or the PR listing queries/);
  }
  assert.match(gh(...LISTING, '-F', 'after=@/etc/passwd') ?? '', /graphql/);
});

test('gh api graphql: the probe query text is pinned word for word', () => {
  const QUERY =
    'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){suggestedActors(capabilities:[CAN_BE_ASSIGNED],first:100){nodes{__typename ... on Bot{login} ... on User{login}}}}}';
  assert.equal(SUGGESTED_ACTORS_QUERY, QUERY);
  okGh('api', 'graphql', '--hostname', HOST, '-f', `query=${QUERY}`, '-F', 'owner=acme', '-F', 'name=widget-api');
  assert.notEqual(gh('api', 'graphql', '--hostname', HOST, '-f', 'query=', '-F', 'owner=acme', '-F', 'name=widget-api'), undefined);
});

test('gh api: a conditional header must start the header value, and the owner field must start with owner=', () => {
  assert.notEqual(gh('api', '-H', 'X-If-None-Match: 1', 'user'), undefined);
  assert.notEqual(gh('api', '-H', 'X-If-Modified-Since: 1', 'user'), undefined);
  assert.notEqual(gh(...GRAPHQL.map((x, i) => (i === 7 ? 'x-owner=acme' : x))), undefined);
});

test('gh: pr review and pr create rules apply to those subcommands only', () => {
  const review = ['review', '12', '--repo', 'acme/widget-api', '--comment', '--body', 'x'];
  assert.match(gh('issue', ...review) ?? '', /'gh issue review' is not on the live-path allow-list/);
  assert.match(gh('repo', ...review) ?? '', /not on the live-path allow-list/);
  assert.equal(gh('issue', 'create', '--head', 'main'), undefined, 'the protected-head rule is for pull requests');
  assert.match(gh('issue', 'create', '--web') ?? '', /'gh issue create --web' is not allowed/, 'no browser form for issues either');
  assert.match(gh('issue', 'create', '-w') ?? '', /'gh issue create --web' is not allowed/);
  assert.equal(gh('repo', 'view', '-H', 'main'), undefined);
});
