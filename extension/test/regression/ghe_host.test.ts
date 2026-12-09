// Field bug 2026-10-16 (first use at work): the Inbox and the viewers fetched pull requests from public api.github.com (HTTP 401, then a
// 403 rate limit) on a machine signed in to GitHub Enterprise only. A bare `owner/name` (from `jobs.repo`, `jobs.routing.repos`, or
// `gh repo view`, which prints no host) means github.com, and the viewers never got a `defaultHost`. Now the host comes from the
// setting `jobs.github.host`, then GH_HOST, then the one Enterprise host gh is signed in to. A GHE-configured world never calls github.com.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { authStatusOnly, DefaultHost, detectSignedInHost, enterpriseHost, qualifyRepo } from '../../src/githubHost';
import { GuardedRunner } from '../../src/live/allowList';
import type { CommandRunner } from '../../src/wizard/ports';

type CommandResult = Awaited<ReturnType<CommandRunner['run']>>;
import { GhRepoResolver } from '../../src/live/ticketSource';
import { parseRepoRef } from '../../src/repoRef';
import { MemorySeenStore } from '../../src/viewers/seenStore';
import { buildPrServices } from '../../src/viewers/services';

const GHE = 'ghe.example.test';
const root = path.join(__dirname, '..', '..');

/** gh on a machine signed in to GitHub Enterprise ONLY: github.com answers 401, the Enterprise host answers. Every call is recorded. */
function gheWorld(): { runner: GuardedRunner; detect: () => Promise<string | undefined>; calls: string[][]; hostsCalled: () => string[] } {
  const calls: string[][] = [];
  const res = (stdout: string, code = 0, stderr = ''): CommandResult => ({ code, stdout, stderr });
  const http = (status: number, body: unknown): CommandResult => res(`HTTP/2.0 ${status}\r\ncontent-type: application/json\r\n\r\n${JSON.stringify(body)}`, status < 300 ? 0 : 1);
  const inner = {
    async run(command: string, args: string[]): Promise<CommandResult> {
      calls.push([command, ...args]);
      if (command !== 'gh') return res('', 127, 'not found');
      if (args[0] === 'auth') {
        if (args.includes('github.com')) return res('', 1, 'You are not logged into any GitHub hosts. To log in, run: gh auth login');
        return res(`${GHE}\n  ✓ Logged in to ${GHE} account jane-dev (keyring)\n`);
      }
      if (args[0] === 'repo' && args[1] === 'view') return res('acme/widget-api\n');
      if (args[0] === 'api') {
        const host = args[args.indexOf('--hostname') + 1];
        if (host !== GHE) return http(401, { message: 'Bad credentials' });
        const route = args[args.length - 1]!;
        if (route === 'user') return http(200, { login: 'jane-dev' });
        return http(200, []);
      }
      return res('', 1, 'unexpected');
    },
  };
  return {
    runner: new GuardedRunner(inner),
    detect: () => detectSignedInHost(authStatusOnly(inner)),
    calls,
    hostsCalled: () => calls.filter((c) => c[1] === 'api').map((c) => c[c.indexOf('--hostname') + 1]!),
  };
}

test('enterpriseHost and qualifyRepo: only a bare reference takes the host', () => {
  assert.equal(enterpriseHost(' https://GHE.example.test/ '), GHE);
  assert.equal(enterpriseHost('github.com'), undefined);
  assert.equal(enterpriseHost(''), undefined);
  assert.equal(enterpriseHost('--upload-pack=x'), undefined);
  assert.equal(qualifyRepo('acme/widget-api', GHE), `${GHE}/acme/widget-api`);
  assert.equal(qualifyRepo(`other.example.test/acme/widget-api`, GHE), 'other.example.test/acme/widget-api', 'a named host is never replaced');
  assert.equal(qualifyRepo('acme/widget-api', undefined), 'acme/widget-api');
  assert.equal(qualifyRepo('acme/widget-api', 'github.com'), 'acme/widget-api');
});

test('the default host: the setting, then GH_HOST, then the one Enterprise host gh is signed in to', async () => {
  const w = gheWorld();
  const detect = w.detect;
  assert.equal(await new DefaultHost({ setting: () => 'ghe.set.test', env: () => 'ghe.env.test', detect }).resolve(), 'ghe.set.test');
  assert.equal(await new DefaultHost({ setting: () => '', env: () => 'ghe.env.test', detect }).resolve(), 'ghe.env.test');
  assert.equal(w.calls.length, 0, 'a configured host is never probed');
  const auto = new DefaultHost({ setting: () => undefined, env: () => undefined, detect });
  assert.equal(auto.current(), undefined, 'nothing is known before detection');
  assert.equal(await auto.resolve(), GHE);
  assert.equal(auto.current(), GHE);
});

test('detection stays on github.com when gh is signed in to github.com or to several hosts, or to none', async () => {
  const mk = (stdout: string, code = 0) => ({ run: async (_c: string, args: string[]) => (args.includes('github.com') && code !== 0 ? { code, stdout: '', stderr: 'You are not logged into any GitHub hosts' } : { code: code === 0 ? 0 : 0, stdout, stderr: '' }) });
  assert.equal(await detectSignedInHost(mk('github.com\n  ✓ Logged in to github.com account jane (keyring)\n')), undefined);
  assert.equal(await detectSignedInHost(mk(`github.com\n  ✓ Logged in to github.com account jane\n${GHE}\n  ✓ Logged in to ${GHE} account jane-dev\n`)), undefined);
  assert.equal(await detectSignedInHost({ run: async () => ({ code: 1, stdout: '', stderr: 'You are not logged into any GitHub hosts' }) }), undefined);
  assert.equal(await detectSignedInHost({ run: async () => { throw new Error('gh is not installed'); } }).catch(() => 'threw'), 'threw');
});

test('host detection can only ask gh auth status', async () => {
  const ran: string[] = [];
  const r = authStatusOnly({ run: async (c, a) => (ran.push([c, ...a].join(' ')), { code: 0, stdout: '', stderr: '' }) });
  await r.run('gh', ['auth', 'status']);
  await r.run('gh', ['auth', 'status', '--hostname', 'github.com']);
  for (const bad of [['pr', 'merge', '1'], ['auth', 'token'], ['auth', 'status', '--show-token'], ['api', 'user']]) await assert.rejects(r.run('gh', bad), /refused/);
  await assert.rejects(r.run('git', ['auth', 'status']), /refused/);
  assert.equal(ran.length, 2);
});

test('a failing detection never throws out of resolve, and is retried later, not on every call', async () => {
  let n = 0;
  let t = 0;
  const dh = new DefaultHost({ setting: () => undefined, env: () => undefined, now: () => t, detect: async () => { n++; throw new Error('no gh'); } });
  assert.equal(await dh.resolve(), undefined);
  assert.equal(n, 1);
  t = 60_000;
  await dh.resolve();
  assert.equal(n, 1, 'asked again only after five minutes');
});

test('the repo the tickets, the feed and the pull request use carries the Enterprise host', async () => {
  const w = gheWorld();
  const dh = new DefaultHost({ setting: () => undefined, env: () => undefined, detect: w.detect });
  // `jobs.repo` is a bare name:
  const configured = await new GhRepoResolver(w.runner, undefined, 'acme/widget-api', dh).resolveRepo();
  assert.equal(configured, `${GHE}/acme/widget-api`);
  // No `jobs.repo`: `gh repo view` printed a bare nameWithOwner:
  const viewed = await new GhRepoResolver(w.runner, '/work/space', undefined, dh).resolveRepo();
  assert.equal(viewed, `${GHE}/acme/widget-api`);
  assert.equal(parseRepoRef(viewed)?.host, GHE, 'the feed takes its host from this reference (hostOf)');
  // Without a default host, nothing changes (the old behaviour is a github.com repo).
  assert.equal(await new GhRepoResolver(w.runner, undefined, 'acme/widget-api').resolveRepo(), 'acme/widget-api');
});

test('a GHE-configured world never calls github.com: the viewers read every repo from the Enterprise host', async () => {
  const w = gheWorld();
  const dh = new DefaultHost({ setting: () => undefined, env: () => undefined, detect: w.detect });
  const services = buildPrServices({
    gh: w.runner,
    cwd: undefined,
    sidecar: { request: async () => ({}) as never },
    storagePath: path.join(root, 'test-output', 'ghe-host'),
    tickets: { getTicket: async () => { throw new Error('unused'); } },
    // The bare names the setting and the routing table hold:
    repoNames: () => ['acme/widget-api', 'acme/widget-web'],
    defaultHost: () => dh.current(),
    confirm: async () => false,
    seen: new MemorySeenStore(),
    trace: () => undefined,
  });
  await dh.resolve();
  assert.deepEqual(services.targets().map((t) => t.repoArg), [`${GHE}/acme/widget-api`, `${GHE}/acme/widget-web`]);
  await services.source.list(services.targets());
  assert.ok(w.hostsCalled().length > 0, 'it read something');
  assert.deepEqual([...new Set(w.hostsCalled())], [GHE], `every gh api call went to ${GHE}`);
  assert.equal(w.calls.some((c) => c.join(' ').includes('github.com') && c[1] === 'api'), false);
});

test('every place that builds a repo reference is wired to the default host (the viewers had none)', () => {
  const read = (rel: string): string => fs.readFileSync(path.join(root, 'src', rel), 'utf8');
  // The viewers pass one to buildPrServices.
  assert.match(read('viewers/panel.ts'), /defaultHost:\s*\(\)\s*=>/);
  // Every GhRepoResolver built in the extension gets the 4th argument (a call is `new GhRepoResolver(a, b, c, d)`).
  const files = ['inbox/panel.ts', 'live/panel.ts', 'adhoc/panel.ts', 'devagent/pipeline/host.ts'];
  for (const rel of files) {
    const text = read(rel);
    const uses = [...text.matchAll(/new GhRepoResolver\(([^;]*?)\)(?:\.resolveRepo\(\))?[,;)]/g)];
    assert.ok(uses.length > 0, `${rel} builds a GhRepoResolver`);
    for (const u of uses) assert.match(u[1]!, /vsCodeDefaultHost\(|\bdefaultHost\b/, `${rel}: ${u[0].slice(0, 80)}`);
  }
});

test('the setting is declared, empty by default', () => {
  type Props = { properties: Record<string, { default?: unknown }> };
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { contributes: { configuration: Props | Props[] } };
  const blocks = Array.isArray(pkg.contributes.configuration) ? pkg.contributes.configuration : [pkg.contributes.configuration];
  const prop = blocks.map((b) => b.properties['jobs.github.host']).find(Boolean);
  assert.ok(prop, 'jobs.github.host is declared');
  assert.equal(prop.default, '');
});
