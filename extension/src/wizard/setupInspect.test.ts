// The setup inspection (items 28-30). Read-only and secret-free: a fake CommandRunner (it records the folder each git call
// ran in), the wizard's FakeFsPort and a Jira made per address.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeJira, type FakeJiraSetup } from '../jira/fakeJira.js';
import { JiraAuthError, JiraHtmlError } from '../jira/errors.js';
import { FakeFsPort } from './fakePorts.js';
import type { CommandRunner } from './ports.js';
import { inspectMachine, parseRemotes, ticketKeysIn, type InspectPorts } from './setupInspect.js';
import type { CommandResult } from './types.js';

// --- 28. The two parsers -----------------------------------------------------------------------------------------------------

test('parseRemotes keeps only the (fetch) lines, with the folder', () => {
  const text = ['origin\thttps://github.com/acme/widget-api.git (fetch)', 'origin\thttps://github.com/acme/widget-api.git (push)', 'upstream  git@ghe.example.test:acme/widget-api.git  (fetch)', 'weird line', ''].join('\n');
  assert.deepEqual(parseRemotes('/work/api', text), [
    { folder: '/work/api', name: 'origin', url: 'https://github.com/acme/widget-api.git' },
    { folder: '/work/api', name: 'upstream', url: 'git@ghe.example.test:acme/widget-api.git' },
  ]);
  assert.deepEqual(parseRemotes('/x', 'origin\thttps://a/b (push)\r\n'), []);
  // A partial clone prints its filter after `(fetch)`.
  assert.deepEqual(parseRemotes('/x', 'origin\thttps://a/b.git (fetch) [blob:none]\n').map((r) => r.url), ['https://a/b.git']);
});

test('ticketKeysIn counts a key once per line, per key, and ignores UTF-8, ISO-8601 and SHA-256', () => {
  const lines = ['feature/ABC-12-retry', 'ABC-12 and ABC-13 fix ABC-12 again', 'Use UTF-8 and ISO-8601 with SHA-256', 'XYZ-4 change', 'ABC-99', 'plain words only', 'lowercase abc-5 is not a key'];
  assert.deepEqual(ticketKeysIn(lines), { ABC: 3, XYZ: 1 });
  assert.deepEqual(ticketKeysIn(['HTTP-2 and TLS-1 and RFC-7231 and CVE-2024 and JSON-1']), {}, 'the rest of the exclusion set');
  assert.deepEqual(ticketKeysIn([]), {});
});

// --- the rig -----------------------------------------------------------------------------------------------------------------

interface GitSpec {
  remote?: string;
  branches?: string;
  log?: string;
  fail?: boolean;
}

interface RigOpts {
  gh?: 'missing' | 'signed-in' | 'both' | 'error' | 'throws' | 'not-signed-in';
  git?: Record<string, GitSpec>;
  folders?: string[];
  settings?: Record<string, unknown>;
  env?: Record<string, string>;
  adopted?: { jiraUrl?: string; projectKey?: string };
  /** Per address; absent = no token saved (jiraFor returns undefined). */
  jira?: Record<string, FakeJiraSetup> | 'no-token';
  htmlEverywhere?: boolean;
}

const out = (stdout: string, code = 0, stderr = ''): CommandResult => ({ code, stdout, stderr });

function rig(opts: RigOpts = {}): { ports: InspectPorts; gitCwds: string[]; fs: FakeFsPort; jiraUrls: string[] } {
  const gitCwds: string[] = [];
  const jiraUrls: string[] = [];
  const fs = new FakeFsPort();
  const gh = opts.gh ?? 'signed-in';
  const runner: CommandRunner = {
    async run(command, args, o) {
      if (command === 'git') {
        const cwd = o?.cwd ?? '';
        if (args[0] === 'remote') gitCwds.push(cwd);
        const spec = opts.git?.[cwd] ?? {};
        if (spec.fail) return out('', 128, 'fatal: not a git repository');
        if (args[0] === 'remote') return out(spec.remote ?? '');
        if (args[0] === 'branch') return out(spec.branches ?? '');
        if (args[0] === 'log') return out(spec.log ?? '');
        return out('');
      }
      assert.equal(command, 'gh');
      if (gh === 'throws') throw new Error('spawn gh EACCES');
      if (gh === 'missing') return { code: 127, stdout: '', stderr: 'gh: command not found' };
      if (gh === 'error') return out('', 1, 'gh: network is unreachable');
      if (gh === 'not-signed-in') return out('', 1, 'You are not logged into any GitHub hosts. Run gh auth login to authenticate.');
      const both = 'github.com\n  ✓ Logged in to github.com account alice (keyring)\nghe.example.test\n  ✓ Logged in to ghe.example.test account alice-e (keyring)\n';
      const one = 'github.com\n  ✓ Logged in to github.com account alice (keyring)\n';
      if (args.includes('--hostname')) return out(gh === 'both' ? one : one);
      return out(gh === 'both' ? both : one);
    },
  };
  const jiraMap = opts.jira && opts.jira !== 'no-token' ? opts.jira : undefined;
  const ports: InspectPorts = {
    runner,
    fs,
    folders: () => opts.folders ?? ['/work/orders-api'],
    setting: (k) => opts.settings?.[k],
    env: (n) => opts.env?.[n],
    adopted: () => opts.adopted,
    jiraFor: () =>
      jiraMap || opts.htmlEverywhere
        ? (url) => {
            jiraUrls.push(url);
            if (opts.htmlEverywhere) return new FakeJira({ url, fail: { serverInfo: new JiraHtmlError('jira.example.test', 200) } });
            const setup = jiraMap![url.replace(/\/+$/, '')];
            if (!setup) return new FakeJira({ url, fail: { serverInfo: new JiraHtmlError('jira.example.test', 404) } });
            return new FakeJira({ url, ...setup });
          }
        : undefined,
  };
  return { ports, gitCwds, fs, jiraUrls };
}

// --- 29. inspectMachine ------------------------------------------------------------------------------------------------------

test('gh not installed, not signed in, and an error each give their own kind with no hosts', async () => {
  assert.deepEqual((await inspectMachine(rig({ gh: 'missing' }).ports)).gh, { kind: 'not-installed', hosts: [] });
  assert.deepEqual((await inspectMachine(rig({ gh: 'not-signed-in' }).ports)).gh, { kind: 'not-signed-in', hosts: [] });
  const err = (await inspectMachine(rig({ gh: 'error' }).ports)).gh;
  assert.equal(err.kind, 'error');
  assert.match(err.message ?? '', /network is unreachable/);
  const thrown = (await inspectMachine(rig({ gh: 'throws' }).ports)).gh;
  assert.equal(thrown.kind, 'error');
  assert.match(thrown.message ?? '', /EACCES/);
});

test('gh signed in to github.com AND an Enterprise host lists both, the account is kept', async () => {
  const facts = await inspectMachine(rig({ gh: 'both' }).ports);
  assert.equal(facts.gh.kind, 'signed-in');
  assert.deepEqual(facts.gh.hosts, ['github.com', 'ghe.example.test']);
  assert.equal(facts.gh.account, 'alice');
  assert.deepEqual((await inspectMachine(rig({ gh: 'signed-in' }).ports)).gh.hosts, ['github.com']);
});

test('remotes, branch names and commit subjects of every open folder become facts; a git failure in one folder leaves the others', async () => {
  const r = rig({
    folders: ['/work/orders-api', '/work/broken', '/work/web'],
    git: {
      '/work/orders-api': { remote: 'origin\thttps://github.com/acme/widget-api.git (fetch)\n', branches: 'main\nfeature/ABC-12-retry\n', log: 'ABC-12 retry the call\nABC-13 log it\nUse UTF-8' },
      '/work/broken': { fail: true },
      '/work/web': { remote: 'origin\thttps://github.com/acme/widget-web.git (fetch)\n', log: 'XYZ-1 start' },
    },
  });
  const facts = await inspectMachine(r.ports);
  assert.deepEqual(facts.folders.map((f) => [f.name, f.ticketKeys]), [['orders-api', { ABC: 3 }], ['broken', {}], ['web', { XYZ: 1 }]]);
  assert.deepEqual(facts.remotes.map((x) => [x.folder, x.url]), [['/work/orders-api', 'https://github.com/acme/widget-api.git'], ['/work/web', 'https://github.com/acme/widget-web.git']]);
});

test('a folder whose inspection throws still appears, empty', async () => {
  const r = rig({ folders: ['/work/a', '/work/b'] });
  const boom = r.ports.runner.run.bind(r.ports.runner);
  let n = 0;
  r.ports.runner = { run: async (c, a, o) => { if (c === 'git' && o?.cwd === '/work/a' && n++ === 0) throw new Error('x'); return boom(c, a, o); } };
  const facts = await inspectMachine(r.ports);
  assert.equal(facts.folders.length, 2, 'git errors are an empty answer, the folder is kept');
});

// Every routed repository (a workspace of 19), up to 30
test('at most 30 folders are looked at', async () => {
  const folders = Array.from({ length: 34 }, (_, i) => `/work/f${i}`);
  const r = rig({ folders });
  const facts = await inspectMachine(r.ports);
  assert.equal(facts.folders.length, 30);
  assert.deepEqual(r.gitCwds, folders.slice(0, 30));
});

test('The routed checkouts and the repositories inside an open folder that is not one are inspected (the workspace holding every checkout)', async () => {
  const r = rig({ folders: ['/ws'] });
  r.fs.seed('/ws/api/.git/HEAD', 'ref');
  r.fs.seed('/ws/web/.git/HEAD', 'ref');
  r.fs.seed('/ws/notes/readme.md', 'x');
  r.fs.seed('/elsewhere/app/.git/HEAD', 'ref');
  const { repoFolders } = await import('./setupInspect.js');
  assert.deepEqual(await repoFolders({ ...r.ports, repos: () => ['/elsewhere/app', '/missing'] }), ['/elsewhere/app', '/ws/api', '/ws/web']);
});

test('Dependabot and Renovate files are detected per folder', async () => {
  const r = rig({ folders: ['/work/a', '/work/b', '/work/c'] });
  r.fs.seed('/work/a/.github/dependabot.yml', 'version: 2');
  r.fs.seed('/work/b/.github/dependabot.yaml', 'version: 2');
  r.fs.seed('/work/b/renovate.json', '{}');
  r.fs.seed('/work/c/.github/renovate.json5', '{}');
  const facts = await inspectMachine(r.ports);
  assert.deepEqual(facts.folders.map((f) => [f.name, f.hasDependabot, f.hasRenovate]), [['a', true, false], ['b', true, true], ['c', false, true]]);
});

test('the settings are read as they are: strings trimmed, the ignore list filtered to strings', async () => {
  const facts = await inspectMachine(rig({ settings: { repo: ' acme/widget-api ', 'github.host': 'ghe.example.test', 'jira.projectKey': 'ABC', 'prs.ignore': ['a', 5, 'b'] } }).ports);
  assert.deepEqual(facts.settings, { repo: 'acme/widget-api', githubHost: 'ghe.example.test', jiraUrl: '', jiraProject: 'ABC', acceptanceField: '', prsIgnore: ['a', 'b'] });
  assert.deepEqual((await inspectMachine(rig({ settings: { 'prs.ignore': 'nope' } }).ports)).settings.prsIgnore, []);
});

// --- 30. Never asks for a secret; the Jira check -------------------------------------------------------------------------------

const GOOD: FakeJiraSetup = {
  projects: [{ key: 'XYZ', name: 'Other' }],
  fields: [{ id: 'customfield_10', name: 'Acceptance Criteria', custom: true }, { id: 'customfield_11', name: 'Definition of Done', custom: true }],
};

test('no saved token: status not-checked, the first address is reported, and nothing was called', async () => {
  const r = rig({ jira: 'no-token', settings: { 'jira.url': 'https://jira.example.test' }, env: { JOBS_JIRA_URL: 'https://env.example.test' } });
  const facts = await inspectMachine(r.ports);
  assert.deepEqual(facts.jira, { url: 'https://jira.example.test', tokenSaved: false, status: 'not-checked', projects: [], acceptanceFields: [] });
  assert.equal(facts.envJiraUrl, 'https://env.example.test');
  assert.deepEqual(r.jiraUrls, []);
  const none = await inspectMachine(rig({ jira: 'no-token' }).ports);
  assert.deepEqual(none.jira, { tokenSaved: false, status: 'not-checked', projects: [], acceptanceFields: [] }, 'no address at all');
});

test('a saved token but no address anywhere: not-checked with tokenSaved true', async () => {
  const facts = await inspectMachine(rig({ jira: {} }).ports);
  assert.deepEqual(facts.jira, { tokenSaved: true, status: 'not-checked', projects: [], acceptanceFields: [] });
});

test('a working Jira: user, visible projects and the acceptance fields are collected, whatever project the person hinted', async () => {
  // Regression (the project hint stopped the chain before the fields): the adopted project ABC is NOT visible to this token.
  const r = rig({ jira: { 'https://jira.example.test': GOOD }, settings: { 'jira.url': 'https://jira.example.test', 'jira.projectKey': 'ABC' }, adopted: { projectKey: 'ABC' } });
  const { jira } = await inspectMachine(r.ports);
  assert.equal(jira.status, 'ok');
  assert.equal(jira.tokenSaved, true);
  assert.equal(jira.user, 'alice');
  assert.deepEqual(jira.projects, ['XYZ']);
  assert.deepEqual(jira.acceptanceFields, [{ id: 'customfield_10', name: 'Acceptance Criteria' }, { id: 'customfield_11', name: 'Definition of Done' }]);
});

test('a corrected /jira context path is the checked URL', async () => {
  const r = rig({ jira: { 'https://jira.example.test/jira': GOOD }, settings: { 'jira.url': 'https://jira.example.test/' } });
  const { jira } = await inspectMachine(r.ports);
  assert.equal(jira.status, 'ok');
  assert.equal(jira.url, 'https://jira.example.test/jira');
  assert.deepEqual(r.jiraUrls, ['https://jira.example.test', 'https://jira.example.test/jira', 'https://jira.example.test/jira'], 'the typed address, the corrected one, then the client for the connection test');
});

test('a Jira that answers with an HTML page: failed, html true, and the words say what to do', async () => {
  const r = rig({ htmlEverywhere: true, settings: { 'jira.url': 'https://jira.example.test' } });
  const { jira } = await inspectMachine(r.ports);
  assert.equal(jira.status, 'failed');
  assert.equal(jira.html, true);
  assert.equal(jira.tokenSaved, true);
  assert.match(jira.detail ?? '', /web page instead of JSON|did not answer/);
  assert.deepEqual(jira.projects, []);
});

test('a refused token is failed without html; the address list is the setting, then the variable, then the adopted one, once each', async () => {
  const r = rig({ jira: { 'https://jira.example.test': { fail: { myself: new JiraAuthError('jira.example.test') } } }, settings: { 'jira.url': 'https://jira.example.test/' }, env: { JOBS_JIRA_URL: 'https://jira.example.test' }, adopted: { jiraUrl: 'https://other.example.test' } });
  const { jira } = await inspectMachine(r.ports);
  assert.equal(jira.status, 'failed');
  assert.equal(jira.html, undefined);
  assert.equal(jira.url, 'https://jira.example.test');
  const fallback = await inspectMachine(rig({ jira: {}, env: { JOBS_JIRA_URL: 'https://env.example.test' }, adopted: { jiraUrl: 'https://adopted.example.test' } }).ports);
  assert.equal(fallback.jira.url, 'https://env.example.test', 'the variable beats the adopted address');
});

test('the inspection never asks for a secret: the only credential seam is jiraFor, called without arguments', async () => {
  const r = rig({ jira: { 'https://jira.example.test': GOOD }, settings: { 'jira.url': 'https://jira.example.test' } });
  let args = -1;
  const orig = r.ports.jiraFor;
  r.ports.jiraFor = (...a: unknown[]) => { args = a.length; return (orig as () => ReturnType<InspectPorts['jiraFor']>)(); };
  await inspectMachine(r.ports);
  assert.equal(args, 0);
  assert.equal(r.fs.writes.length, 0, 'and nothing was written');
});
