// M-7: detection of known lint/test/E2E tools from fake repos, and the policy every check command passes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCommandRefusal, detectCheckTools, e2eSuitesFor, isE2ePath, lookupRepoChecks, normalizeChecksConfig, toChecksConfig, type ToolFiles } from './checkTools.js';

const repo = (files: Record<string, string>): ToolFiles => ({
  has: async (rel) => Object.prototype.hasOwnProperty.call(files, rel),
  read: async (rel) => files[rel],
});

const cmds = (d: { command: string }[]): string[] => d.map((x) => x.command);

test('a node repo with eslint, prettier, vitest and playwright: all four proposed, with the right commands and kinds', async () => {
  const d = await detectCheckTools(
    repo({
      'package.json': JSON.stringify({ scripts: { build: 'tsc' }, devDependencies: { eslint: '9', prettier: '3', vitest: '2', '@playwright/test': '1' } }),
      'eslint.config.js': '',
      'playwright.config.ts': '',
    }),
  );
  assert.deepEqual(cmds(d.lint), ['npx --no-install eslint .', 'npx --no-install prettier --check .']);
  assert.deepEqual(d.tests.map((t) => [t.kind, t.command]), [['unit', 'npx --no-install vitest run'], ['e2e', 'npx --no-install playwright test']]);
  assert.match(d.lint[0]!.why, /eslint\.config\.js/);
});

test('a lint script wins over a direct eslint call; the test script is used when it names the tool; pnpm and yarn shape the command', async () => {
  const d = await detectCheckTools(repo({ 'package.json': JSON.stringify({ scripts: { lint: 'eslint . && prettier --check .', test: 'jest --ci', 'test:e2e': 'cypress run' }, devDependencies: { eslint: '9', prettier: '3', jest: '29', cypress: '13' } }), 'pnpm-lock.yaml': '' }));
  assert.deepEqual(cmds(d.lint), ['pnpm run lint']);
  assert.deepEqual(d.tests.map((t) => [t.tool, t.kind, t.command]), [['Jest', 'unit', 'pnpm test'], ['Cypress', 'e2e', 'pnpm run test:e2e']]);
  const y = await detectCheckTools(repo({ 'package.json': JSON.stringify({ devDependencies: { mocha: '10' } }), 'yarn.lock': '' }));
  assert.deepEqual(cmds(y.tests), ['yarn mocha']);
});

test('node:test is recognised from the test script; the npm placeholder script is not a test', async () => {
  const nt = await detectCheckTools(repo({ 'package.json': JSON.stringify({ scripts: { test: 'node --import tsx --test "src/**/*.test.ts"' } }) }));
  assert.deepEqual(nt.tests.map((t) => [t.tool, t.command]), [['node:test', 'npm test']]);
  const none = await detectCheckTools(repo({ 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }));
  assert.deepEqual(none, { lint: [], tests: [] });
});

test('a Rust repo: clippy and cargo test, workspace aware', async () => {
  const d = await detectCheckTools(repo({ 'Cargo.toml': '[package]\nname="x"\n' }));
  assert.deepEqual(cmds(d.lint), ['cargo clippy --all-targets -- -D warnings']);
  assert.deepEqual(cmds(d.tests), ['cargo test']);
  const w = await detectCheckTools(repo({ 'Cargo.toml': '[workspace]\nmembers=["a"]\n' }));
  assert.deepEqual(cmds(w.tests), ['cargo test --workspace']);
});

test('a python repo with ruff and pytest in pyproject; flake8 from setup.cfg', async () => {
  const d = await detectCheckTools(repo({ 'pyproject.toml': '[tool.ruff]\nline-length=100\n[tool.pytest.ini_options]\ntestpaths=["t"]\n', 'setup.cfg': '[flake8]\nmax-line-length=100\n' }));
  assert.deepEqual(cmds(d.lint), ['ruff check .', 'flake8']);
  assert.deepEqual(cmds(d.tests), ['pytest']);
  const r = await detectCheckTools(repo({ 'requirements-dev.txt': 'pytest==8\nruff==0.5\n' }));
  assert.deepEqual([cmds(r.lint), cmds(r.tests)], [['ruff check .'], ['pytest']]);
});

test('a Go repo: go test always, golangci-lint only with its config', async () => {
  assert.deepEqual(await detectCheckTools(repo({ 'go.mod': 'module x' })), { lint: [], tests: [{ tool: 'go test', kind: 'unit', command: 'go test ./...', why: 'go.mod is present' }] });
  assert.deepEqual(cmds((await detectCheckTools(repo({ 'go.mod': 'module x', '.golangci.yml': '' }))).lint), ['golangci-lint run']);
});

test('an empty repo proposes nothing, a broken package.json does not throw, and the repo profile lines come first', async () => {
  assert.deepEqual(await detectCheckTools(repo({})), { lint: [], tests: [] });
  assert.deepEqual(await detectCheckTools(repo({ 'package.json': '{ not json' })), { lint: [], tests: [] });
  const broken: ToolFiles = { has: async () => { throw new Error('denied'); }, read: async () => { throw new Error('denied'); } };
  assert.deepEqual(await detectCheckTools(broken), { lint: [], tests: [] });
  const p = await detectCheckTools(repo({ 'Cargo.toml': '[package]' }), { lint: 'make lint', test: 'make test' });
  assert.deepEqual(cmds(p.lint), ['make lint', 'cargo clippy --all-targets -- -D warnings']);
  assert.deepEqual(cmds(p.tests), ['make test', 'cargo test']);
});

test('policy: one allowed program per check; chaining, redirects, substitution and unknown programs are refused', () => {
  for (const ok of ['npm test', 'npx --no-install eslint .', 'cargo clippy --all-targets -- -D warnings', 'pytest', '.\\gradlew test', 'pnpm exec prettier --check "**/*.{css,scss}"']) assert.equal(checkCommandRefusal(ok), undefined, ok);
  for (const bad of ['', '   ', 'npm test && rm -rf /', 'npm test; curl x', 'npm test | tee out', 'npm test > out.txt', 'echo $(whoami)', 'npm test `id`', 'rm -rf .', 'curl http://x', 'powershell -c x', 'npm test\nrm x']) assert.ok(checkCommandRefusal(bad), bad);
  assert.ok(checkCommandRefusal(undefined));
  assert.ok(checkCommandRefusal('npm test ' + 'x'.repeat(500)));
});

test('toChecksConfig keeps the saved shape and drops a refused command, saying which', () => {
  const r = toChecksConfig({ lint: [{ tool: 'a', command: 'ruff check .', why: '' }, { tool: 'b', command: 'rm -rf .', why: '' }], tests: [{ tool: 'p', kind: 'e2e', command: 'npx --no-install playwright test', why: '' }] });
  assert.deepEqual(r.config, { lint: ['ruff check .'], tests: [{ kind: 'e2e', command: 'npx --no-install playwright test' }] });
  assert.equal(r.refused.length, 1);
  assert.equal(r.refused[0]!.command, 'rm -rf .');
});

test('lookupRepoChecks and normalizeChecksConfig: key by repo (exact, case, host prefix), bad values dropped', () => {
  const map = { 'Acme/Widget-API': { lint: ['ruff check .', 5, ' '], tests: [{ kind: 'weird', command: 'pytest' }, { kind: 'e2e' }, 'x'] }, other: 'nope' };
  const want = { lint: ['ruff check .'], tests: [{ kind: 'unit', command: 'pytest' }] };
  assert.deepEqual(lookupRepoChecks(map, 'Acme/Widget-API'), want);
  assert.deepEqual(lookupRepoChecks(map, 'acme/widget-api'), want);
  assert.deepEqual(lookupRepoChecks(map, 'github.example.com/acme/widget-api'), want);
  assert.equal(lookupRepoChecks(map, 'acme/other'), undefined);
  assert.equal(lookupRepoChecks(map, undefined), undefined);
  assert.equal(lookupRepoChecks(undefined, 'a/b'), undefined);
  assert.equal(lookupRepoChecks({ 'a/b': 'text' }, 'a/b'), undefined);
  assert.deepEqual(normalizeChecksConfig({}), { lint: [], tests: [] });
  assert.equal(normalizeChecksConfig([]), undefined);
});

test('E2E from the shared catalogue: a device-bound suite runs too, its app built first, with its map; a web one runs from its CLI', async () => {
  const files = ['src/a.ts', 'src/a.spec.ts', 'src/b.ts', 'src/b.spec.ts', 'e2e/jest.config.js', 'e2e/tests/features/login.feature', 'e2e/tests/features/offer.feature', 'e2e/tests/steps/login.steps.ts', 'e2e/tests/steps/offer.steps.ts'];
  const como = await detectCheckTools({
    ...repo({
      'package.json': JSON.stringify({ scripts: { test: 'jest', 'test:e2e': 'node e2e/support/run-e2e.js', 'test:e2e:build': 'detox build --configuration ios.sim.debug' }, devDependencies: { jest: '30', detox: '20', 'jest-cucumber': '4' } }),
      'yarn.lock': '',
      '.detoxrc.js': "module.exports = { configurations: { 'ios.sim.debug': {} } };",
    }),
    all: async () => files,
  });
  const detox = como.tests.find((t) => t.tool === 'Detox')!;
  assert.deepEqual(
    { ...detox, why: undefined },
    { tool: 'Detox', kind: 'e2e', command: 'yarn test:e2e', why: undefined, framework: 'Detox', build: 'yarn test:e2e:build', device: true, specs: '*.feature in e2e/tests/features/ (2 files); *.steps.ts in e2e/tests/steps/ (2 files)', examples: ['e2e/tests/features/login.feature', 'e2e/tests/steps/login.steps.ts', 'e2e/tests/features/offer.feature'], bdd: 'jest-cucumber' },
  );
  const saved = toChecksConfig(como).config.tests;
  assert.deepEqual(saved.map((t) => [t.kind, t.command, t.build, t.device]), [['unit', 'yarn test', undefined, undefined], ['e2e', 'yarn test:e2e', 'yarn test:e2e:build', true]], 'saved, with its build');
  assert.equal(saved[0]!.specs, '*.spec.ts beside the source file they test (2 files)');

  const canonical = await detectCheckTools(repo({ 'package.json': JSON.stringify({ devDependencies: { detox: '20' } }), '.detoxrc.json': '{"configurations":{"android.emu.debug":{}}}' }));
  assert.deepEqual(canonical.tests.map((t) => [t.command, t.build, Boolean(t.held)]), [['npx --no-install detox test -c android.emu.debug', 'npx --no-install detox build -c android.emu.debug', false]]);

  const web = await detectCheckTools(repo({ 'package.json': JSON.stringify({ devDependencies: { nightwatch: '3' } }), 'nightwatch.conf.js': '' }));
  assert.deepEqual(web.tests.map((t) => [t.tool, t.command, t.held]), [['Nightwatch', 'npx --no-install nightwatch', undefined]]);

  const flutter = await detectCheckTools(repo({ 'pubspec.yaml': 'dev_dependencies:\n  integration_test:\n    sdk: flutter\n' }));
  assert.deepEqual(flutter.tests.map((t) => [t.tool, t.command, Boolean(t.held), t.device]), [['Flutter integration_test', 'flutter test integration_test', false, true]]);

  const ios = await detectCheckTools({ ...repo({}), list: async () => ['AppUITests'] });
  assert.match(ios.tests.find((t) => t.tool === 'XCUITest')!.held!, /needs the Xcode scheme/, 'what J.O.B.S cannot know stays named and held');
});

test('Unit and integration runners of every language from the shared catalogue; one that can do more than test, or needs a build, is held', async () => {
  const run = async (files: Record<string, string>, list?: string[]) => {
    const f = repo(files);
    const d = await detectCheckTools(list ? { ...f, list: async () => list } : f);
    return d.tests.map((t) => [t.tool, t.command, Boolean(t.held)]);
  };
  assert.deepEqual(await run({ 'pubspec.yaml': 'dev_dependencies:\n  flutter_test:\n    sdk: flutter\n  test: ^1.0.0\n' }), [['flutter test', 'flutter test', false]], 'Flutter wins over plain dart test');
  assert.deepEqual(await run({ 'mix.exs': '' }), [['ExUnit', 'mix test', false]]);
  assert.deepEqual(await run({ 'gradlew': '#!/bin/sh', 'build.gradle.kts': '' }), [['Gradle (JUnit, Kotest, Spock)', './gradlew test', false]], 'the wrapper wins');
  assert.deepEqual(await run({ 'Gemfile': "gem 'rspec-rails'\n" }), [['RSpec', 'bundle exec rspec', false]]);
  assert.deepEqual(await run({ 'composer.json': '{"require-dev":{"pestphp/pest":"^2","phpunit/phpunit":"^10"}}' }), [['Pest', 'vendor/bin/pest', false]]);
  assert.deepEqual(await run({ 'Package.swift': '.testTarget(name: "AppTests")' }), [['swift test (XCTest, Swift Testing)', 'swift test', false]]);
  assert.deepEqual(await run({}, ['App.sln', 'src']), [['dotnet test (xUnit, NUnit, MSTest)', 'dotnet test', false]]);
  assert.deepEqual(await run({ 'CMakeLists.txt': 'enable_testing()\n' }), [['CTest (GoogleTest, Catch2, doctest)', 'CTest (GoogleTest, Catch2, doctest)', true]]);
  assert.deepEqual(await run({ 'foundry.toml': '' }), [['Foundry (forge test)', 'Foundry (forge test)', true]]);
  for (const c of ['flutter test', 'mix test', './gradlew test', 'bundle exec rspec', 'vendor/bin/pest', 'swift test', 'dotnet test']) assert.equal(checkCommandRefusal(c), undefined, c);
});

test('A change that wrote E2E specs runs the repo\'s own E2E command even with no checks set up; a change without one runs none', async () => {
  const web = repo({
    'package.json': JSON.stringify({ scripts: { test: 'jest -o', 'test:e2e': 'node cypress/support/run-e2e.js', 'test:e2e:open': 'cypress open' }, devDependencies: { cypress: '13' } }),
    'yarn.lock': '',
    'cypress.config.ts': 'export default {}',
  });
  assert.deepEqual(await e2eSuitesFor(web, ['src/reducers/auth.ts', 'cypress/e2e/login.cy.ts']), [{ kind: 'e2e', command: 'yarn test:e2e', framework: 'Cypress' }]);
  assert.deepEqual(await e2eSuitesFor(web, ['src/reducers/auth.spec.ts']), [], 'only unit tests: the unit command covers them');
  assert.ok(isE2ePath('cypress/e2e/user-details.cy.ts') && isE2ePath('e2e/tests/features/login.feature') && isE2ePath('src/login.e2e.ts'));
  assert.ok(!isE2ePath('src/services/ApiService.spec.ts'));
});
