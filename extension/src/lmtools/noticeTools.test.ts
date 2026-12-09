// The "I notice" detections with per-repository memory, driven through the real entries: the LM tools' `run` (SETUP_TOOLS, the defs lmtools/register.ts registers)
// over the fixture repositories in test-fixtures/notice/. Written, NOT run (the 2.5.1 parallel round).

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { SETUP_TOOLS, setCardDefs, type SetupToolDeps } from './setupTools.js';
import { buildDefs, readSchemas, type SettingsStore } from '../wizard/settingsModel.js';
import { fsReaders } from '../knowledge/noticeFs.js';
import { detectNotices } from '../knowledge/notice.js';
import type { NoticeMemoryPort } from '../knowledge/noticeMemory.js';
import { repoFilesOf } from '../knowledge/noticeFs.js';
import type { ConfigPorts } from './configCatalog.js';
import type { NoticePorts } from './noticeTools.js';

const root = join(__dirname, '..', '..');
const fixtures = join(root, 'test-fixtures', 'notice');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { contributes: { configuration: unknown; languageModelTools: { name: string; inputSchema: { properties: Record<string, unknown>; required: string[] } }[] } };
const DEFS = buildDefs(pkg.contributes.configuration as never);
const tool = (name: string) => SETUP_TOOLS.find((t) => t.name === name)!;

class Store implements SettingsStore {
  values = new Map<string, unknown>();
  writes: { key: string; value: unknown }[] = [];
  read(key: string) {
    const schema = readSchemas(pkg.contributes.configuration as never)[key];
    return { value: this.values.has(key) ? this.values.get(key) : schema?.default, userSet: this.values.has(key), overridden: false };
  }
  async write(key: string, value: unknown): Promise<void> {
    this.writes.push({ key, value });
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
  }
}

const ROSTER: Record<string, string> = {
  'acme/mobile-app': join(fixtures, 'detox-app'),
  'acme/web-app': join(fixtures, 'playwright-web'),
  'acme/billing-service': join(fixtures, 'pytest-service'),
  'acme/scraper-lib': join(fixtures, 'plain-library'),
};

function rig(roster: Record<string, string> = ROSTER) {
  const store = new Store();
  const memory = { text: undefined as string | undefined, writes: 0 };
  const memoryPort: NoticeMemoryPort = { read: () => memory.text, write: (t) => void ((memory.text = t), (memory.writes += 1)) };
  const notice: NoticePorts = { repos: () => Object.entries(roster).map(([name, path]) => ({ name, path })), readers: (p) => fsReaders(p), memory: memoryPort, now: () => '2026-11-23T10:00:00Z' };
  const config = { notice } as unknown as ConfigPorts;
  const deps: SetupToolDeps = { defs: DEFS, store, secrets: { has: async () => false, capture: async () => false }, verify: async () => undefined, instructions: async () => undefined, guideline: async () => '', config, trace: () => undefined };
  setCardDefs(DEFS);
  return { deps, store, memory, roster };
}

const scan = (deps: SetupToolDeps, repo?: string) => tool('jobs_noticeScan').run(repo ? { repo } : {}, deps);
const ids = (text: string): string[] => [...text.matchAll(/\[id ([a-z0-9]+:[a-z0-9]+)\]/g)].map((m) => m[1]!);
const section = (text: string, repo: string): string => text.split(/^## /m).find((b) => b.startsWith(`${repo}\n`)) ?? '';

/** A scratch copy of a fixture, for the tests that change a repository. */
function scratch(name: string): { dir: string; done: () => void } {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'jobs-notice-'));
  fs.cpSync(join(fixtures, name), dir, { recursive: true });
  return { dir, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('M7 scan: one card per match, each with its evidence and the exact preview of the setting it would write; a plain library that depends on playwright raises none', async () => {
  const { deps } = rig();
  const all = await scan(deps);
  assert.deepEqual(ids(section(all, 'acme/mobile-app')), ['e2e:detox']);
  assert.deepEqual(ids(section(all, 'acme/web-app')), ['e2e:playwright']);
  assert.deepEqual(ids(section(all, 'acme/billing-service')), ['unit:pytest']);
  assert.deepEqual(ids(section(all, 'acme/scraper-lib')), [], 'acceptance 1: a library dependency with no config and no suite is not a match');
  assert.match(section(all, 'acme/scraper-lib'), /No new "I notice" cards/);
  const detox = section(all, 'acme/mobile-app');
  assert.match(detox, /I notice mobile-app uses \*\*Detox\*\*/);
  assert.match(detox, /Evidence: \.detoxrc\.js is present/);
  assert.match(detox, /Preview, exactly what Configure now writes \(Settings screen, Checks per repo\): jobs\.checks\.repos = \{"acme\/mobile-app":/);
  assert.match(detox, /"framework":"Detox"/);
  assert.match(detox, /\[Configure now\] \[Not now\] \[Never for this repo\]/);
  assert.match(section(all, 'acme/billing-service'), /Profile line: .*Documentation: Architecture decision records/);
  assert.match(await scan(deps, 'billing-service'), /^1 "I notice" card to propose/, 'a repository is found by its short name');
});

test('M7 scan: it writes nothing to a setting; the answer is what the memory records', async () => {
  const { deps, store, memory } = rig();
  await scan(deps);
  await scan(deps, 'acme/web-app');
  assert.deepEqual(store.writes, []);
  assert.equal(memory.writes, 0);
  assert.match(await tool('jobs_noticeScan').run({ repo: 'nobody/none' }, deps), /^Refused: nobody\/none is not in the roster/);
});

test('M7 not recognised: a language with no unit-runner match and a test folder with no match are listed, with Add by hand, never silent', async () => {
  const { deps } = rig();
  const all = await scan(deps);
  const mobile = section(all, 'acme/mobile-app');
  assert.match(mobile, /Not recognised: TypeScript \(3 source files\) has no unit-test runner in the catalogue\. Next step: Add by hand\./);
  assert.doesNotMatch(mobile, /test folder/, 'e2e/ is covered by Detox');
  assert.match(section(all, 'acme/scraper-lib'), /Not recognised: the test folder tests\/ \(1 file\) matches no e2e framework or test runner\. Next step: Add by hand\./);
  assert.doesNotMatch(section(all, 'acme/billing-service'), /Not recognised/, 'Python is covered by pytest');
});

test('M7 answer: configured is refused before the write went through the card, and accepted after it', async () => {
  const { deps, store, memory } = rig();
  const refused = await tool('jobs_noticeAnswer').run({ repo: 'acme/mobile-app', id: 'e2e:detox', answer: 'configured' }, deps);
  assert.match(refused, /^Refused: jobs\.checks\.repos does not hold the proposed value yet/);
  assert.equal(memory.writes, 0, 'nothing recorded');
  // the card path: the preview's key and value, through jobs_setupApply
  const [card] = await detectNotices(repoFilesOf(ROSTER['acme/mobile-app']!), fsReaders(ROSTER['acme/mobile-app']!), { repoKey: 'acme/mobile-app', checksRepos: store.read('jobs.checks.repos').value });
  assert.ok(card, 'the card exists');
  assert.match(tool('jobs_setupApply').confirmation!({ key: card.proposed.key, value: card.proposed.value }).message, /^Set jobs\.checks\.repos to /);
  assert.match(await tool('jobs_setupApply').run({ key: card.proposed.key, value: card.proposed.value }, deps), /^Saved jobs\.checks\.repos = /);
  assert.equal(store.writes.length, 1);
  assert.match(await tool('jobs_noticeAnswer').run({ repo: 'acme/mobile-app', id: 'e2e:detox', answer: 'configured' }, deps), /^Recorded: e2e:detox is configured for acme\/mobile-app/);
  assert.equal(memory.writes, 1);
  assert.deepEqual(ids(await scan(deps, 'acme/mobile-app')), [], 'already set up: no card any more');
});

test('M7 answer: inputs are checked (answer, id shape, repository, a card that is not there)', async () => {
  const { deps, memory } = rig();
  const answer = (input: Record<string, unknown>) => tool('jobs_noticeAnswer').run(input, deps);
  assert.match(await answer({ repo: 'acme/web-app', id: 'e2e:playwright', answer: 'later' }), /^Refused: answer is one of/);
  assert.match(await answer({ repo: 'acme/web-app', id: 'Playwright', answer: 'never' }), /^Refused: id is the card id/);
  assert.match(await answer({ repo: 'nobody/none', id: 'e2e:playwright', answer: 'never' }), /^Refused: nobody\/none is not in the roster/);
  assert.match(await answer({ repo: 'acme/scraper-lib', id: 'e2e:playwright', answer: 'never' }), /^Refused: acme\/scraper-lib has no "e2e:playwright" card now/);
  assert.equal(memory.writes, 0);
});

test('M7 memory: Not now hides a card until its fingerprint changes; Never survives the drift', async () => {
  const web = scratch('playwright-web');
  const lib = scratch('playwright-web');
  try {
    const { deps } = rig({ 'acme/web-app': web.dir, 'acme/web-two': lib.dir });
    const a = tool('jobs_noticeAnswer');
    assert.deepEqual(ids(await scan(deps, 'acme/web-app')), ['e2e:playwright']);
    assert.match(await a.run({ repo: 'acme/web-app', id: 'e2e:playwright', answer: 'notNow' }, deps), /^Recorded: e2e:playwright stays hidden/);
    assert.match(await a.run({ repo: 'acme/web-two', id: 'e2e:playwright', answer: 'never' }, deps), /^Recorded: e2e:playwright is never proposed again/);
    assert.deepEqual(ids(await scan(deps, 'acme/web-app')), [], 'Not now: hidden while the evidence is the same');
    assert.deepEqual(ids(await scan(deps, 'acme/web-two')), []);
    // drift in both: the config file goes, the dependency in package.json is what is left (different evidence, same id)
    for (const d of [web.dir, lib.dir]) fs.rmSync(join(d, 'playwright.config.ts'));
    assert.deepEqual(ids(await scan(deps, 'acme/web-app')), ['e2e:playwright'], 'Not now: the fingerprint changed, one card is raised again');
    assert.deepEqual(ids(await scan(deps, 'acme/web-two')), [], 'Never stays never, even on drift');
    assert.match(section(await scan(deps, 'acme/web-app'), 'acme/web-app'), /Evidence: @playwright\/test in package\.json/);
  } finally {
    web.done();
    lib.done();
  }
});

test('M7 memory: an unchanged repository gives 0 cards on a second scan once its cards are answered; a new id gives exactly 1', async () => {
  const web = scratch('playwright-web');
  try {
    const { deps } = rig({ 'acme/web-app': web.dir });
    assert.deepEqual(ids(await scan(deps)), ['e2e:playwright']);
    await tool('jobs_noticeAnswer').run({ repo: 'acme/web-app', id: 'e2e:playwright', answer: 'notNow' }, deps);
    assert.deepEqual(ids(await scan(deps)), [], 'unchanged: nothing raised');
    assert.deepEqual(ids(await scan(deps)), [], 'and again');
    fs.writeFileSync(join(web.dir, 'cypress.config.js'), 'module.exports = {};\n');
    assert.deepEqual(ids(await scan(deps)), ['e2e:cypress'], 'a new signal raises exactly one card, the answered one stays hidden');
  } finally {
    web.done();
  }
});

test('M7 tools: package.json declares both tools with their inputs, and the configuration agent names them', () => {
  const byName = new Map(pkg.contributes.languageModelTools.map((t) => [t.name, t]));
  assert.ok(byName.has('jobs_noticeScan') && 'repo' in byName.get('jobs_noticeScan')!.inputSchema.properties);
  const answer = byName.get('jobs_noticeAnswer')!;
  assert.ok(answer);
  for (const k of ['repo', 'id', 'answer']) assert.ok(k in answer.inputSchema.properties && answer.inputSchema.required.includes(k), k);
  assert.ok(SETUP_TOOLS.some((t) => t.name === 'jobs_noticeScan') && SETUP_TOOLS.some((t) => t.name === 'jobs_noticeAnswer'));
  const agent = readFileSync(join(root, 'agents', 'jobs-configuration.agent.md'), 'utf8');
  const tools = /^tools:\s*\[(.*)\]/m.exec(agent)![1]!;
  for (const n of ['jobsNoticeScan', 'jobsNoticeAnswer']) {
    assert.ok(tools.includes(`'${n}'`), `${n} is in the tools list`);
    assert.ok(agent.split('## I notice')[1]!.includes(n), `${n} is in the I notice section`);
  }
  assert.match(agent, /jobsSetupApply[\s\S]*jobsSetupVerify[\s\S]*jobsNoticeAnswer/);
});

test('F3 #8: a memory write that throws comes back as "Not recorded: <reason>", not a raw error out of the tool', async () => {
  const { deps } = rig();
  const noticePorts = (deps as unknown as { notice?: { memory: NoticeMemoryPort } }).notice ?? (deps as unknown as { config?: { notice?: { memory: NoticeMemoryPort } } }).config?.notice;
  assert.ok(noticePorts, 'the rig exposes the memory port');
  noticePorts.memory.write = () => {
    throw new Error('EPERM: notice-memory.json is locked');
  };
  const out = await tool('jobs_noticeAnswer').run({ repo: 'acme/mobile-app', id: 'e2e:detox', answer: 'notNow' }, deps);
  assert.match(out, /^Not recorded: EPERM: notice-memory\.json is locked/);
});
