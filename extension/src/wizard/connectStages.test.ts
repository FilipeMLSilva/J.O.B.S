// F3: Connect can no longer hang the page. Every stage is time-limited, says where it is, can be cancelled, and every outcome (ok, error,
// timeout, cancel) leaves the page usable again. the wizard proves Jira and Confluence with J.O.B.S's own REST clients; the
// connector's time limits (mcpStages.ts) stay library code and are tested at that level here.

import '../testEnv.js'; // J19: no tracker token from the shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { WizardEngine, type WizardPaths, type WizardPorts } from './engine.js';
import { WizardController, TOKEN_ID, type WizardHost } from './wizardController.js';
import { NodeMcpLauncher } from './mcpClient.js';
import { CONTROLS } from './wizardModel.js';
import { connectAtlassianMcp, callTool, initializeMcp } from './atlassianStep.js';
import { ATLASSIAN_SETTING_KEYS, TimedMcpConnection, atlassianOptionsFrom, type AtlassianConnectOptions } from './mcpStages.js';
import { FakeCommandRunner, FakeCopilotPort, FakeFsPort, FakeInstructionsConfigPort, FakeMcpLauncher, FakeProbePromptPort, FakeSecretInputPort, FakeSecretVault, fixedCopilotChatDetector, mcpToolResponder, fakeJiraFor } from './fakePorts.js';
import { FakeConfluence } from '../confluence/fakeConfluence.js';
import type { JiraReadPort } from '../jira/types.js';
import type { ConfluenceReadPort } from '../confluence/types.js';
import type { BudgetWizardPort } from './budgetStep.js';

const paths: WizardPaths = { mcpConfigPath: '/store/mcp.json', scanInstructionsHintPath: '/store/i.md', modeSettingsPath: '/store/mode.json', memorySettingsPath: '/store/memory.json' };
const cfg = { jiraUrl: 'https://acme.atlassian.net', confluenceUrl: 'https://acme.atlassian.net/wiki' };
const never = (): Promise<never> => new Promise(() => {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function options(over: Partial<AtlassianConnectOptions['timeouts']> = {}, indexUrl?: string): AtlassianConnectOptions {
  return { timeouts: { downloadMs: 80, initializeMs: 60, callMs: 50, ...over }, indexUrl };
}

const connector = (launcher: FakeMcpLauncher, opts: AtlassianConnectOptions, state = { warm: false }) => connectAtlassianMcp(launcher, new FakeSecretInputPort('tok'), cfg, opts, state);

// ---- the connector's time limits (library code since 2.4.3) ----

test('a connector that never answers `initialize` times out as a download problem, with the child stderr tail and the index option', async () => {
  const launcher = new FakeMcpLauncher((method) => (method === 'initialize' ? never() : new Error('unreachable')));
  launcher.stderr = 'Downloading mcp-atlassian (1.2MiB)\nerror: Failed to fetch https://pypi.org/simple/mcp-atlassian/';
  const started = Date.now();
  const conn = await connector(launcher, options());
  const err = await initializeMcp(conn).then(() => undefined, (e: Error) => e);
  assert.ok(Date.now() - started < 2000, 'returns promptly after the limit');
  assert.match(err!.message, /^Couldn't download the Atlassian connector/);
  assert.match(err!.message, /your network may block PyPI\. Ask IT, or set jobs\.atlassian\.indexUrl/);
  assert.match(err!.message, /UV_INDEX_URL/);
  assert.match(err!.message, /Failed to fetch https:\/\/pypi\.org/, 'the child stderr tail is in the error');
  assert.equal(launcher.lastConnection!.closed, true, 'the child is killed');
});

test('after the connector has started once, a silent initialize is the shorter "did not answer" timeout, not a download', async () => {
  let calls = 0;
  const launcher = new FakeMcpLauncher((method, params) => {
    if (method === 'initialize') return ++calls === 1 ? { protocolVersion: 'x' } : never();
    return mcpToolResponder()(method, params);
  });
  const state = { warm: false };
  await initializeMcp(await connector(launcher, options(), state));
  const err = await initializeMcp(await connector(launcher, options(), state)).then(() => undefined, (e: Error) => e);
  assert.match(err!.message, /started but did not answer within \d+ s/);
  assert.doesNotMatch(err!.message, /PyPI/);
});

test('a call that never answers times out per call and names the tool', async () => {
  const conn = await connector(new FakeMcpLauncher(mcpToolResponder({ confluence_search: never })), options());
  await initializeMcp(conn);
  await assert.rejects(callTool(conn, 'confluence_search', { query: 'x' }), /No answer within \d+ s \(confluence_search\)/);
  conn.close();
});

test('UV_INDEX_URL reaches the connector environment only when the setting is set', async () => {
  const withIndex = new FakeMcpLauncher(mcpToolResponder());
  await connector(withIndex, options({}, 'https://pypi.internal.example/simple'));
  assert.equal(withIndex.launches[0]!.env!.UV_INDEX_URL, 'https://pypi.internal.example/simple');
  const without = new FakeMcpLauncher(mcpToolResponder());
  await connector(without, options());
  assert.equal('UV_INDEX_URL' in without.launches[0]!.env!, false);
});

test('the settings are read with defaults 120 / 30 / 20 seconds and bad values fall back', () => {
  assert.deepEqual(atlassianOptionsFrom(() => undefined), { timeouts: { downloadMs: 120_000, initializeMs: 30_000, callMs: 20_000 }, indexUrl: undefined });
  const values: Record<string, unknown> = { [ATLASSIAN_SETTING_KEYS.download]: 200, [ATLASSIAN_SETTING_KEYS.initialize]: -1, [ATLASSIAN_SETTING_KEYS.call]: 'x', [ATLASSIAN_SETTING_KEYS.indexUrl]: ' https://i/ ' };
  assert.deepEqual(atlassianOptionsFrom((k) => values[k]), { timeouts: { downloadMs: 200_000, initializeMs: 30_000, callMs: 20_000 }, indexUrl: 'https://i/' });
});

type Prop = { title?: string; markdownDescription?: string; default?: unknown };

test('the four jobs.atlassian.* settings are contributed with a title and a description', () => {
  const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties?: Record<string, Prop> } | { properties?: Record<string, Prop> }[] } };
  const blocks = Array.isArray(pkg.contributes.configuration) ? pkg.contributes.configuration : [pkg.contributes.configuration];
  const props = Object.assign({}, ...blocks.map((b) => b.properties ?? {})) as Record<string, Prop>;
  for (const key of Object.values(ATLASSIAN_SETTING_KEYS)) {
    assert.ok(props[key], `${key} is contributed`);
    assert.ok(props[key]!.title && props[key]!.markdownDescription, `${key} has a title and a description`);
  }
  assert.equal(props[ATLASSIAN_SETTING_KEYS.download]!.default, 120);
  assert.equal(props[ATLASSIAN_SETTING_KEYS.initialize]!.default, 30);
  assert.equal(props[ATLASSIAN_SETTING_KEYS.call]!.default, 20);
});

// ---- a real child process: silent forever, killed on timeout, stderr kept ----

test('real child that never answers: times out, the error carries its stderr, and the process is dead', async () => {
  let child: ChildProcess | undefined;
  const spawner = ((file: string, args: readonly string[], opts: object) => {
    child = spawn(file, args as string[], opts);
    return child;
  }) as unknown as typeof spawn;
  const script = 'console.error("uvx: resolving mcp-atlassian..."); setTimeout(()=>{}, 60000)';
  const inner = await new NodeMcpLauncher(process.execPath, ['-e', script], undefined, spawner).launch({});
  await sleep(150); // let it print
  const conn = new TimedMcpConnection(inner, { downloadMs: 400, initializeMs: 400, callMs: 400 });
  await assert.rejects(() => conn.call('initialize', {}), /Couldn't download the Atlassian connector.*resolving mcp-atlassian/s);
  await sleep(300);
  assert.notEqual(child!.exitCode ?? child!.signalCode, null, 'the child process was killed');
});

test('real mock server that is slow but works: succeeds inside the limits', async () => {
  const server = path.resolve(__dirname, '..', '..', 'test-fixtures', 'mock-mcp', 'server.mjs');
  const inner = await new NodeMcpLauncher(process.execPath, [server]).launch({ MOCK_MCP_DELAY_MS: '120', JIRA_PERSONAL_TOKEN: 'ok' });
  const conn = new TimedMcpConnection(inner, { downloadMs: 5000, initializeMs: 5000, callMs: 5000 });
  try {
    await conn.call('initialize', {});
    const out = await conn.call<{ content: { text: string }[] }>('tools/call', { name: 'jira_get_all_projects', arguments: {} });
    assert.match(out.content[0]!.text, /ENG/);
  } finally {
    conn.close();
  }
});

// ---- the page: Cancel, and the busy invariant ----

type Behaviour = (op: string) => unknown;

/** A client whose every call does what `b` says: a value, an Error (thrown), a throw, or a promise that never settles. */
function behaving<T>(url: string, b: Behaviour): T {
  return new Proxy({}, {
    get: (_t, prop) => {
      if (prop === 'then') return undefined;
      if (prop === 'baseUrl') return () => url;
      if (prop === 'flavor') return () => 'datacenter';
      return async () => {
        const out = await b(String(prop));
        if (out instanceof Error) throw out;
        return out;
      };
    },
  }) as T;
}

function controllerFor(b: Behaviour | 'works', watchdogMs?: number) {
  const fs = new FakeFsPort();
  const vault = new FakeSecretVault('tok');
  const jira = b === 'works' ? fakeJiraFor() : (url: string) => behaving<JiraReadPort>(url, b);
  const confluence = b === 'works' ? (url: string) => new FakeConfluence({ url }) : (url: string) => behaving<ConfluenceReadPort>(url, b);
  const budget: BudgetWizardPort = b === 'works' ? { signIn: async () => {}, testRead: async () => ({ ok: true, text: 'Remaining $10.00 of $30.00.' }) } : { signIn: async () => void (await b('signIn')), testRead: async () => (await b('testRead')) as { ok: boolean; text: string } };
  const ports: WizardPorts = {
    runner: new FakeCommandRunner(),
    fs,
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig: new FakeInstructionsConfigPort(),
    jira,
    confluence,
    secrets: vault,
    atlassian: () => options(),
  };
  const engine = new WizardEngine(ports, paths);
  const posted: string[] = [];
  const host: WizardHost = { post: (m) => void posted.push(m.html), openLink: () => {}, runInTerminal: () => {}, installCopilotChat: async () => {}, openSettings: () => {} };
  const controller = new WizardController({ engine, vault, fs, paths, host, watchdogMs, budget });
  return { controller, engine, posted, vault };
}

const values = { jiraUrl: cfg.jiraUrl, confluenceUrl: cfg.confluenceUrl, projectKey: '' };

async function setUp(r: ReturnType<typeof controllerFor>): Promise<void> {
  r.vault.type('tok');
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
}

void TOKEN_ID;

test('page: Connect shows the stage and a Cancel button; Cancel re-enables the page', async () => {
  const r = controllerFor(() => never());
  const { controller } = r;
  await setUp(r);
  const connecting = controller.handle({ type: 'control', control: 'jiraTest', values });
  await sleep(40);
  const busyHtml = controller.html();
  assert.ok(controller.snapshot().busy, 'busy while connecting');
  assert.match(busyHtml, /Connecting to Jira/);
  assert.match(busyHtml, /data-control="cancelBusy"[^>]*>Cancel</, 'a visible Cancel');
  assert.doesNotMatch(busyHtml.match(/<button[^>]*data-control="cancelBusy"[^>]*>/)![0], /disabled/, 'Cancel itself is not greyed out');
  await controller.handle({ type: 'control', control: 'cancelBusy', values: {} });
  await connecting;
  assert.equal(controller.snapshot().busy, undefined, 'the page is usable again');
  assert.match(controller.html(), /Cancelled\./);
  assert.ok(r.posted.length > 0);
});

test('page: a working Jira and Confluence pass and re-enable the page', async () => {
  const r = controllerFor('works');
  await setUp(r);
  await r.controller.handle({ type: 'control', control: 'jiraTest', values });
  await r.controller.handle({ type: 'control', control: 'confluenceTest', values });
  assert.equal(r.controller.snapshot().busy, undefined);
  assert.match(r.controller.html(), /Jira: /);
  assert.match(r.controller.html(), /Confluence: /);
});

// The invariant: no control, whatever its work does, can leave `busy` set.
const BEHAVIOURS: [string, Behaviour | 'works'][] = [
  ['everything fails', () => new Error('boom')],
  ['everything throws synchronously', () => { throw new Error('sync boom'); }],
  ['everything hangs', () => never()],
  ['everything works', 'works'],
];

for (const [name, behaviour] of BEHAVIOURS) {
  test(`busy invariant (${name}): after every control settles, busy is clear`, async () => {
    for (const control of CONTROLS) {
      if (control.id === 'cancelBusy') continue;
      const r = controllerFor(behaviour, 400);
      await setUp(r).catch(() => undefined);
      const settled = r.controller.handle({ type: 'control', control: control.id, arg: control.id === 'goTo' ? '2' : undefined, values });
      const outcome = await Promise.race([settled.then(() => 'settled'), sleep(5000).then(() => 'stuck')]);
      assert.equal(outcome, 'settled', `${control.id} settles`);
      assert.equal(r.controller.snapshot().busy, undefined, `${control.id} leaves the page usable (${name})`);
      // A write control's confirm too, when it opened a preview.
      const preview = r.controller.snapshot().preview;
      if (preview) {
        const done = r.controller.handle({ type: 'confirm', previewId: preview.id });
        assert.equal(await Promise.race([done.then(() => 'settled'), sleep(5000).then(() => 'stuck')]), 'settled', `confirm after ${control.id} settles`);
        assert.equal(r.controller.snapshot().busy, undefined, `confirm after ${control.id} leaves the page usable`);
      }
    }
  });
}

test('busy invariant: work that ignores its signal and never settles is stopped by the watchdog', async () => {
  const r = controllerFor(() => never(), 150);
  await setUp(r);
  await r.controller.handle({ type: 'control', control: 'confluenceTest', values });
  assert.equal(r.controller.snapshot().busy, undefined);
  assert.match(r.controller.html(), /took longer than|Cancelled/);
});

test('busy invariant: a host whose post() throws still clears busy', async () => {
  const fs = new FakeFsPort();
  const vault = new FakeSecretVault('tok');
  const engine = controllerFor('works').engine;
  let failing = false;
  const host: WizardHost = {
    post: () => {
      if (failing) throw new Error('webview disposed');
    },
    openLink: () => {},
    runInTerminal: () => {},
    installCopilotChat: async () => {},
    openSettings: () => {},
  };
  const controller = new WizardController({ engine, vault, fs, paths, host });
  await controller.handle({ type: 'ready' });
  failing = true;
  await controller.handle({ type: 'control', control: 'scan', values: {} });
  assert.equal(controller.snapshot().busy, undefined);
});
