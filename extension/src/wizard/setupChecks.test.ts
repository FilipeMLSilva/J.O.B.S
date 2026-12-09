// M-7: the setup proposal scans each repo for known lint/test tools and proposes per-repo checks, saved only through the one confirm
// (planWrites), into `jobs.checks.repos`, and never over an entry the person already has. Fake repos on the wizard's FakeFsPort.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lookupRepoChecks } from '../devagent/pipeline/checkTools.js';
import { FakeFsPort } from './fakePorts.js';
import type { CommandRunner } from './ports.js';
import { inspectMachine, type InspectPorts } from './setupInspect.js';
import { buildProposal, planWrites } from './setupProposal.js';

const FOLDERS = { node: '/work/web', rust: '/work/core', py: '/work/ml', empty: '/work/empty' };

function rig(settings: Record<string, unknown> = {}, profiles: Record<string, string> = {}): InspectPorts {
  const fs = new FakeFsPort();
  fs.seed('/work/web/package.json', JSON.stringify({ scripts: {}, devDependencies: { eslint: '9', vitest: '2', '@playwright/test': '1' } }));
  fs.seed('/work/web/eslint.config.js', '');
  fs.seed('/work/web/playwright.config.ts', '');
  fs.seed('/work/core/Cargo.toml', '[package]\nname = "core"\n');
  fs.seed('/work/ml/pyproject.toml', '[tool.ruff]\n[tool.pytest.ini_options]\n');
  const remotes: Record<string, string> = {
    [FOLDERS.node]: 'origin\thttps://github.com/acme/web.git (fetch)',
    [FOLDERS.rust]: 'origin\thttps://github.com/acme/core.git (fetch)',
    [FOLDERS.py]: 'origin\thttps://github.com/acme/ml.git (fetch)',
  };
  const runner: CommandRunner = {
    async run(command, args, o) {
      if (command === 'git' && args[0] === 'remote') return { code: 0, stdout: remotes[o?.cwd ?? ''] ?? '', stderr: '' };
      if (command === 'git') return { code: 0, stdout: '', stderr: '' };
      return { code: 127, stdout: '', stderr: 'gh: command not found' };
    },
  };
  return { runner, fs, folders: () => Object.values(FOLDERS), setting: (k) => settings[k], env: () => undefined, adopted: () => undefined, jiraFor: () => undefined, profileFor: async (f) => profiles[f] };
}

const NONE = { repo: '', githubHost: '', jiraUrl: '', jiraProject: '', acceptanceField: '', prsIgnore: [] as string[] };

test('inspection finds the tools of a node, a Rust, a python and an empty repo, each under its origin repo key', async () => {
  const facts = await inspectMachine(rig());
  const p = buildProposal(facts);
  const byKey = Object.fromEntries((p.checks ?? []).map((c) => [c.repoKey, c.config]));
  assert.deepEqual(Object.keys(byKey).sort(), ['acme/core', 'acme/ml', 'acme/web']);
  assert.deepEqual(byKey['acme/web'], { lint: ['npx --no-install eslint .'], tests: [{ kind: 'unit', command: 'npx --no-install vitest run' }, { kind: 'e2e', command: 'npx --no-install playwright test', framework: 'Playwright' }] });
  assert.deepEqual(byKey['acme/core'], { lint: ['cargo clippy --all-targets -- -D warnings'], tests: [{ kind: 'unit', command: 'cargo test' }] });
  assert.deepEqual(byKey['acme/ml'], { lint: ['ruff check .'], tests: [{ kind: 'unit', command: 'pytest' }] });
  assert.ok(!(p.checks ?? []).some((c) => c.folder === 'empty'), 'the empty repo proposes nothing');
  assert.ok(p.notes.some((n) => /acme\/web: lint: ESLint; tests: Vitest, Playwright \(E2E\)/.test(n.text)), 'the preview names the tools in plain words');
});

test('Setup maps each repo\'s tests once: a new repo gets its suites with their map; an existing entry keeps its commands and gains the map', async () => {
  const ports = rig({ 'checks.repos': { 'acme/core': { lint: ['my lint'], tests: [{ kind: 'unit', command: 'make test' }] } } });
  const fs = ports.fs as FakeFsPort;
  fs.seed('/work/web/src/a.ts', '');
  fs.seed('/work/web/src/a.test.ts', '');
  fs.seed('/work/core/tests/api.rs', '');
  const facts = await inspectMachine(ports);
  const p = buildProposal(facts);
  const web = (p.checks ?? []).find((c) => c.repoKey === 'acme/web')!;
  assert.equal(web.config.tests[0]!.specs, '*.test.ts beside the source file they test (1 file)');
  const core = (p.checks ?? []).find((c) => c.repoKey === 'acme/core')!;
  assert.deepEqual(core.mapped?.tests, [{ kind: 'unit', command: 'make test', framework: 'cargo test', specs: '*.rs in tests/ (1 file)', examples: ['tests/api.rs'] }], 'the person\'s command stays');
  const writes = planWrites(p, { ...NONE, checksRepos: { 'acme/core': { lint: ['my lint'], tests: [{ kind: 'unit', command: 'make test' }] } } }, { ignore: false });
  const saved = writes.find((w) => w.key === 'jobs.checks.repos')!.value as Record<string, { lint: string[]; tests: { command: string; specs?: string }[] }>;
  assert.deepEqual(saved['acme/core']!.lint, ['my lint']);
  assert.equal(saved['acme/core']!.tests[0]!.specs, '*.rs in tests/ (1 file)');
  assert.match(writes.find((w) => w.key === 'jobs.checks.repos')!.display, /acme\/core: the test map is added to its checks \(cargo test\); the commands stay as they are/);
});

// An existing entry keeps every command of the person's and
// gains the kinds of suite it has none of (here its unit and E2E suites); its own lint stands
test('the one confirm saves the proposal into jobs.checks.repos, merged with the entries already there; an existing entry keeps its commands and gains the suites it lacks', async () => {
  const mine = { lint: ['my lint'], tests: [] as unknown[] };
  const facts = await inspectMachine(rig({ 'checks.repos': { 'acme/web': mine, 'acme/other': { lint: [], tests: [] } } }));
  const p = buildProposal(facts);
  assert.equal(p.checks!.find((c) => c.repoKey === 'acme/web')!.existing, true);
  const writes = planWrites(p, facts.settings, { ignore: false });
  const w = writes.find((x) => x.key === 'jobs.checks.repos')!;
  const saved = w.value as Record<string, unknown>;
  assert.deepEqual(saved['acme/web'], { lint: ['my lint'], tests: [{ kind: 'unit', command: 'npx --no-install vitest run' }, { kind: 'e2e', command: 'npx --no-install playwright test', framework: 'Playwright' }] }, 'the person\'s lint stands; the missing suites are added');
  assert.deepEqual(saved['acme/other'], { lint: [], tests: [] }, 'unrelated entries stay');
  assert.deepEqual(lookupRepoChecks(saved, 'acme/core')?.tests, [{ kind: 'unit', command: 'cargo test' }]);
  assert.deepEqual(lookupRepoChecks(saved, 'acme/ml')?.lint, ['ruff check .']);
  assert.match(w.display, /acme\/core: lint cargo clippy/);
  assert.match(w.display, /acme\/web: adds the unit suite `npx --no-install vitest run` and the E2E suite `npx --no-install playwright test` \(Playwright\); your commands stay as they are/);
});

test('without a confirm nothing is written: building the proposal and planning change no setting; checks:false drops the write; nothing found plans nothing', async () => {
  const fs = new FakeFsPort();
  const ports = rig();
  const facts = await inspectMachine({ ...ports, fs });
  assert.deepEqual(fs.writes, []);
  const p = buildProposal(facts);
  assert.ok(!planWrites(p, facts.settings, { ignore: false, checks: false }).some((w) => w.key === 'jobs.checks.repos'));
  const none = buildProposal(await inspectMachine({ ...ports, fs, folders: () => [FOLDERS.empty] }));
  assert.equal(none.checks, undefined);
  assert.ok(!planWrites(none, { ...NONE }, { ignore: false }).some((w) => w.key === 'jobs.checks.repos'));
});

test('the repo profile\'s own lint: and test: lines are proposed first', async () => {
  const profile = '---\nrepo: acme/core\nlint: make lint\ntest: make test\n---\n';
  const p = buildProposal(await inspectMachine(rig({}, { [FOLDERS.rust]: profile })));
  const core = p.checks!.find((c) => c.repoKey === 'acme/core')!;
  assert.deepEqual(core.config.lint, ['make lint', 'cargo clippy --all-targets -- -D warnings']);
  assert.deepEqual(core.config.tests.map((t) => t.command), ['make test', 'cargo test']);
});

test('a command the policy refuses never reaches the saved value, and the preview says it was left out', async () => {
  const profile = '---\nlint: rm -rf . && echo\n---\n';
  const p = buildProposal(await inspectMachine(rig({}, { [FOLDERS.rust]: profile })));
  const core = p.checks!.find((c) => c.repoKey === 'acme/core')!;
  assert.deepEqual(core.config.lint, ['cargo clippy --all-targets -- -D warnings']);
  assert.equal(core.refused.length, 1);
  assert.ok(p.notes.some((n) => /Left out by the command policy: rm -rf/.test(n.text)));
});

test('two open folders of the same repository give one entry, not two', () => {
  const detected = { lint: [], tests: [{ tool: 'cargo test', kind: 'unit' as const, command: 'cargo test', why: '' }] };
  const f = (path: string, name: string) => ({ path, name, hasDependabot: false, hasRenovate: false, ticketKeys: {}, checks: detected });
  const p = buildProposal({
    gh: { kind: 'unknown', hosts: [] },
    remotes: [{ folder: '/a/core', name: 'origin', url: 'https://github.com/acme/core.git' }, { folder: '/b/core', name: 'origin', url: 'https://github.com/Acme/Core.git' }],
    folders: [f('/a/core', 'core'), f('/b/core', 'core')],
    settings: { ...NONE },
    adopted: {},
    jira: { tokenSaved: false, status: 'not-checked', projects: [], acceptanceFields: [] },
  });
  assert.equal(p.checks!.length, 1);
});
