// F2: Confluence connects on Data Center. A separate Confluence token with "same as Jira" offered, context-path
// probing, and every failure naming the missing piece (J11). the wizard's Jira step uses J.O.B.S's own client and
// writes no connector; the connector library (mcp.json entry, MCP probe) is still tested here as library code.

import '../testEnv.js'; // J19: no tracker token from the shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WizardEngine, type WizardPaths, type WizardPorts } from './engine.js';
import { WizardController, TOKEN_ID, type WizardHost } from './wizardController.js';
import type { SettingsStore } from './settingsModel.js';
import { FakeConfluence } from '../confluence/fakeConfluence.js';
import { buildMcpServerEntry, checkLeastPrivilege, connectAtlassianMcp, dockLaunchNote, explainProofError, missingToolsMessage, writeMcpConfig } from './atlassianStep.js';
import { detectAtlassianContext } from './atlassianProbe.js';
import { FakeCommandRunner, FakeCopilotPort, FakeFsPort, FakeInstructionsConfigPort, FakeMcpLauncher, FakeProbePromptPort, FakeSecretVault, fixedCopilotChatDetector, mcpToolResponder, fakeJiraFor } from './fakePorts.js';

const PAT = 'pat-SECRET-0123456789';
const paths: WizardPaths = { mcpConfigPath: '/store/mcp.json', scanInstructionsHintPath: '/store/i.md', modeSettingsPath: '/store/mode.json', memorySettingsPath: '/store/memory.json' };
const dc = { jiraUrl: 'https://jira.example.com', confluenceUrl: 'https://confluence.example.com' };

function rig(jira: ReturnType<typeof fakeJiraFor> = fakeJiraFor(), settings = new MapSettings()) {
  const fs = new FakeFsPort();
  const vault = new FakeSecretVault(PAT);
  const ports: WizardPorts = {
    runner: new FakeCommandRunner(),
    fs,
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig: new FakeInstructionsConfigPort(),
    jira,
    confluence: (url) => new FakeConfluence({ url }),
    secrets: vault,
  };
  const engine = new WizardEngine(ports, paths);
  const posted: unknown[] = [];
  const host: WizardHost = { post: (m) => void posted.push(m), openLink: () => {}, runInTerminal: () => {}, installCopilotChat: async () => {}, openSettings: () => {} };
  const controller = new WizardController({ engine, vault, fs, paths, host, settings });
  return { fs, vault, engine, controller, posted, settings };
}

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

test('mcp.json: both token references, Confluence on the Jira token by default', async () => {
  const fs = new FakeFsPort();
  const merged = await writeMcpConfig(fs, '/s/mcp.json', dc);
  const env = merged.servers!.atlassian!.env;
  assert.equal(env.JIRA_PERSONAL_TOKEN, '${input:atlassian-token}');
  assert.equal(env.CONFLUENCE_PERSONAL_TOKEN, '${input:atlassian-token}');
  assert.deepEqual(merged.inputs?.map((i) => i.id), ['atlassian-token']);
  assert.equal(checkLeastPrivilege(merged.servers!.atlassian!).ok, true);
});

test('mcp.json: a separate Confluence token gets its own input reference', async () => {
  const merged = await writeMcpConfig(new FakeFsPort(), '/s/mcp.json', { ...dc, confluenceToken: 'separate' });
  const env = merged.servers!.atlassian!.env;
  assert.equal(env.JIRA_PERSONAL_TOKEN, '${input:atlassian-token}');
  assert.equal(env.CONFLUENCE_PERSONAL_TOKEN, '${input:atlassian-confluence-token}');
  assert.deepEqual(merged.inputs?.map((i) => i.id).sort(), ['atlassian-confluence-token', 'atlassian-token']);
  assert.ok(merged.inputs?.every((i) => i.password));
});

test('the Jira step saves jobs.jira.url (the address that answered) and the project after the confirm; no mcp.json, no token anywhere', async () => {
  const r = rig(fakeJiraFor({ served: ['https://jira.example.com/jira'] }));
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
  assert.equal(r.vault.stored.get(TOKEN_ID), PAT, 'kept under the id the editor Jira client reads (jobs.secret.atlassian-token)');
  await r.controller.handle({ type: 'control', control: 'jiraPreview', values: { jiraUrl: dc.jiraUrl, projectKey: 'ENG' } });
  assert.equal(r.settings.writes.length, 0, 'nothing is saved before the confirm');
  assert.match(r.controller.html(), /Jira answers at https:\/\/jira\.example\.com\/jira, not at https:\/\/jira\.example\.com/);
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(r.settings.values.get('jobs.jira.url'), 'https://jira.example.com/jira');
  assert.equal(r.settings.values.get('jobs.jira.projectKey'), 'ENG');
  assert.equal(r.fs.files.has('/store/mcp.json'), false, 'no connector file is written');
  assert.ok(!JSON.stringify(r.posted).includes(PAT));
  assert.ok(![...r.settings.values.values()].some((v) => JSON.stringify(v).includes(PAT)));
});

test('Jira Connect: proved over REST with the token from the secret box, which never appears in the result', async () => {
  const jira = fakeJiraFor();
  const r = rig(jira);
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
  await r.controller.handle({ type: 'control', control: 'jiraTest', values: { jiraUrl: dc.jiraUrl, projectKey: '' } });
  const proof = r.engine.lastProofs.find((p) => p.proofId === 'jira-list-projects')!;
  assert.equal(proof.ok, true, proof.detail);
  assert.equal(proof.stepId, 'jira');
  assert.deepEqual(jira.made.map((m) => m.token), [PAT]);
  assert.ok(!proof.detail.includes(PAT));
  assert.match(proof.detail, /signed in as/);
});

test('Jira Connect without a saved token asks for nothing and says the token is missing', async () => {
  const r = rig();
  r.vault.type(null);
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'jiraTest', values: { jiraUrl: dc.jiraUrl, projectKey: '' } });
  assert.match(r.controller.html(), /No Jira token is saved yet/);
  assert.deepEqual(r.vault.prompts, []);
});

test('without a saved token the Jira preview asks nothing and probes nothing', async () => {
  const jira = fakeJiraFor();
  const r = rig(jira);
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'jiraPreview', values: { jiraUrl: dc.jiraUrl, projectKey: '' } });
  assert.equal(jira.made.length, 0);
  assert.deepEqual(r.vault.prompts, []);
  assert.ok(r.controller.snapshot().preview);
});

test('missing-piece messages: the macOS Dock note appears on macOS only', () => {
  assert.match(missingToolsMessage('Confluence', 'darwin'), /Dock/);
  assert.doesNotMatch(missingToolsMessage('Confluence', 'win32'), /Dock/);
  assert.equal(dockLaunchNote('linux'), '');
  assert.match(explainProofError('Confluence', '401 Unauthorized', 'darwin'), /CONFLUENCE_PERSONAL_TOKEN.*Dock/);
  assert.match(explainProofError('Jira', 'Jira client (fetcher) not available', 'win32'), /JIRA_URL or JIRA_PERSONAL_TOKEN/);
  assert.match(explainProofError('Jira', 'getaddrinfo ENOTFOUND jira.example.com', 'win32'), /JIRA_URL/);
});

/** A connector whose Confluence answers only at the given address; anywhere else the call fails like a wrong address. */
function contextResponder(served: { confluence: string }) {
  const base = mcpToolResponder();
  return (method: string, params?: unknown, env?: Record<string, string>) => {
    const name = method === 'tools/call' ? (params as { name?: string }).name : undefined;
    if (name === 'confluence_search' && env?.CONFLUENCE_URL !== served.confluence) return new Error('404 Not Found');
    return base(method, params);
  };
}

const opener = (launcher: FakeMcpLauncher, vault: FakeSecretVault) => (urls: { jiraUrl: string; confluenceUrl: string }) =>
  connectAtlassianMcp(launcher, vault, { ...dc, ...urls });

test('detect: Confluence answering as given needs one connector and no retry', async () => {
  const launcher = new FakeMcpLauncher(contextResponder({ confluence: dc.confluenceUrl }));
  const out = await detectAtlassianContext(opener(launcher, new FakeSecretVault(PAT)), dc);
  assert.deepEqual(out.config, dc);
  assert.deepEqual(out.answered, { confluence: dc.confluenceUrl });
  assert.equal(launcher.launches.length, 1);
  assert.deepEqual(out.notes.map((n) => n.ok), [true]);
  assert.equal(out.notes[0]!.text, 'Confluence answers at https://confluence.example.com.');
});

test('detect: only /confluence answering is found the same way, with a search of limit 1', async () => {
  const calls: unknown[] = [];
  const inner = contextResponder({ confluence: 'https://confluence.example.com/confluence' });
  const launcher = new FakeMcpLauncher((m, p, env) => {
    if (m === 'tools/call') calls.push(p);
    return inner(m, p, env);
  });
  const out = await detectAtlassianContext(opener(launcher, new FakeSecretVault(PAT)), dc);
  assert.equal(out.config.confluenceUrl, 'https://confluence.example.com/confluence');
  const search = calls.find((c) => (c as { name: string }).name === 'confluence_search') as { arguments: unknown };
  assert.deepEqual(search.arguments, { query: 'type = page order by lastmodified desc', limit: 1 });
});

test('detect: Confluence not answering names both URLs tried and keeps the address as given', async () => {
  const launcher = new FakeMcpLauncher(contextResponder({ confluence: 'https://elsewhere.example.com' }));
  const out = await detectAtlassianContext(opener(launcher, new FakeSecretVault(PAT)), dc);
  const bad = out.notes.filter((n) => !n.ok);
  assert.equal(bad.length, 1);
  assert.match(bad[0]!.text, /Confluence did not answer at https:\/\/confluence\.example\.com or https:\/\/confluence\.example\.com\/confluence/);
  assert.equal(out.config.confluenceUrl, dc.confluenceUrl);
  assert.equal(launcher.launches.length, 2);
});

test('detect: a connector that cannot start is reported with the URLs and is not retried', async () => {
  const launcher = new FakeMcpLauncher((m) => (m === 'initialize' ? new Error('spawn uvx ENOENT') : {}));
  const out = await detectAtlassianContext(opener(launcher, new FakeSecretVault(PAT)), dc);
  assert.equal(launcher.launches.length, 1);
  assert.match(out.notes[0]!.text, /Confluence could not be checked at https:\/\/confluence\.example\.com: spawn uvx ENOENT/);
});

test('detect: a refused token is the answer, not a reason to try another path', async () => {
  const base = mcpToolResponder();
  const launcher = new FakeMcpLauncher((m, p) => (m === 'tools/call' ? new Error('401 Unauthorized') : base(m, p)));
  const out = await detectAtlassianContext(opener(launcher, new FakeSecretVault(PAT)), dc);
  assert.equal(launcher.launches.length, 1);
  assert.match(out.notes.find((n) => !n.ok)!.text, /Confluence did not answer at https:\/\/confluence\.example\.com: 401 Unauthorized/);
});

test('buildMcpServerEntry always writes CONFLUENCE_PERSONAL_TOKEN as an input reference', () => {
  assert.match(buildMcpServerEntry(dc).env.CONFLUENCE_PERSONAL_TOKEN!, /^\$\{input:/);
});
