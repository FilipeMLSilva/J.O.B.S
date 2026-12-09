// M6: the `gh` wrapper. Host list parse, host order, argv through the read-only allow-list, error kinds, one report per failure.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardedRunner } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import type { ResilienceEvent } from '../resilience/report.js';
import { updateClickFromUi } from './mergeConsent.js';
import { classifyGhFailure, Gh, GhError, ghToken, prDiffArgs } from './gh.js';

type Answer = { code?: number; stdout?: string; stderr?: string } | Error;
interface Rig {
  gh: Gh;
  calls: { command: string; args: string[]; cwd?: string | undefined }[];
  events: ResilienceEvent[];
}

function rig(answer: (command: string, args: string[], cwd?: string) => Answer, over: Partial<ConstructorParameters<typeof Gh>[0]> = {}, guard = true): Rig {
  const calls: Rig['calls'] = [];
  const inner: CommandRunner = {
    run: async (command, args, opts) => {
      calls.push({ command, args, cwd: opts?.cwd });
      const a = answer(command, args, opts?.cwd);
      if (a instanceof Error) throw a;
      return { code: a.code ?? 0, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
    },
  };
  const events: ResilienceEvent[] = [];
  return { gh: new Gh({ runner: guard ? new GuardedRunner(inner) : inner, updateRunner: (c) => new GuardedRunner(inner, c as never), report: (e) => events.push(e), ...over }), calls, events };
}

const TWO_HOSTS = `ghe.example.test
  ✓ Logged in to ghe.example.test account alice-dev (keyring)
  - Active account: true
github.com
  ✓ Logged in to github.com account alice-gh (keyring)
`;
const ONE_HOST = 'ghe.example.test\n  ✓ Logged in to ghe.example.test account alice-dev (keyring)\n';
const SIGNED_OUT = 'You are not logged into any GitHub hosts. To log in, run: gh auth login\n';

test('gh auth status: one host, two hosts, signed out, an invalid token; both streams are read', async () => {
  assert.deepEqual(await rig(() => ({ stdout: ONE_HOST })).gh.hosts(), [{ host: 'ghe.example.test', login: 'alice-dev', ok: true }]);
  assert.deepEqual((await rig(() => ({ stderr: TWO_HOSTS })).gh.hosts()).map((h) => `${h.host}:${h.login}`), ['ghe.example.test:alice-dev', 'github.com:alice-gh']);
  assert.deepEqual(await rig(() => ({ code: 1, stderr: SIGNED_OUT })).gh.hosts(), []);
  const bad = await rig(() => ({ code: 1, stderr: 'ghe.example.test\n  X Failed to log in to ghe.example.test account alice-dev (keyring)\n  - The token in keyring is invalid.' })).gh.hosts();
  assert.deepEqual(bad, [{ host: 'ghe.example.test', login: 'alice-dev', ok: false }]);
});

test('the host list is cached for a minute', async () => {
  let now = 0;
  const r = rig(() => ({ stdout: ONE_HOST }), { now: () => now });
  await r.gh.hosts();
  await r.gh.hosts();
  assert.equal(r.calls.length, 1);
  now = 61_000;
  await r.gh.hosts();
  assert.equal(r.calls.length, 2);
});

const git = (url: string | undefined) => (command: string, args: string[]): Answer | undefined => (command === 'git' && args[0] === 'remote' ? (url ? { stdout: `${url}\n` } : { code: 128, stderr: 'fatal: not a git repository' }) : undefined);

test('hostFor: a host in the name, then the checkout origin, then jobs.repo, then the single signed-in host, then github.com', async () => {
  const status = { stdout: ONE_HOST };
  // 1. written in the name
  assert.equal(await rig(() => status).gh.hostFor('other.example.test/acme/x', '/w/x'), 'other.example.test');
  // 2. the checkout's origin (SSH and HTTPS), even though jobs.repo and gh name other hosts
  const withRemote = (url: string) => rig((c, a) => git(url)(c, a) ?? status, { configuredRepo: () => 'cfg.example.test/acme/main' });
  assert.equal(await withRemote('git@ghe2.example.test:acme/x.git').gh.hostFor('acme/x', '/w/x'), 'ghe2.example.test');
  assert.equal(await withRemote('https://ghe3.example.test/acme/x.git').gh.hostFor('acme/x', '/w/x'), 'ghe3.example.test');
  // 3. jobs.repo's host (no remote)
  assert.equal(await rig((c, a) => git(undefined)(c, a) ?? status, { configuredRepo: () => 'cfg.example.test/acme/main' }).gh.hostFor('acme/x', '/w/x'), 'cfg.example.test');
  // 4. the single signed-in host
  assert.equal(await rig((c, a) => git(undefined)(c, a) ?? status).gh.hostFor('acme/x', '/w/x'), 'ghe.example.test');
  // 5. two hosts and nothing else: github.com, as before
  assert.equal(await rig((c, a) => git(undefined)(c, a) ?? { stdout: TWO_HOSTS }).gh.hostFor('acme/x'), 'github.com');
  // the checkout list (no explicit checkout) is read through the shared scan
  const scan = rig((c, a) => git('git@ghe4.example.test:acme/y.git')(c, a) ?? status, { checkouts: async () => ['/w/y'] });
  assert.equal(await scan.gh.hostFor('acme/y'), 'ghe4.example.test');
});

test('every argv is built from allowed shapes: the whole surface runs through the read-only allow-list', async () => {
  const world = (command: string, args: string[]): Answer => {
    if (command === 'git') return { stdout: 'git@ghe.example.test:acme/widget-api.git\n' };
    if (args[0] === 'auth' && args[1] === 'status') return { stdout: ONE_HOST };
    if (args[0] === 'auth' && args[1] === 'token') return { stdout: 'tok-123\n' };
    if (args[0] === 'pr') return { stdout: 'diff --git a b\n' };
    if (args[1] === 'graphql') return { stdout: JSON.stringify({ data: { viewer: { login: 'alice-dev' }, repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] } } } }) };
    if (args.includes('user')) return { stdout: 'HTTP/2.0 200 OK\n\n{"login":"alice-dev"}' };
    return { stdout: 'HTTP/2.0 200 OK\n\n{}' };
  };
  const r = rig(world, { checkouts: async () => ['/w/widget-api'] });
  assert.equal(await r.gh.whoami('ghe.example.test'), 'alice-dev');
  assert.equal(await r.gh.token('ghe.example.test'), 'tok-123');
  assert.equal(await r.gh.prDiff('acme/widget-api', 7), 'diff --git a b\n');
  const { listing } = await r.gh.listPrs(['acme/widget-api']);
  assert.equal(listing.groups[0]!.repo, 'ghe.example.test/acme/widget-api');
  assert.equal(listing.groups[0]!.host, 'ghe.example.test');
  const diff = r.calls.find((c) => c.args[0] === 'pr')!;
  assert.deepEqual(diff.args, ['pr', 'diff', '7', '--repo', 'ghe.example.test/acme/widget-api']);
  assert.ok(r.calls.filter((c) => c.command === 'gh').every((c) => ['auth', 'api', 'pr'].includes(c.args[0]!)));
});

test('prDiffArgs refuses a bad number and an option-looking repo', () => {
  assert.throws(() => prDiffArgs('acme/x', 0), /not a pull request number/);
  assert.throws(() => prDiffArgs('--web', 1), /not a GitHub repository/);
});

test('failures are told apart', () => {
  assert.equal(classifyGhFailure('error connecting to ghe.nowhere.test', 1), 'wrong-host');
  assert.equal(classifyGhFailure('HTTP 401: Bad credentials\nTry authenticating with: gh auth login', 1), 'not-signed-in');
  assert.equal(classifyGhFailure('HTTP 999: Request denied', 1), 'proxy');
  assert.equal(classifyGhFailure('<!DOCTYPE html><html>Sign in</html>', 1), 'proxy');
  assert.equal(classifyGhFailure('HTTP 403: API rate limit exceeded', 1), 'rate-limit');
  assert.equal(classifyGhFailure('', 127), 'missing');
  assert.equal(classifyGhFailure("'gh' is not recognized as an internal or external command", 1), 'missing');
  assert.equal(classifyGhFailure('HTTP 404: Not Found', 1), 'other');
});

test('a classified failure is thrown with its kind and reported ONCE with a closed kind', async () => {
  const cases: [Answer, string, ResilienceEvent['kind']][] = [
    [{ code: 1, stderr: 'HTTP 999: Request denied' }, 'proxy', 'github_html'],
    [{ code: 1, stderr: 'error connecting to ghe.nowhere.test' }, 'wrong-host', 'github_access'],
    [{ code: 1, stderr: 'HTTP 401: Bad credentials' }, 'not-signed-in', 'github_access'],
    [{ code: 1, stderr: 'HTTP 429: rate limit' }, 'rate-limit', 'github_rate_limit'],
    [{ code: 127, stderr: '' }, 'missing', 'gh_transient'],
  ];
  for (const [answer, kind, event] of cases) {
    const r = rig(() => answer);
    const err = await r.gh.prDiff('ghe.example.test/acme/x', 1).then(() => undefined, (e: unknown) => e);
    assert.ok(err instanceof GhError, `${kind}: ${String(err)}`);
    assert.equal((err as GhError).kind, kind);
    assert.equal(r.events.length, 1);
    assert.equal(r.events[0]!.kind, event);
    assert.equal(r.events[0]!.outcome, 'gave-up');
  }
  const spawn = rig(() => Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }));
  await assert.rejects(spawn.gh.hosts(), (e: unknown) => e instanceof GhError && e.kind === 'missing');
});

// GitHub (and GHE) list `X-GitHub-SSO` in Access-Control-Expose-Headers on EVERY API answer: a header name is not a login page.
const GH_HEADERS = 'Access-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: ETag, Link, Location, Retry-After, X-GitHub-OTP, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Used, X-RateLimit-Resource, X-RateLimit-Reset, X-OAuth-Scopes, X-Accepted-OAuth-Scopes, X-Poll-Interval, X-GitHub-Media-Type, X-GitHub-SSO, X-GitHub-Request-Id, Deprecation, Sunset\r\nEtag: "abc"\r\nX-Github-Request-Id: 1:2:3';

test('a 304 from `gh api --include` is a GitHub answer, not a proxy: the conditional port gets it, and nothing is reported', async () => {
  const r = rig(() => ({ code: 1, stderr: 'gh: HTTP 304', stdout: `HTTP/2.0 304 Not Modified\r\n${GH_HEADERS}\r\n\r\n` }));
  const res = await r.gh.api('ghe.example.test').get('repos/acme/x/pulls/1', { etag: '"abc"' });
  assert.equal(res.status, 304);
  assert.equal(r.events.length, 0);
});

test('a GitHub 404 with the usual headers stays a plain answer; a real proxy page or HTTP 999 is still a proxy', async () => {
  const notFound = rig(() => ({ code: 1, stderr: 'gh: Not Found (HTTP 404)', stdout: `HTTP/2.0 404 Not Found\r\n${GH_HEADERS}\r\n\r\n{"message":"Not Found"}` }));
  await assert.rejects(notFound.gh.api('ghe.example.test').get('repos/acme/x/pulls/9'), (e: unknown) => !(e instanceof GhError) && /Not Found/.test(String(e)));
  assert.equal(notFound.events.length, 0);
  const page = rig(() => ({ code: 1, stderr: 'gh: HTTP 200', stdout: 'HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<!DOCTYPE html><html>Single sign-on</html>' }));
  await assert.rejects(page.gh.api('ghe.example.test').get('user'), (e: unknown) => e instanceof GhError && e.kind === 'proxy');
  const denied = rig(() => ({ code: 1, stderr: 'gh: HTTP 999', stdout: 'HTTP/1.1 999 Request denied\r\nServer: edge\r\n\r\n' }));
  await assert.rejects(denied.gh.api('ghe.example.test').get('user'), (e: unknown) => e instanceof GhError && e.kind === 'proxy');
});

test('the allow-list refusal of the guard is not disguised as a gh failure', async () => {
  const r = rig(() => ({}));
  await assert.rejects(new GuardedRunner({ run: async () => ({ code: 0, stdout: '', stderr: '' }) }).run('gh', ['pr', 'merge', '1']), /refused/);
  assert.equal(r.events.length, 0);
});

test('ghToken: the first line, or nothing', async () => {
  assert.equal(await ghToken({ run: async () => ({ code: 0, stdout: 'abc\nxyz\n', stderr: '' }) } as CommandRunner, 'h.example.test'), 'abc');
  assert.equal(await ghToken({ run: async () => ({ code: 1, stdout: '', stderr: 'no token' }) } as CommandRunner, 'h.example.test'), undefined);
});

const UPD = updateClickFromUi({ repo: 'ghe.example.test/acme/api', number: 319, headSha: 'a'.repeat(40), headRef: 'feat/x', own: true }, 1);
test('updateBranch merges the base in with gh pr update-branch; an older gh falls back to the API; conflicts are told apart from other failures', async () => {
  const ok = rig((c, a) => (c === 'gh' && a[1] === 'update-branch' ? { stdout: 'PR branch updated' } : { code: 1, stderr: 'unscripted' }));
  assert.deepEqual(await ok.gh.updateBranch(UPD), { ok: true });
  assert.deepEqual(ok.calls.at(-1)!.args, ['pr', 'update-branch', '319', '--repo', 'ghe.example.test/acme/api']);
  const old = rig((c, a) => (a[1] === 'update-branch' ? { code: 1, stderr: 'unknown command "update-branch" for "gh pr"' } : a[0] === 'api' ? { stdout: '{}' } : { code: 1 }));
  assert.deepEqual(await old.gh.updateBranch(UPD), { ok: true });
  assert.deepEqual(old.calls.at(-1)!.args, ['api', '--method', 'PUT', '--hostname', 'ghe.example.test', 'repos/acme/api/pulls/319/update-branch']);
  const conflicted = rig(() => ({ code: 1, stderr: 'X Cannot update PR branch due to conflicts' }));
  const r = await conflicted.gh.updateBranch(UPD);
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.conflicts, true);
  const denied = rig(() => ({ code: 1, stderr: 'GraphQL: Resource not accessible by integration' }));
  const d = await denied.gh.updateBranch(UPD);
  assert.equal(!d.ok && d.conflicts, false);
});

test('F2b S8: a failure is a conflict only when GitHub says so; any other failure that merely mentions the word is not', { timeout: 10_000 }, async () => {
  const say = async (stderr: string) => rig(() => ({ code: 1, stderr })).gh.updateBranch(UPD);
  for (const text of ['X Cannot update PR branch due to conflicts', 'GraphQL: merge conflict between base and head (updatePullRequestBranch)', 'gh: HTTP 422: merge conflict between base and head']) {
    const r = await say(text);
    assert.equal(!r.ok && r.conflicts, true, text);
  }
  for (const text of ['error connecting to proxy: conflicts with your VPN settings', 'GraphQL: Resource not accessible by integration', 'HTTP 422: head branch was modified, review and try again (see conflict resolution docs)', 'not mergeable']) {
    const r = await say(text);
    assert.equal(r.ok, false, text);
    assert.equal(!r.ok && r.conflicts, false, text);
  }
});

test('F2b S5: a wrapper built without an update runner runs nothing for Update with main', { timeout: 10_000 }, async () => {
  const r = rig(() => ({ stdout: 'PR branch updated' }), { updateRunner: undefined as never });
  const out = await r.gh.updateBranch(UPD);
  assert.equal(out.ok, false);
  assert.equal(r.calls.filter((c) => c.args.includes('update-branch')).length, 0);
});

// A merge J.O.B.S makes is written to the action log, so the feed's merged event for it is not "outside"; a failed merge is not.
import { mergeClickFromUi } from './mergeConsent.js';
import { outsideActions, PrActionLog, setPrActionLog } from './outsideActions.js';

test('M4: Gh.mergePr records the merge it made, and only when it succeeded', async () => {
  const log = new PrActionLog();
  setPrActionLog(log);
  try {
    let code = 0;
    const inner: CommandRunner = { run: async () => ({ code, stdout: '', stderr: code ? 'not mergeable' : '' }) };
    const gh = new Gh({ runner: new GuardedRunner(inner), mergeRunner: (c) => new GuardedRunner(inner, c) });
    const click = mergeClickFromUi({ repo: 'github.com/o/r', number: 7, headSha: 'a'.repeat(40) }, 1);
    code = 1;
    assert.equal((await gh.mergePr(click, 'squash')).ok, false);
    assert.equal(log.has('merge', 'o/r', 7), false, 'a failed merge is not recorded');
    code = 0;
    assert.equal((await gh.mergePr(click, 'squash')).ok, true);
    assert.equal(log.has('merge', 'o/r', 7), true);
    const prs = [{ key: 'github.com/o/r#7', repo: 'github.com/o/r', number: 7, mine: true, title: 't', url: 'u' }];
    assert.deepEqual(outsideActions([{ kind: 'pr', item: 'github.com/o/r#7', type: 'merged', actor: null }], prs, log), [], 'the feed event for J.O.B.S\'s own merge is not flagged');
    assert.equal(outsideActions([{ kind: 'pr', item: 'github.com/o/r#7', type: 'merged', actor: null }], prs, new PrActionLog()).length, 1, 'the same event with no record is');
  } finally {
    setPrActionLog(undefined);
  }
});

test('The Merge click\'s fresh row refuses when how far behind main the branch is could not be read; a read of 0 passes', async () => {
  const { rowWithBehind } = await import('./gh.js');
  const row = { repo: 'acme/api', number: 5, headSha: 'abc' } as never;
  assert.throws(() => rowWithBehind(row, undefined), /could not be checked whether the branch is behind main/);
  assert.deepEqual(rowWithBehind(row, 0), { repo: 'acme/api', number: 5, headSha: 'abc', behindBy: 0 });
  assert.equal(rowWithBehind(row, 3).behindBy, 3);
});
