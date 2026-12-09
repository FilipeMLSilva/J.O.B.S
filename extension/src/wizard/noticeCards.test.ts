// UI: the "I notice" cards on the Setup screen, driven through the real entries: the webview message (`WizardController.handle`, which the panel's
// onDidReceiveMessage calls) and the markup the page serves (`controller.html()`). The repositories are the fixture folders of M7 (test-fixtures/notice/), the
// scan and the memory are the engine's own. Written, NOT run (the 2.5.1 parallel round).

import '../testEnv.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fsReaders } from '../knowledge/noticeFs.js';
import { parseNoticeMemory, type NoticeMemoryPort } from '../knowledge/noticeMemory.js';
import { CONTROLS } from './wizardModel.js';
import { WizardEngine, type WizardPaths, type WizardPorts } from './engine.js';
import { NodeMcpLauncher } from './mcpClient.js';
import { FakeCommandRunner, FakeCopilotPort, FakeFsPort, FakeInstructionsConfigPort, FakeProbePromptPort, FakeSecretVault, FakeSetupHost, fakeJiraFor, fixedCopilotChatDetector } from './fakePorts.js';
import { NoticeCards } from './noticeCards.js';
import { WizardController, type WizardHost } from './wizardController.js';
import { buildDefs, readSchemas, type SettingDef, type SettingsStore } from './settingsModel.js';
import { buildWizardHtml } from './webviewHtml.js';
import { buildWizardView } from './wizardModel.js';

const root = join(__dirname, '..', '..');
const fixtures = join(root, 'test-fixtures', 'notice');
const pkg = JSON.parse(fs.readFileSync(join(root, 'package.json'), 'utf8')) as { contributes: { configuration: unknown } };
const DEFS = buildDefs(pkg.contributes.configuration as never);
const paths: WizardPaths = { mcpConfigPath: '/store/mcp.json', scanInstructionsHintPath: '/store/jobs.instructions.md', modeSettingsPath: '/store/mode.json', memorySettingsPath: '/store/memory.json' };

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

const DETOX = 'acme/mobile-app|e2e:detox';
const PLAYWRIGHT = 'acme/web-app|e2e:playwright';
const PYTEST = 'acme/billing-service|unit:pytest';

function rig(opts: { roster?: Record<string, string>; defs?: readonly SettingDef[]; approve?: boolean; withNotices?: boolean } = {}) {
  const roster = opts.roster ?? ROSTER;
  const fsPort = new FakeFsPort();
  const vault = new FakeSecretVault('pat-SECRET-0123456789');
  const store = new Store();
  const events: string[] = [];
  const confirms: { title: string; lines: string[] }[] = [];
  const handByHand: string[] = [];
  const memory = { text: undefined as string | undefined, writes: 0 };
  const memoryPort: NoticeMemoryPort = { read: () => memory.text, write: (t) => void ((memory.text = t), (memory.writes += 1)) };
  const ports: WizardPorts = {
    runner: new FakeCommandRunner(() => undefined),
    fs: fsPort,
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(undefined, { text: 'ok', latencyMs: 500 }),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig: new FakeInstructionsConfigPort(),
    mcpLauncher: new NodeMcpLauncher(process.execPath, []),
    jira: fakeJiraFor(),
    secrets: vault,
    setup: new FakeSetupHost(),
  };
  const engine = new WizardEngine(ports, paths);
  const whost: WizardHost = { post: () => {}, openLink: () => {}, runInTerminal: () => {}, installCopilotChat: async () => {}, openSettings: () => {} };
  const origWrite = store.write.bind(store);
  store.write = async (k, v) => {
    events.push('write');
    return origWrite(k, v);
  };
  const controller = new WizardController({
    engine,
    vault,
    fs: fsPort,
    paths,
    host: whost,
    settings: store,
    guided: true,
    ...(opts.withNotices === false
      ? {}
      : {
          notices: {
            notice: { repos: () => Object.entries(roster).map(([name, path]) => ({ name, path })), readers: (p: string) => fsReaders(p), memory: memoryPort, now: () => '2026-11-23T10:00:00Z' },
            store,
            defs: () => opts.defs ?? DEFS,
            confirm: async (title: string, lines: string[]) => {
              events.push('confirm');
              confirms.push({ title, lines });
              return opts.approve !== false;
            },
            addByHand: async (request: string) => void handByHand.push(request),
          },
        }),
  });
  const press = (control: string, arg?: string) => controller.handle({ type: 'control', control, values: {}, ...(arg !== undefined ? { arg } : {}) });
  const answers = (): Record<string, Record<string, { answer: string }>> => parseNoticeMemory(memory.text).repos;
  return { controller, press, store, memory, events, confirms, handByHand, answers };
}

type Rig = ReturnType<typeof rig>;
const ready = async (r: Rig): Promise<void> => void (await r.controller.handle({ type: 'ready' }));
const cardIds = (html: string): string[] => [...html.matchAll(/<article[^>]*data-notice="([^"]+)" data-repo="([^"]+)"/g)].map((m) => `${m[2]}|${m[1]}`);
/** One card's markup, by its `data-arg`. */
const cardHtml = (html: string, arg: string): string => {
  const [repo, id] = [arg.slice(0, arg.lastIndexOf('|')), arg.slice(arg.lastIndexOf('|') + 1)];
  return new RegExp(`<article[^>]*data-notice="${id}" data-repo="${repo}"[\\s\\S]*?</article>`).exec(html)?.[0] ?? '';
};

test('M7ui: the cards render below the steps, every one collapsed, with the not-recognised panel last', async () => {
  const r = rig();
  await ready(r);
  const html = r.controller.html();
  assert.deepEqual(cardIds(html).sort(), [DETOX, PYTEST, PLAYWRIGHT].sort());
  assert.match(html, /<section class="wz-notices" aria-label="I notice">/);
  const at = (s: string): number => html.indexOf(s);
  assert.ok(at('id="step-verify"') < at('<section class="wz-notices"') && at('<section class="wz-notices"') < at('class="wz-expose"'), 'between the last step and the Expose row');
  assert.ok(at('data-notice="e2e:detox"') < at('aria-label="Not recognised"'), 'cards first, not recognised last');
  assert.equal((html.match(/aria-expanded="true"/g) ?? []).length, 0, 'every card starts collapsed');
  assert.equal((html.match(/class="wz-nmoreb" id="[^"]+" hidden>/g) ?? []).length, 3, 'every body is hidden');
  assert.match(cardHtml(html, DETOX), /I notice mobile-app uses <strong>Detox<\/strong>/);
  assert.doesNotMatch(cardHtml(html, DETOX), /\[Configure now\]|\.detoxrc\.js is present[^<]*<\/p>/, 'the sentence has no bracketed answers and no evidence parenthesis');
  assert.match(html, /<div class="pg-lbl">Not recognised · 4<\/div>/);
  assert.match(html, /data-control="noticeAddByHand" data-arg="acme\/scraper-lib\|testFolder:tests\/"/);
  assert.match(html, /<span class="nm">scraper-lib · tests\/<\/span>/);
  // the same markup is what buildWizardHtml serves
  assert.match(buildWizardHtml(undefined, buildWizardView(r.controller.snapshot())), /class="wz-notices"/);
  // no repositories to look at: no section at all, not an empty one
  const bare = rig({ withNotices: false });
  await ready(bare);
  assert.doesNotMatch(bare.controller.html(), /wz-notices/);
  const empty = rig({ roster: { 'acme/scraper-lib': join(fixtures, 'plain-library') } });
  await ready(empty);
  assert.match(empty.controller.html(), /Not recognised · 2/);
});

test('M7ui: More info expands one card, and a second press collapses it', async () => {
  const r = rig();
  await ready(r);
  await r.press('noticeMore', DETOX);
  const open = r.controller.html();
  assert.match(cardHtml(open, DETOX), /aria-expanded="true"[^>]*>Less info/);
  assert.doesNotMatch(cardHtml(open, DETOX), /class="wz-nmoreb" id="[^"]+" hidden/);
  assert.match(cardHtml(open, DETOX), /What Configure now writes[\s\S]*<dd>jobs\.checks\.repos<\/dd>[\s\S]*<dt>Command<\/dt>/);
  assert.match(cardHtml(open, DETOX), /\.detoxrc\.js is present/);
  assert.match(cardHtml(open, PLAYWRIGHT), /aria-expanded="false"/, 'the others stay collapsed');
  await r.press('noticeMore', DETOX);
  assert.match(cardHtml(r.controller.html(), DETOX), /aria-expanded="false"[^>]*>More info/);
  assert.equal(r.store.writes.length, 0, 'opening a card writes nothing');
  assert.equal(r.memory.writes, 0);
});

test('M7ui: Configure now with the modal declined writes nothing and records nothing', async () => {
  const r = rig({ approve: false });
  await ready(r);
  await r.press('noticeConfigure', DETOX);
  assert.equal(r.confirms.length, 1, 'the modal was shown');
  assert.equal(r.store.writes.length, 0);
  assert.equal(r.memory.writes, 0);
  const html = r.controller.html();
  assert.ok(cardIds(html).includes(DETOX), 'the card is still there');
  assert.match(cardHtml(html, DETOX), /role="alert">Nothing was written\./);
});

test('M7ui: Configure now accepted shows the exact write first, then writes through applyEdit, reads back and only then records configured', async () => {
  const r = rig();
  await ready(r);
  await r.press('noticeConfigure', DETOX);
  assert.deepEqual(r.events, ['confirm', 'write'], 'the approval comes before the write');
  assert.equal(r.confirms[0]!.title, 'J.O.B.S setup: save a setting');
  assert.ok(r.confirms[0]!.lines.some((l) => l === 'Setting: jobs.checks.repos'), 'the modal names the setting');
  assert.ok(r.confirms[0]!.lines.some((l) => /^Suite: Detox \(e2e\)$/.test(l)) && r.confirms[0]!.lines.some((l) => /^Command: /.test(l)), 'and the suite and its command');
  assert.equal(r.store.writes.length, 1);
  assert.equal(r.store.writes[0]!.key, 'jobs.checks.repos');
  const saved = JSON.stringify(r.store.read('jobs.checks.repos').value);
  assert.match(saved, /"acme\/mobile-app"/);
  assert.match(saved, /"framework":"Detox"/);
  assert.equal(r.answers()['acme/mobile-app']?.['e2e:detox']?.answer, 'configured', 'recorded after the read-back');
  assert.ok(!cardIds(r.controller.html()).includes(DETOX), 'the card is gone');
  assert.ok(cardIds(r.controller.html()).includes(PLAYWRIGHT), 'the others stay');
});

test('M7ui: a writeVerdict refusal shows its reason, shows no modal and writes nothing', async () => {
  // The installed manifest does not know the setting, so the configurator's own rule refuses it.
  const r = rig({ defs: DEFS.filter((d) => d.key !== 'jobs.checks.repos') });
  await ready(r);
  await r.press('noticeConfigure', DETOX);
  assert.equal(r.confirms.length, 0, 'refused in code before any modal');
  assert.equal(r.store.writes.length, 0);
  assert.equal(r.memory.writes, 0);
  assert.match(cardHtml(r.controller.html(), DETOX), /role="alert">Refused: jobs\.checks\.repos is not a setting the J\.O\.B\.S Configuration agent may change\. Nothing was written\./);
});

test('M7ui: Not now and Never hide the card on re-render, and Detect again keeps them hidden', async () => {
  const r = rig();
  await ready(r);
  await r.press('noticeNotNow', PLAYWRIGHT);
  await r.press('noticeNever', PYTEST);
  const html = r.controller.html();
  assert.deepEqual(cardIds(html), [DETOX]);
  assert.equal(r.answers()['acme/web-app']?.['e2e:playwright']?.answer, 'notNow');
  assert.equal(r.answers()['acme/billing-service']?.['unit:pytest']?.answer, 'never');
  assert.equal(r.store.writes.length, 0, 'answering writes no setting');
  await r.press('scan'); // Detect again
  assert.deepEqual(cardIds(r.controller.html()), [DETOX]);
});

test('M7ui: Detect again re-runs the scan, so a new signal raises a new card', async () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'jobs-noticeui-'));
  try {
    fs.cpSync(join(fixtures, 'plain-library'), dir, { recursive: true });
    const r = rig({ roster: { 'acme/scraper-lib': dir } });
    await ready(r);
    assert.deepEqual(cardIds(r.controller.html()), []);
    fs.writeFileSync(join(dir, 'cypress.config.js'), 'module.exports = {};\n');
    await r.press('scan');
    assert.deepEqual(cardIds(r.controller.html()), ['acme/scraper-lib|e2e:cypress']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M7ui: Add by hand runs the configurator command with a request naming the repository and the gap', async () => {
  const r = rig();
  await ready(r);
  await r.press('noticeAddByHand', 'acme/scraper-lib|testFolder:tests/');
  assert.equal(r.handByHand.length, 1);
  assert.match(r.handByHand[0]!, /acme\/scraper-lib/);
  assert.match(r.handByHand[0]!, /the test folder tests\/ \(1 file\) matches no e2e framework or test runner/);
  assert.match(r.handByHand[0]!, /jobs\.checks\.repos/);
  assert.equal(r.store.writes.length, 0);
});

test('M7ui: every notice control the page emits has a handler in the controller, and none is a wizard CONTROL', async () => {
  const r = rig();
  await ready(r);
  const html = r.controller.html();
  const emitted = [...new Set([...html.matchAll(/data-control="(notice[A-Za-z]+)"/g)].map((m) => m[1]!))].sort();
  assert.deepEqual(emitted, ['noticeAddByHand', 'noticeConfigure', 'noticeMore', 'noticeNever', 'noticeNotNow']);
  for (const c of emitted) {
    assert.ok(NoticeCards.owns(c), `${c} is owned by the notice handler`);
    assert.ok(!CONTROLS.some((x) => x.id === c), `${c} is not in the wizard's own table`);
  }
  // a stale or malformed press does nothing and never throws
  for (const c of emitted) {
    await r.press(c, 'nobody/none|e2e:gone');
    await r.press(c);
    await r.press(c, 'no-bar');
  }
  assert.equal(r.store.writes.length, 0);
  assert.equal(r.memory.writes, 0);
  // every control is a button with a key, as the page script reads it
  for (const m of html.matchAll(/<[a-z]+[^>]*data-control="notice[A-Za-z]+"[^>]*>/g)) assert.match(m[0], /^<button type="button"[^>]*data-arg="[^"]+" data-key="c:notice/);
});

test('F3 #5: Configure now writes from the store as it is NOW: another repository\'s entry set after the scan survives', async () => {
  const r = rig();
  await ready(r); // the cards were built with no entries in jobs.checks.repos
  r.store.values.set('jobs.checks.repos', { 'acme/other-repo': { lint: [], tests: [{ name: 'unit', command: 'npm test' }] } }); // set in Settings after the scan
  await r.press('noticeConfigure', DETOX);
  const saved = JSON.stringify(r.store.read('jobs.checks.repos').value);
  assert.match(saved, /"acme\/other-repo"/, 'the entry the person added after the scan is still there');
  assert.match(saved, /"acme\/mobile-app"/, 'and the Detox suite was added');
  assert.equal(r.answers()['acme/mobile-app']?.['e2e:detox']?.answer, 'configured');
});
