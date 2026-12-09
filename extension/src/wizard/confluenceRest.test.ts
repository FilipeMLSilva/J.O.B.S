// The Confluence step. J.O.B.S's own Confluence client is the ONLY way the wizard proves Confluence (no connector): in the step's
// Connect, in Verify and in the Setup agent's verify. A wrong saved address that answers with its context path is corrected and saved
// (the row says so); an empty one is proposed from the Jira address. The token is kept where the editor's client reads it.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeConfluence } from '../confluence/fakeConfluence.js';
import { ConfluenceRedirectError } from '../confluence/errors.js';
import { CONFLUENCE_SECRET_KEY } from '../confluence/credentials.js';
import { JIRA_PAT_SECRET_KEY } from '../jira/credentials.js';
import type { ConfluenceReadPort } from '../confluence/types.js';
import { WizardEngine, type WizardPaths, type WizardPorts } from './engine.js';
import { FakeCommandRunner, FakeCopilotPort, FakeFsPort, FakeInstructionsConfigPort, FakeProbePromptPort, FakeSecretVault, fakeJiraFor, fixedCopilotChatDetector } from './fakePorts.js';
import { CONFLUENCE_ALLOW_WRITE_SETTING, CONFLUENCE_SPACES_SETTING, CONFLUENCE_URL_SETTING } from './wizardModel.js';
import { STEP_IDS } from './types.js';
import type { SettingsStore } from './settingsModel.js';
import { CONFLUENCE_TOKEN_ID, TOKEN_ID, WizardController, type WizardHost } from './wizardController.js';

const paths: WizardPaths = { mcpConfigPath: '/store/mcp.json', scanInstructionsHintPath: '/store/i.md', modeSettingsPath: '/store/mode.json', memorySettingsPath: '/store/memory.json' };
const CONF = 'https://confluence.example.com';

class MapSettings implements SettingsStore {
  values = new Map<string, unknown>();
  writes: { key: string; value: unknown }[] = [];
  read(key: string) {
    return { value: this.values.get(key), userSet: this.values.has(key), overridden: false };
  }
  async write(key: string, value: unknown): Promise<void> {
    this.writes.push({ key, value });
    if (value === undefined) this.values.delete(key);
    else this.values.set(key, value);
  }
}

function rig(confluence: (url: string, token: string) => ConfluenceReadPort, settings: MapSettings = new MapSettings()) {
  const fs = new FakeFsPort();
  const vault = new FakeSecretVault('pat-SECRET-0123456789');
  const made: { url: string; token: string }[] = [];
  const ports: WizardPorts = {
    runner: new FakeCommandRunner(),
    fs,
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig: new FakeInstructionsConfigPort(),
    jira: fakeJiraFor(),
    confluence: (url, token) => (made.push({ url, token }), confluence(url, token)),
    secrets: vault,
  };
  const engine = new WizardEngine(ports, paths);
  const host: WizardHost = { post: () => {}, openLink: () => {}, runInTerminal: () => {}, installCopilotChat: async () => {}, openSettings: () => {} };
  const controller = new WizardController({ engine, vault, fs, paths, host, settings });
  return { engine, controller, vault, settings, made, fs };
}

const answering = (url: string): FakeConfluence => new FakeConfluence({ url, me: { name: 'ann', displayName: 'Ann' }, spaces: [{ key: 'ABC', name: 'Docs', type: 'global' }] });

/** A site whose root redirects (the field case: https://atc.example.test/rest/api answers 301) and whose API is under /confluence. */
const underContextPath = (site: string) => (url: string): ConfluenceReadPort =>
  url === `${site}/confluence` ? answering(url) : new FakeConfluence({ url, fail: { ping: new ConfluenceRedirectError(new URL(site).host, 301, `${new URL(site).host}/do-it-yourself`, `${site}/confluence`), currentUser: new Error('not reached'), spaces: new Error('not reached') } });

const verifyRow = (r: ReturnType<typeof rig>, label: string) => r.controller.snapshot().verifyRows!.find((x) => x.label === label)!;

test('the Confluence preview saves the address that answered, the spaces and the write answer (off unless ticked); nothing before the confirm', async () => {
  const r = rig((url) => answering(url));
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
  await r.controller.handle({ type: 'control', control: 'confluencePreview', values: { confluenceUrl: CONF, confluenceToken: 'same', confluenceSpaces: 'abc, ENG' } });
  assert.equal(r.settings.writes.length, 0, 'nothing is saved before the confirm');
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(r.settings.values.get(CONFLUENCE_URL_SETTING), CONF);
  assert.deepEqual(r.settings.values.get(CONFLUENCE_SPACES_SETTING), ['abc', 'ENG']);
  assert.equal(r.settings.values.has(CONFLUENCE_ALLOW_WRITE_SETTING), false, 'read-only by default');
  assert.equal(r.fs.files.has('/store/mcp.json'), false, 'no connector file');

  await r.controller.handle({ type: 'control', control: 'confluencePreview', values: { confluenceUrl: CONF, confluenceToken: 'same', confluenceAllowWrite: true } });
  assert.match(JSON.stringify(r.controller.snapshot().preview!.rows), /Confluence writes.*allowed/);
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(r.settings.values.get(CONFLUENCE_ALLOW_WRITE_SETTING), true);
});

test('a Settings value of allowWrite = true pre-fills the box, so the wizard never turns it off unasked', () => {
  const store = new MapSettings();
  store.values.set(CONFLUENCE_ALLOW_WRITE_SETTING, true);
  assert.equal(rig((url) => answering(url), store).controller.snapshot().drafts.confluenceAllowWrite, true);
  assert.equal(rig((url) => answering(url), new MapSettings()).controller.snapshot().drafts.confluenceAllowWrite, false);
});

test('tokens are kept under the keys the editor clients read; "Same token as Jira" proves Confluence with the Jira token, a separate one with its own', async () => {
  assert.equal(`jobs.secret.${TOKEN_ID}`, JIRA_PAT_SECRET_KEY);
  assert.equal(`jobs.secret.${CONFLUENCE_TOKEN_ID}`, CONFLUENCE_SECRET_KEY);
  const r = rig((url) => answering(url));
  r.vault.stored.set(TOKEN_ID, 'jira-tok');
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'confluenceTest', values: { confluenceUrl: CONF } });
  assert.deepEqual([...new Set(r.made.map((m) => m.token))], ['jira-tok']);

  r.vault.type('conf-tok');
  await r.controller.handle({ type: 'control', control: 'confluenceTokenEnter', values: { confluenceToken: 'separate' } });
  assert.equal(r.vault.stored.get(CONFLUENCE_TOKEN_ID), 'conf-tok');
  r.made.length = 0;
  await r.controller.handle({ type: 'control', control: 'confluenceTest', values: { confluenceUrl: CONF } });
  assert.deepEqual([...new Set(r.made.map((m) => m.token))], ['conf-tok']);

  // Back to "same": the save shows, then removes, the separate token, so the client falls back to the Jira one.
  await r.controller.handle({ type: 'control', control: 'confluencePreview', values: { confluenceUrl: CONF, confluenceToken: 'same' } });
  assert.match(JSON.stringify(r.controller.snapshot().preview!.rows), /separate Confluence token saved earlier is removed/);
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(r.vault.stored.has(CONFLUENCE_TOKEN_ID), false);
});

test('self-heal on Connect: a saved address that redirects is corrected to /confluence, saved, and said in the result', async () => {
  const site = 'https://atc.example.test';
  const store = new MapSettings();
  store.values.set(CONFLUENCE_URL_SETTING, site);
  const r = rig(underContextPath(site), store);
  r.vault.stored.set(TOKEN_ID, 'tok');
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'confluenceTest', values: {} });
  assert.equal(store.values.get(CONFLUENCE_URL_SETTING), `${site}/confluence`);
  assert.equal(r.controller.snapshot().drafts.confluenceUrl, `${site}/confluence`);
  assert.match(r.controller.html(), /Confluence answers at https:\/\/atc\.example\.test\/confluence, not at https:\/\/atc\.example\.test\. The corrected address is saved\./);
  assert.equal(r.engine.lastProofs.find((p) => p.proofId === 'confluence-list-spaces')!.ok, true);
});

test('self-heal in Verify (the Setup agent verify too): the Confluence row passes with the corrected address saved', async () => {
  const site = 'https://atc.example.test';
  const store = new MapSettings();
  store.values.set(CONFLUENCE_URL_SETTING, site);
  store.values.set('jobs.jira.url', `${site}/jira`);
  const r = rig(underContextPath(site), store);
  r.vault.stored.set(TOKEN_ID, 'tok');
  await r.controller.handle({ type: 'ready' });
  const items = await r.controller.verifyForAgent();
  const row = items.find((i) => i.label === 'Confluence')!;
  assert.equal(row.verdict, 'pass', row.detail);
  assert.match(row.detail, /Confluence answers at https:\/\/atc\.example\.test\/confluence, not at https:\/\/atc\.example\.test\. The corrected address is saved\./);
  assert.equal(store.values.get(CONFLUENCE_URL_SETTING), `${site}/confluence`);
  assert.equal(verifyRow(r, 'Confluence').tone, 'pass');
});

test('a wrong address that nothing fixes fails, names the redirect target and changes no setting', async () => {
  const site = 'https://atc.example.test';
  const store = new MapSettings();
  store.values.set(CONFLUENCE_URL_SETTING, site);
  const r = rig((url) => new FakeConfluence({ url, fail: { ping: new ConfluenceRedirectError('atc.example.test', 301, 'atc.example.test/do-it-yourself', `${site}/confluence`) } }), store);
  r.vault.stored.set(TOKEN_ID, 'tok');
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'confluenceTest', values: {} });
  assert.equal(store.values.get(CONFLUENCE_URL_SETTING), site);
  assert.match(r.controller.html(), /redirect to atc\.example\.test\/do-it-yourself/);
});

test('an empty Confluence address is proposed from a Jira under /jira: its /confluence first', async () => {
  const store = new MapSettings();
  store.values.set('jobs.jira.url', 'https://atc.example.test/jira');
  const r = rig((url) => answering(url), store);
  r.vault.stored.set(TOKEN_ID, 'tok');
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'goTo', arg: String(STEP_IDS.indexOf('confluence')), values: {} });
  assert.equal(r.controller.snapshot().drafts.confluenceUrl, 'https://atc.example.test/confluence');
  // Verify with nothing saved: the proposal is tried first, answers, and is saved.
  const fresh = rig((url) => answering(url), (() => {
    const s = new MapSettings();
    s.values.set('jobs.jira.url', 'https://atc.example.test/jira');
    return s;
  })());
  fresh.vault.stored.set(TOKEN_ID, 'tok');
  await fresh.controller.handle({ type: 'ready' });
  await fresh.controller.verifyForAgent();
  assert.equal(fresh.made[0]!.url, 'https://atc.example.test/confluence');
  assert.equal(fresh.settings.values.get(CONFLUENCE_URL_SETTING), 'https://atc.example.test/confluence');
  assert.match(verifyRow(fresh, 'Confluence').detail, /worked out from the Jira address/);
});

test('the field case end to end: Verify moves the old connector out of mcp.json, keeps its addresses, and heals Confluence to /confluence', async () => {
  const site = 'https://atc.example.test';
  const r = rig(underContextPath(site));
  r.fs.seed('/store/mcp.json', JSON.stringify({ servers: { atlassian: { command: 'uvx', args: ['mcp-atlassian'], env: { JIRA_URL: `${site}/jira`, CONFLUENCE_URL: site, JIRA_PERSONAL_TOKEN: '${input:atlassian-token}', CONFLUENCE_PERSONAL_TOKEN: '${input:atlassian-token}' } } }, inputs: [{ id: 'atlassian-token', type: 'promptString', description: 'x', password: true }] }));
  r.vault.stored.set(TOKEN_ID, 'tok');
  await r.controller.handle({ type: 'ready' });
  const items = await r.controller.verifyForAgent();
  assert.deepEqual(JSON.parse(r.fs.files.get('/store/mcp.json')!), { servers: {}, inputs: [] });
  assert.equal(r.settings.values.get('jobs.jira.url'), `${site}/jira`);
  assert.equal(r.settings.values.get(CONFLUENCE_URL_SETTING), `${site}/confluence`);
  assert.equal(items.find((i) => i.label === 'Confluence')!.verdict, 'pass');
  assert.equal(items.find((i) => i.label === 'Jira')!.verdict, 'pass');
  assert.match(r.controller.html(), /old Jira &amp; Confluence connector \(uvx\) was removed/);
});
