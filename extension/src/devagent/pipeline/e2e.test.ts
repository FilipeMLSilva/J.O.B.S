// The Tests step always writes the unit tests; a repository with an E2E setup also gets its E2E specs for the criteria, in that
// framework's conventions, and one without says "no E2E setup in <repo>".

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectE2e, e2eLine } from './e2e.js';
import { testsTask } from './session.js';

function repo(files: Record<string, string>, dirs: string[] = []): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'jobs-e2e-'));
  for (const d of dirs) mkdirSync(join(root, d), { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(root, f), text);
  return { root, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('detectE2e: Cypress, Playwright, Detox, WebdriverIO and Maestro from what the repository keeps at its root; none in a plain one', async () => {
  const cases: [Record<string, string>, string[], string[]][] = [
    [{ 'cypress.config.ts': '' }, [], ['Cypress (cypress.config.ts)']],
    [{}, ['cypress/e2e'], ['Cypress (cypress/)']],
    [{ 'playwright.config.mjs': '' }, [], ['Playwright (playwright.config.mjs)']],
    [{ '.detoxrc.js': '' }, [], ['Detox (.detoxrc.js)']],
    [{ 'package.json': JSON.stringify({ devDependencies: { detox: '20' } }) }, ['e2e'], ['Detox (e2e/ with detox in package.json)']],
    [{ 'package.json': JSON.stringify({ devDependencies: { detox: '20' } }) }, [], []],
    [{ 'wdio.conf.ts': '' }, [], ['WebdriverIO (wdio.conf.ts)']],
    [{ 'package.json': JSON.stringify({ devDependencies: { '@wdio/cli': '8' } }) }, [], ['WebdriverIO (@wdio/cli in package.json)']],
    [{}, ['.maestro'], ['Maestro (.maestro/)']],
    [{ 'package.json': '{not json', 'jest.config.js': '' }, ['src'], []],
  ];
  for (const [files, dirs, want] of cases) {
    const r = repo(files, dirs);
    try {
      assert.deepEqual((await detectE2e(r.root)).map((s) => `${s.framework} (${s.evidence})`), want, JSON.stringify({ files, dirs }));
    } finally {
      r.done();
    }
  }
  assert.deepEqual(await detectE2e(join(tmpdir(), 'jobs-e2e-does-not-exist')), []);
  assert.equal(e2eLine('acme-app', []), 'no E2E setup in acme-app');
});

test('The shared catalogue: Detox with jest-cucumber (the field app), and web, mobile, Android, iOS, Flutter, Python, JVM and PHP setups', async () => {
  const cases: [Record<string, string>, string[], string[]][] = [
    [{ '.detoxrc.js': '', 'package.json': JSON.stringify({ devDependencies: { detox: '20', 'jest-cucumber': '4' } }) }, ['e2e'], ['Detox (.detoxrc.js)']],
    [{ 'package.json': JSON.stringify({ detox: { configurations: {} } }) }, [], ['Detox ("detox" in package.json)']],
    [{ 'nightwatch.conf.js': '' }, [], ['Nightwatch (nightwatch.conf.js)']],
    [{ 'codecept.conf.ts': '' }, [], ['CodeceptJS (codecept.conf.ts)']],
    [{ '.testcaferc.json': '' }, [], ['TestCafe (.testcaferc.json)']],
    [{ 'protractor.conf.js': '' }, [], ['Protractor (protractor.conf.js)']],
    [{ '.appiumrc.json': '' }, [], ['Appium (.appiumrc.json)']],
    [{ 'pubspec.yaml': 'dev_dependencies:\n  integration_test:\n    sdk: flutter\n  patrol: ^3.0.0\n' }, [], ['Flutter integration_test (integration_test in pubspec.yaml)', 'Patrol (patrol in pubspec.yaml)']],
    [{ 'requirements.txt': 'pytest-playwright==0.5\n' }, [], ['Playwright (pytest-playwright in the Python manifests)']],
    [{ 'requirements.txt': 'selenium==4\nrobotframework==7\n' }, ['tests'], ['Robot Framework (robotframework in the Python manifests)']],
    [{ 'composer.json': JSON.stringify({ 'require-dev': { 'laravel/dusk': '^8' } }) }, [], ['Laravel Dusk (laravel/dusk in composer.json)']],
    [{ 'pom.xml': '<groupId>com.intuit.karate</groupId>' }, [], ['Karate (com.intuit.karate in the Gradle or Maven build)']],
    [{ 'package.json': JSON.stringify({ dependencies: { puppeteer: '22' } }) }, [], []],
    [{ 'package.json': JSON.stringify({ dependencies: { 'selenium-webdriver': '4' } }) }, ['tests'], ['Selenium WebDriver (tests/ with selenium-webdriver in package.json)']],
  ];
  for (const [files, dirs, want] of cases) {
    const r = repo(files, dirs);
    try {
      assert.deepEqual((await detectE2e(r.root)).map((s) => `${s.framework} (${s.evidence})`), want, JSON.stringify({ files, dirs }));
    } finally {
      r.done();
    }
  }
  // An androidTest/ folder is not Espresso (Detox keeps its DetoxTest.java there); the Gradle coordinate is.
  const rn = repo({ '.detoxrc.js': '' }, ['android/app/src/androidTest/java']);
  try {
    assert.deepEqual((await detectE2e(rn.root)).map((s) => s.framework), ['Detox']);
  } finally {
    rn.done();
  }
  // A listing finds an Xcode UI test target and .robot suites.
  const ios = repo({ 'tests/login.robot': '' }, ['ios/AppUITests', 'tests']);
  try {
    assert.deepEqual((await detectE2e(ios.root)).map((s) => `${s.framework} (${s.evidence})`), ['Robot Framework (tests/login.robot)', 'XCUITest (ios/AppUITests/)']);
  } finally {
    ios.done();
  }
  // The writer is told where specs live, the BDD layer and that it needs a device.
  const como = repo({ '.detoxrc.js': '', 'package.json': JSON.stringify({ devDependencies: { detox: '20', 'jest-cucumber': '4' } }) });
  try {
    const [d] = await detectE2e(como.root);
    assert.equal(d!.device, true);
    assert.match(d!.hint!, /^specs: e2e\/.*; written as Gherkin \.feature files with step definitions \(jest-cucumber\); run: detox build -c <configuration>, then detox test -c <configuration> \(needs a simulator, emulator or device and a built app\)$/);
    assert.match(testsTask(['A'], [{ repo: 'acme/app', setups: [d!] }]), /acme\/app has an end-to-end setup \(Detox: \.detoxrc\.js; specs: e2e\/.*jest-cucumber/);
  } finally {
    como.done();
  }
});

test('testsTask: unit tests always; E2E specs in the framework that is there (never a new one); "no E2E setup in <repo>" where there is none', () => {
  const plain = testsTask(['The dashboard updates at once.']);
  assert.match(plain, /Always write or update the unit tests of the change/);
  assert.match(plain, /1\. The dashboard updates at once\./);
  assert.doesNotMatch(plain, /E2E/);
  const mixed = testsTask(['A'], [
    { repo: 'acme/web', setups: [{ framework: 'Cypress', evidence: 'cypress.config.ts' }] },
    { repo: 'acme/api', setups: [] },
  ]);
  assert.match(mixed, /acme\/web has an end-to-end setup \(Cypress: cypress\.config\.ts\)\. In addition to the unit tests, add or update the E2E specs that cover the acceptance criteria above in that framework, following the conventions of the existing specs/);
  assert.match(mixed, /Do not add a new E2E framework\./);
  assert.match(mixed, /No E2E setup in acme\/api: unit tests only there/);
});
