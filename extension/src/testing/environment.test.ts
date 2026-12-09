//
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planEnvironment, planLines } from './environment.js';
import type { RepoFacts, ToolProbe } from './profile.js';

const repo = (files: Record<string, string>, suites?: RepoFacts['suites']): RepoFacts => ({ files: Object.keys(files), read: (p) => files[p], ...(suites ? { suites } : {}) });
const ALL: ToolProbe = { node: { state: 'present' }, cypress: { state: 'present' }, xcodebuild: { state: 'present' }, simulator: { state: 'present' }, detox: { state: 'present' }, xcbeautify: { state: 'present' }, docker: { state: 'present' }, aws: { state: 'present' } };

test('an iOS app with Detox: the simulator Detox asks for, Xcode, Detox and xcbeautify (optional); build, then the E2E suite; concrete when they work here', () => {
  const app = repo({
    'package.json': JSON.stringify({ dependencies: { 'react-native': '0.74' }, devDependencies: { detox: '20' }, scripts: { 'test:e2e:build': 'detox build', 'test:e2e': 'node e2e/support/run-e2e.js' } }),
    'yarn.lock': '',
    'ios/App.xcodeproj/project.pbxproj': '',
    '.detoxrc.js': "// \"iPhone 15\" is not installed here\ndevices: { simulator: { device: {\n  type: process.env.DETOX_DEVICE_TYPE || 'iPhone 16e',\n} } }",
  });
  const p = planEnvironment(app, ALL);
  assert.equal(p.kind, 'mobile-ios');
  assert.equal(p.concrete, true);
  assert.match(p.title, /iOS app on the simulator \(iPhone 16e\), driven by Detox and its XCUITest runner/);
  assert.deepEqual(p.requires.map((x) => [x.tool, x.optional === true]), [['xcodebuild', false], ['simulator', false], ['detox', false], ['xcbeautify', true]]);
  assert.deepEqual(p.recipe.steps, [{ kind: 'build', command: 'yarn test:e2e:build' }, { kind: 'run', command: 'yarn test:e2e', layer: 'e2e-real' }]);
  const noSim = planEnvironment(app, { ...ALL, simulator: { state: 'unusable', why: 'no iOS simulator runtime is installed' }, xcbeautify: { state: 'missing' } });
  assert.equal(noSim.concrete, false);
  assert.deepEqual(noSim.missing, ['simulator is not usable here (no iOS simulator runtime is installed): needed to run it (Detox asks for an iPhone 16e)'], 'an optional tool missing is no gap');
});

test('a web app with Cypress: a runner that starts the app itself needs no server; a plain `cypress run` gets the dev server, waited for on its port', () => {
  const pkg = (scripts: Record<string, string>) => JSON.stringify({ dependencies: { next: '14' }, devDependencies: { cypress: '13' }, scripts });
  const self = planEnvironment(repo({ 'package.json': pkg({ dev: 'next dev', 'test:e2e': 'node cypress/support/run-e2e.js' }), 'yarn.lock': '', 'cypress.config.ts': "baseUrl: process.env.E2E_BASE_URL ?? 'http://localhost:3000'", 'cypress/support/run-e2e.js': '// builds the cockpit and starts it on a free port; artifacts/<date>/' }), ALL);
  assert.equal(self.concrete, true);
  assert.deepEqual(self.recipe.steps, [{ kind: 'run', command: 'yarn test:e2e', layer: 'e2e-mocked' }]);
  assert.ok(self.recipe.artifacts.includes('artifacts/**'), 'the runner\'s own report folder');
  const plain = planEnvironment(repo({ 'package.json': pkg({ dev: 'next dev -p 4000', 'cy:run': 'cypress run' }), 'cypress.config.ts': "baseUrl: 'http://localhost:4000'" }), ALL);
  assert.deepEqual(plain.recipe.steps, [{ kind: 'prepare', command: 'npm run dev', background: true, wait: 'http://localhost:4000' }, { kind: 'run', command: 'npm run cy:run', layer: 'e2e-mocked' }]);
  assert.deepEqual(plain.verify.http, { baseUrl: 'http://localhost:4000', health: 'http://localhost:4000' });
});

test('a backend with Docker: deployed by its compose file and torn down after; concrete only with an API suite run against it; a stopped engine is said', () => {
  const files = { 'package.json': JSON.stringify({ dependencies: { express: '4' }, scripts: { test: 'jest' } }), 'yarn.lock': '', 'docker-compose.yml': "services:\n  api:\n    ports:\n      - '8080:8080'\n", 'src/core/routes/health-routes.ts': '' };
  const bare = planEnvironment(repo(files), ALL, 'acme-backend');
  assert.equal(bare.kind, 'service-docker');
  assert.equal(bare.concrete, false);
  assert.deepEqual(bare.recipe.steps, [{ kind: 'prepare', command: 'docker compose up -d --build', wait: 'http://localhost:8080/health' }, { kind: 'teardown', command: 'docker compose down' }]);
  assert.match(bare.missing.join('\n'), /no API or integration suite runs against the deployed service/);
  const api = planEnvironment(repo({ ...files, 'package.json': JSON.stringify({ dependencies: { express: '4' }, scripts: { test: 'jest', 'test:api': 'jest -c jest.api.js' } }) }), ALL, 'acme-backend');
  assert.equal(api.concrete, true);
  assert.equal(api.recipe.steps.at(-1)!.command, 'yarn test:api');
  const stopped = planEnvironment(repo(files), { ...ALL, docker: { state: 'unusable', why: 'Docker is installed but its engine is not running' } }, 'x');
  assert.match(stopped.missing[0]!, /docker is not usable here \(Docker is installed but its engine is not running\)/);
  const plain = planEnvironment(repo({ 'package.json': JSON.stringify({ dependencies: { express: '4' } }), Dockerfile: 'EXPOSE 3001' }), ALL, 'My Api');
  assert.deepEqual(plain.recipe.steps.map((s) => s.command), ['docker build -t jobs-my-api .', 'docker run -d --rm -p 3001:3001 --name jobs-my-api jobs-my-api', 'docker stop jobs-my-api'], 'every step passes the policy');
});

test('nothing to run end to end: the saved suites only, never concrete (the one case a story is offered), said in words', () => {
  const lib = planEnvironment(repo({ 'package.json': JSON.stringify({ devDependencies: { jest: '29' } }) }, [{ kind: 'unit', command: 'yarn test' }]), ALL);
  assert.equal(lib.kind, 'suites');
  assert.equal(lib.concrete, false);
  assert.match(planLines(lib).join('\n'), /Not concrete yet\.[\s\S]*nothing in the repository runs it end to end/);
});
