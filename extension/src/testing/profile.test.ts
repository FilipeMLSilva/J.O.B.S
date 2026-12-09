// The testing profile (the spike's first slice): stack and goal, the test layers a repo has, the tools this machine has, and the level.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectLayers, detectStack, testingProfile, toolOfSuite, type RepoFacts } from './profile.js';

const repo = (files: Record<string, string>): RepoFacts => ({ files: Object.keys(files), read: (p) => files[p] });

const WEB = repo({
  'package.json': JSON.stringify({ dependencies: { next: '14' }, devDependencies: { jest: '29', cypress: '13' } }),
  'cypress.config.ts': 'export default { e2e: { setupNodeEvents() {} } }',
  'cypress/support/mocks/backend.ts': 'cy.intercept()',
  'src/app/page.tsx': '',
  '.github/workflows/e2e.yml': 'run: yarn test:e2e',
  'README.md': '# App\n## Testing\nyarn test',
});

test('a Next.js app with Jest and a mocked Cypress suite: web app, unit and mocked E2E, level 2 when Cypress runs here', () => {
  assert.deepEqual(detectStack(WEB), { stack: 'web', goal: 'web-app' });
  assert.deepEqual(detectLayers(WEB), [{ layer: 'unit', tool: 'jest' }, { layer: 'e2e-mocked', tool: 'cypress' }]);
  const p = testingProfile(WEB, { jest: { state: 'present' }, cypress: { state: 'present' } });
  assert.equal(p.level, 2);
  assert.deepEqual(p.recipeSources, ['.github/workflows/e2e.yml', 'README.md'], 'the CI workflow first: it runs unattended');
  assert.match(p.gaps.join('\n'), /no real-world recipe/);
  assert.equal(testingProfile(WEB, { jest: { state: 'present' }, cypress: { state: 'present' } }, { realWorldRecipe: true }).level, 3);
});

test('the same app on a machine without Cypress is level 1: Validation stays with a person, and the gap says why', () => {
  const p = testingProfile(WEB, { jest: { state: 'present' } });
  assert.equal(p.level, 1);
  assert.match(p.gaps.join('\n'), /cypress is not installed: its e2e-mocked suite cannot run/);
});

test('an iOS app with UI tests but no simulator here; a service with no tests at all is level 0', () => {
  const ios = repo({ 'App.xcodeproj/project.pbxproj': '', 'AppTests/LoginTests.swift': '', 'AppUITests/LoginUITests.swift': '' });
  assert.deepEqual(detectStack(ios), { stack: 'ios', goal: 'ios-app' });
  const p = testingProfile(ios, { xcodebuild: { state: 'unusable', why: 'no iOS simulator runtime' } });
  assert.equal(p.level, 0);
  assert.match(p.gaps.join('\n'), /xcodebuild is not usable here \(no iOS simulator runtime\)/);
  const svc = repo({ 'package.json': JSON.stringify({ dependencies: { express: '4' } }), 'src/server.ts': '' });
  const s = testingProfile(svc, {});
  assert.deepEqual([s.stack, s.goal, s.level], ['node-service', 'service', 0]);
  assert.match(s.gaps.join('\n'), /no unit tests[\s\S]*no end-to-end suite/);
});

test('Cucumber features count as an end-to-end layer; infra repos are recognised', () => {
  const bdd = repo({ 'package.json': JSON.stringify({ devDependencies: { '@cucumber/cucumber': '10' } }), 'features/login.feature': 'Feature: Login' });
  assert.deepEqual(detectLayers(bdd), [{ layer: 'behaviour', tool: 'cucumber' }]);
  assert.equal(testingProfile(bdd, { cucumber: { state: 'present' } }).level, 2);
  assert.deepEqual(detectStack(repo({ 'main.tf': '', 'helm/Chart.yaml': '' })), { stack: 'infra', goal: 'infrastructure' });
});

// The suites Setup saved come first, with their command; a device suite needs its simulator too.
test('saved suites: their command and tool lead; a Detox suite on a machine with no simulator is not usable, so the iOS app stays at level 1', () => {
  const ios: RepoFacts = { files: ['App.xcodeproj/project.pbxproj', 'AppTests/LoginTests.swift'], read: () => undefined, suites: [{ kind: 'unit', command: 'xcodebuild test -scheme App', framework: 'XCTest' }, { kind: 'e2e', command: 'yarn detox test', framework: 'Detox', device: true }] };
  assert.deepEqual(detectLayers(ios).slice(0, 2), [{ layer: 'unit', tool: 'xcodebuild', command: 'xcodebuild test -scheme App' }, { layer: 'e2e-real', tool: 'detox', command: 'yarn detox test', device: true }]);
  const none = testingProfile(ios, { xcodebuild: { state: 'present' }, detox: { state: 'present' }, simulator: { state: 'unusable', why: 'no iOS simulator runtime is installed' } });
  assert.equal(none.level, 1);
  assert.match(none.gaps.join('\n'), /detox is not usable here \(no iOS simulator runtime is installed\)/);
  assert.equal(testingProfile(ios, { xcodebuild: { state: 'present' }, detox: { state: 'present' }, simulator: { state: 'present' } }).level, 2);
});

test('toolOfSuite: the framework when named, else the program the command starts (through npx, yarn or npm run)', () => {
  assert.equal(toolOfSuite({ command: 'x', framework: 'XCUITest' }), 'xcodebuild');
  assert.equal(toolOfSuite({ command: 'npx cypress run' }), 'cypress');
  assert.equal(toolOfSuite({ command: 'npm run test:e2e' }), 'test:e2e');
  assert.equal(toolOfSuite({ command: './gradlew test' }), 'gradlew');
});
