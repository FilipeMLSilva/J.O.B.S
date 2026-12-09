// The guided setup. The overview from scan fixtures, the handover (opens + submits once, a second click focuses), Verify per item and
// "Fix in chat", the manual fallback, and the four Setup tools (one setting each, unknown keys refused, a secret never in text). No vscode.

import '../testEnv.js';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { test } from 'node:test';
import { WizardEngine, type WizardPaths, type WizardPorts } from './engine.js';
import { NodeMcpLauncher } from './mcpClient.js';
import { FakeCommandRunner, FakeCopilotPort, FakeFsPort, FakeInstructionsConfigPort, FakeProbePromptPort, FakeSecretVault, FakeSetupHost, fakeJiraFor, fixedCopilotChatDetector, gitResponder } from './fakePorts.js';
import { TOKEN_ID, WizardController, type WizardHost } from './wizardController.js';
import { AGENT_STEPS, agentStepOf, agentStepState, agentSteps, progressText, stepFingerprint, stepsLeft, type AgentStepId, type GuidedFacts } from './guidedSteps.js';
import { renderWizardBody } from './wizardRender.js';
import { buildOverview, handOver, remainingPrompt, SETUP_AGENT, setupPrompt, stepPrompt, type HandoverPorts } from './handover.js';
import { setSetupHub } from './setupHub.js';
import { SETUP_KEYS, SETUP_TOOLS, type SetupToolDeps } from '../lmtools/setupTools.js';
import type { SettingDef, SettingsStore } from './settingsModel.js';

const paths: WizardPaths = { mcpConfigPath: '/store/mcp.json', scanInstructionsHintPath: '/store/jobs.instructions.md', modeSettingsPath: '/store/mode.json', memorySettingsPath: '/store/memory.json' };
const serverPath = path.resolve(__dirname, '..', '..', 'test-fixtures', 'mock-mcp', 'server.mjs');
const PAT = 'pat-SECRET-0123456789';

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

class FakeChat implements HandoverPorts {
  isOpen = false;
  opened: { title: string; agent: string; query: string }[] = [];
  submitted: string[] = [];
  focused = 0;
  clipboard: string[] = [];
  failOpen = false;
  async focus(): Promise<boolean> {
    if (this.isOpen) this.focused++;
    return this.isOpen;
  }
  async submit(query: string): Promise<void> {
    this.submitted.push(query);
  }
  async open(title: string, agent: string, query: string) {
    if (this.failOpen) return { ok: false, error: 'no chat' };
    this.isOpen = true;
    this.opened.push({ title, agent, query });
    return { ok: true };
  }
  async fallback(query: string): Promise<void> {
    this.clipboard.push(query);
  }
  trace(): void {}
}

function rig(opts: { guided?: boolean; chat?: FakeChat; token?: string | null } = {}) {
  const fs = new FakeFsPort();
  const vault = new FakeSecretVault(opts.token === undefined ? PAT : opts.token);
  const host = new FakeSetupHost();
  host.folderList = ['/work/orders-api', '/work/web'];
  const store = new MapSettings();
  const git = gitResponder({ remote: 'origin\thttps://github.com/acme/widget-api.git (fetch)\n', log: 'ABC-12 a\nABC-13 b\nABC-14 c' });
  fs.seed('/work/orders-api/package.json', JSON.stringify({ devDependencies: { eslint: '9', vitest: '2' }, scripts: { lint: 'eslint .', test: 'vitest run' } }));
  const runner = new FakeCommandRunner((command, args) => {
    const g = git(command, args);
    if (g) return g;
    if (command === 'gh' && args[0] === '--version') return { code: 0, stdout: 'gh version 2.62.0\n', stderr: '' };
    if (command === 'gh' && args[0] === 'auth') return { code: 0, stdout: '', stderr: 'Logged in' };
    if (command === 'gh' && args[0] === 'repo') return { code: 0, stdout: 'orders-api\n', stderr: '' };
    return undefined;
  });
  const instructionsConfig = new FakeInstructionsConfigPort();
  instructionsConfig.markActive('/home/user/.vscode/User/prompts');
  const ports: WizardPorts = {
    runner,
    fs,
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(undefined, { text: 'ok', latencyMs: 500 }),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig,
    mcpLauncher: new NodeMcpLauncher(process.execPath, [serverPath]),
    jira: fakeJiraFor(),
    secrets: vault,
    setup: host,
  };
  const engine = new WizardEngine(ports, paths);
  const chat = opts.chat ?? new FakeChat();
  const whost: WizardHost = { post: () => {}, openLink: () => {}, runInTerminal: () => {}, installCopilotChat: async () => {}, openSettings: () => {} };
  const controller = new WizardController({ engine, vault, fs, paths, host: whost, settings: store, guided: opts.guided ?? true, chat });
  const press = (control: string, arg?: string) => controller.handle({ type: 'control', control, values: {}, ...(arg !== undefined ? { arg } : {}) });
  return { controller, engine, press, chat, store, vault, runner, fs };
}

async function toHandover(r: ReturnType<typeof rig>): Promise<void> {
  await r.controller.handle({ type: 'ready' });
  await r.press('next'); // Copilot probe
  await r.press('copilotTest');
  await r.press('next'); // handover (looks at the machine by itself)
}

const SUB_TITLES = ['Global instructions', 'GitHub', 'Jira', 'Confluence', 'Projects', 'ServiceNow (ITSM)', 'Budget portal', 'AWS', 'PO mode', 'Mode', 'Memory & privacy', 'Chat permissions', 'Nested sub-agents'];
/** A Hand over sub-step (the steps the agent runs through) of the guided view. */
const subOf = (v: ReturnType<WizardController['view']>, id: string) => v.steps.find((s) => s.id === 'setup')!.subSteps?.find((s) => s.id === id);

test('G: the guided wizard shows exactly four steps; the setup steps are Hand over\'s sub-steps once the scan has run; Do it by hand shows the steps and a way back', async () => {
  const r = rig();
  const before = r.controller.view();
  assert.deepEqual(before.steps.map((s) => s.title), ['Scan', 'Copilot probe', 'Hand over', 'Verify']); // 2.1.0, ON PURPOSE: "Copilot probe" and "Hand over" are the design's step names
  const hand0 = before.steps.find((s) => s.id === 'setup')!;
  assert.equal(hand0.subSteps, undefined, 'not listed before the scan');
  assert.match(hand0.summary ?? '', /13 setup steps, listed here after the scan/);
  assert.match(hand0.willDo.at(-1)!, /After the scan, the 13 steps the agent runs through are listed here[\s\S]*Global instructions, GitHub, Jira/);
  await r.controller.handle({ type: 'ready' });
  const v = r.controller.view();
  assert.deepEqual(v.steps.map((s) => s.title), ['Scan', 'Copilot probe', 'Hand over', 'Verify']);
  const hand = v.steps.find((s) => s.id === 'setup')!;
  assert.deepEqual(hand.subSteps!.map((s) => s.title), SUB_TITLES);
  assert.deepEqual(hand.subSteps!.filter((s) => s.optional).map((s) => s.title), ['Projects', 'ServiceNow (ITSM)', 'Budget portal', 'AWS', 'PO mode']);
  assert.deepEqual(hand.subSteps!.filter((s) => s.required).map((s) => s.title), ['Nested sub-agents']);
  assert.match(hand.summary ?? '', /^\d+ of 13 done or skipped$/, 'the progress is on the Hand over row');
  assert.equal(v.guided, true);
  const html = r.controller.html();
  assert.match(html, /Step 1 of 4\./);
  assert.equal((html.match(/class="wz-seg /g) ?? []).length, 4, 'the bar shows the four steps');
  assert.equal((html.match(/<span class="pg-hint">Optional<\/span>/g) ?? []).length >= 4, true);
  assert.match(html, /<span class="pg-hint">Required<\/span>/);
  assert.match(html, /id="h-jira" tabindex="-1">Jira<\/h3><span class="wz-sum">No Jira address saved yet\.<\/span><span class="pg-pill pg-tn">Pending<\/span>/);
  assert.match(html, /data-control="stepInChat" data-arg="jira"/);
  assert.match(html, /Setup steps · \d+ of 13 done or skipped/);
  await r.press('manualMode');
  const m = r.controller.view();
  assert.deepEqual(m.steps.map((s) => s.title), ['Scan', 'Copilot', 'Setup proposal', 'Global instructions', 'GitHub', 'Jira', 'Confluence', 'ServiceNow (ITSM)', 'Budget portal', 'AWS', 'Mode', 'Memory & privacy', 'Verify']);
  assert.ok(m.steps.every((s) => s.subSteps === undefined));
  assert.equal(m.canGoGuided, true);
  assert.match(r.controller.html(), /Back to guided setup/); // 2.1.0, ON PURPOSE: the design's wording
  await r.press('guidedMode');
  assert.equal(r.controller.view().steps.length, 4);
  assert.equal(r.engine.currentStepId, 'setup');
});

test('G: Continue skips the manual steps and stops at Copilot until it answers', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.press('next');
  assert.equal(r.engine.currentStepId, 'copilot');
  await r.press('next');
  assert.equal(r.engine.currentStepId, 'copilot', 'a missing probe stops here');
  await r.press('copilotTest');
  await r.press('next');
  assert.equal(r.engine.currentStepId, 'setup');
  await r.press('next');
  assert.equal(r.engine.currentStepId, 'verify', 'Continue walks the four steps');
  await r.press('back');
  assert.equal(r.engine.currentStepId, 'setup');
  // A sub-step opens inside Hand over (the page is still on step 3 of 4); PO mode, Chat permissions and Nested sub-agents too.
  await r.press('goTo', 'aws');
  assert.equal(subOf(r.controller.view(), 'aws')?.active, true);
  assert.equal(r.controller.view().steps.find((s) => s.active)?.id, 'setup');
  assert.match(r.controller.html(), /Step 3 of 4\./);
  assert.match(r.controller.html(), /data-now="aws"/);
  await r.press('goTo', 'po');
  assert.equal(subOf(r.controller.view(), 'po')?.active, true);
  assert.equal(subOf(r.controller.view(), 'aws')?.active, false);
  assert.match(r.controller.html(), /data-control="goTo" data-arg="setup"[^>]*>Hide</);
  await r.press('next');
  assert.equal(r.engine.currentStepId, 'verify', 'Continue from a sub-step goes on from Hand over');
  await r.press('goTo', 'subagents');
  await r.press('back');
  assert.equal(r.engine.currentStepId, 'copilot');
});

// ---- Chat permissions ------------------------------------------------------------------------------------------------

test('Chat permissions: pending until chosen; Allow all is proposed and Interactive is one click away; each click writes the user setting', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.press('goTo', 'chatPermissions');
  const row = () => subOf(r.controller.view(), 'chatPermissions')!;
  assert.equal(row().status, 'todo');
  assert.deepEqual(row().actions.filter((a) => a.control.startsWith('chatPerms')).map((a) => [a.control, a.kind]), [['chatPermsAllowAll', 'primary'], ['chatPermsInteractive', 'secondary']]);
  assert.match(row().willDo[0]!, /tools and terminal commands run without asking you first[\s\S]*does not depend on it[\s\S]*Needs you/);
  assert.match(r.controller.html(), /data-control="chatPermsInteractive"/);
  assert.equal(r.store.writes.length, 0, 'nothing is written before a choice');
  await r.press('chatPermsInteractive');
  assert.deepEqual(r.store.writes.at(-1), { key: 'chat.permissions.default', value: 'default' });
  assert.equal(row().status, 'done');
  assert.match(row().summary ?? '', /Interactive is saved/);
  await r.press('chatPermsAllowAll');
  assert.deepEqual(r.store.writes.at(-1), { key: 'chat.permissions.default', value: 'autoApprove' });
  assert.match(row().summary ?? '', /Allow all is saved/);
  assert.equal(r.store.writes.filter((w) => !w.key.startsWith('jobs.') && w.key !== 'chat.permissions.default').length, 0, 'no other VS Code setting is touched');
  assert.match(await r.controller.verifyStepForAgent('chatPermissions') as string, /no check: it is done once its choice is saved/);
});

test('Chat permissions: the agent asks with jobsSetupApply key "chatPermissions"; the card says what Allow all means and that J.O.B.S safety does not depend on it', async () => {
  const apply = SETUP_TOOLS.find((t) => t.name === 'jobs_setupApply')!;
  const card = apply.confirmation!({ key: 'chatPermissions', value: 'allowAll' });
  assert.match(card.title, /Allow all/);
  assert.match(card.message, /chat\.permissions\.default to "autoApprove" in your user settings/);
  assert.match(card.message, /tools and terminal commands run without asking you first/);
  assert.match(card.message, /does not depend on it[\s\S]*Needs you[\s\S]*cockpit's approvals are unchanged/);
  assert.match(apply.confirmation!({ key: 'chatPermissions', value: 'Interactive' }).message, /"default"/);
  assert.match(apply.confirmation!({ key: 'chatPermissions', value: 'yolo' }).title, /refused/);
  const store = new MapSettings();
  const chosen: string[] = [];
  const deps: SetupToolDeps = { defs: [], store, secrets: { has: async () => false, capture: async () => false }, verify: async () => [], instructions: async () => undefined, guideline: async () => '', trace: () => {} };
  assert.match(await apply.run({ key: 'chatPermissions', value: 'allowAll' }, deps), /wizard is not open/, 'written only through the wizard');
  const withWizard: SetupToolDeps = { ...deps, setChatPermissions: async (c) => (chosen.push(c), 'Saved.') };
  assert.match(await apply.run({ key: 'chatPermissions', value: 'allow all' }, withWizard), /^Saved\./);
  assert.match(await apply.run({ key: 'chatPermissions', value: 'yolo' }, withWizard), /^Refused/);
  assert.deepEqual(chosen, ['allowAll']);
  const readOut = await SETUP_TOOLS.find((t) => t.name === 'jobs_setupRead')!.run({}, deps);
  assert.match(readOut, /chatPermissions: how new Copilot Chat sessions start[\s\S]*not chosen \(propose allowAll\)/);
  store.values.set('chat.permissions.default', 'default');
  assert.match(await SETUP_TOOLS.find((t) => t.name === 'jobs_setupRead')!.run({}, deps), /now: Interactive/);
});

// Nested sub-agents are a REQUIRED setup step: VS Code's chat.subagents.allowInvocationsFromSubagents
// (https://code.visualstudio.com/docs/agents/run/subagents#_nested-subagents), written true at user scope through the wizard only.
test('Nested sub-agents: pending until on, never skipped; the agent writes it only as true, through the wizard, after its card', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.press('goTo', 'subagents');
  const row = () => subOf(r.controller.view(), 'subagents')!;
  assert.equal(row().status, 'todo');
  assert.equal(row().optional, false);
  assert.match(row().willDo[0]!, /^Required\. [\s\S]*J\.O\.B\.S Planner, which asks the J\.O\.B\.S Researcher/);
  assert.equal(r.controller.skipForAgent('subagents'), 'Refused: Nested sub-agents is required and cannot be skipped. Nothing was recorded.');
  await r.press('subagentsOn');
  assert.deepEqual(r.store.writes.at(-1), { key: 'chat.subagents.allowInvocationsFromSubagents', value: true });
  assert.equal(row().status, 'done');
  assert.ok(!row().actions.some((a) => a.control === 'subagentsOn'), 'nothing left to press');
  const check = await r.controller.verifyStepForAgent('nested sub-agents');
  assert.ok(Array.isArray(check) && check[0]!.verdict === 'pass', JSON.stringify(check));

  const apply = SETUP_TOOLS.find((t) => t.name === 'jobs_setupApply')!;
  const KEY = 'chat.subagents.allowInvocationsFromSubagents';
  assert.ok(SETUP_KEYS.includes(KEY));
  assert.match(apply.confirmation!({ key: KEY, value: true }).message, /to true in your user settings[\s\S]*Researcher/);
  assert.match(apply.confirmation!({ key: KEY, value: false }).title, /refused/);
  assert.match(apply.confirmation!({ key: 'skip', value: 'subagents' }).message, /required and cannot be skipped/);
  const store = new MapSettings();
  const turned: string[] = [];
  const deps: SetupToolDeps = { defs: [], store, secrets: { has: async () => false, capture: async () => false }, verify: async () => [], instructions: async () => undefined, guideline: async () => '', trace: () => {} };
  assert.match(await apply.run({ key: KEY, value: true }, deps), /wizard is not open/, 'written only through the wizard');
  const withWizard: SetupToolDeps = { ...deps, setNestedSubagents: async () => (turned.push('on'), 'Saved.') };
  assert.match(await apply.run({ key: KEY, value: false }, withWizard), /^Refused/);
  assert.match(await apply.run({ key: KEY, value: 'true' }, withWizard), /^Saved\./);
  assert.deepEqual(turned, ['on']);
  assert.match(await SETUP_TOOLS.find((t) => t.name === 'jobs_setupRead')!.run({}, deps), /chat\.subagents\.allowInvocationsFromSubagents: REQUIRED, write true \(it cannot be skipped\); now: off/);
});

test('The setup chat opens in the agent of the J.O.B.S mode (a hidden agent is no chat mode)', async () => {
  const chat = new FakeChat();
  const po: HandoverPorts = { ...chat, focus: chat.focus.bind(chat), submit: chat.submit.bind(chat), open: chat.open.bind(chat), fallback: chat.fallback.bind(chat), trace: () => {}, modeAgent: () => 'J.O.B.S PO' };
  await handOver(po, setupPrompt([]), false);
  assert.equal(chat.opened[0]!.agent, 'J.O.B.S PO');
});

test('G: the overview is plain language from the scan and carries no token', async () => {
  const r = rig();
  await toHandover(r);
  const o = r.controller.snapshot().handover!.overview;
  assert.ok(o.some((l) => /I found 2 repositories \(orders-api and web\)/.test(l)), o.join('|'));
  assert.ok(o.some((l) => /No Jira address yet/.test(l)));
  assert.ok(o.some((l) => /Autonomous mode stays off/.test(l)));
  assert.ok(o.some((l) => /password box/.test(l)));
  const html = r.controller.html();
  assert.match(html, /Set it up in chat/);
  assert.doesNotMatch(html, new RegExp(PAT));
  assert.ok(o.some((l) => /developer portal budget/.test(l)), 'the agent will ask the budget question');
  assert.doesNotMatch(o.join(' '), /\buvx?\b|MCP/, 'no connector to install');
  assert.ok(o.some((l) => /use AWS from your work here/.test(l)), 'the agent will ask the AWS question');
  assert.equal(buildOverview([], undefined).length, 9); // + Chat permissions
  // Confluence is its own line, proposed from a Jira under /jira.
  assert.ok(buildOverview([{ id: 'mcp-config', label: 'x', ok: true, detail: '', adopted: true, atlassian: { server: 'atlassian', confluenceUrl: 'https://atc.example.test' } }], undefined).includes('Confluence address: https://atc.example.test.'));
});

test('G: Set it up in chat opens the Agentic Setup Wizard chat once and auto-submits; a second click only focuses', async () => {
  const r = rig();
  await toHandover(r);
  await r.press('handoverStart');
  assert.equal(r.chat.opened.length, 1);
  assert.equal(r.chat.opened[0]!.title, 'Agentic Setup Wizard');
  assert.equal(r.chat.opened[0]!.agent, 'J.O.B.S Dev', 'a hidden agent is no chat mode: the chat opens in the agent of the J.O.B.S mode');
  assert.match(r.chat.opened[0]!.query, new RegExp(`${SETUP_AGENT} sub-agent`));
  assert.match(r.chat.opened[0]!.query, /jobsSetupRead/);
  await r.press('handoverStart');
  assert.equal(r.chat.opened.length, 1, 'no second chat');
  assert.deepEqual(r.chat.submitted, [], 'the prompt is not sent twice');
  assert.equal(r.chat.focused, 1);
  assert.match(r.controller.html(), /already open/);
});

test('G: a chat that cannot open leaves the prompt on the clipboard and says so', async () => {
  const chat = new FakeChat();
  chat.failOpen = true;
  const r = rig({ chat });
  await toHandover(r);
  await r.press('handoverStart');
  assert.equal(chat.clipboard.length, 1);
  assert.equal(chat.clipboard[0], setupPrompt(r.controller.snapshot().handover!.overview));
  assert.match(r.controller.html(), /on your clipboard/);
  const throwing: HandoverPorts = { focus: async () => { throw new Error('boom'); }, open: async () => ({ ok: true }), submit: async () => {}, fallback: async (q) => void chat.clipboard.push(q), trace() {} };
  assert.equal((await handOver(throwing, 'q', false)).how, 'fallback');
});

test('G: Verify gives one verdict per item; a failed item offers Fix in chat that sends that item into the same chat', async () => {
  const r = rig();
  await toHandover(r);
  await r.press('handoverStart');
  await r.controller.verifyForAgent(); // the whole run (the page's Run all checks waits until every step is done or skipped)
  const rows = r.controller.snapshot().verifyRows!;
  assert.ok(rows.length >= 3);
  assert.ok(rows.every((x) => ['pass', 'warn', 'fail'].includes(x.tone)));
  const failing = rows.findIndex((x) => x.tone === 'fail');
  assert.ok(failing >= 0, 'Jira is not set up in this rig');
  const html = r.controller.html();
  assert.match(html, /data-control="fixInChat"/);
  assert.doesNotMatch(html, />Go to Jira/);
  await r.press('fixInChat', String(failing));
  assert.equal(r.chat.submitted.length, 1);
  assert.ok(r.chat.submitted[0]!.includes(`This setup check failed: ${rows[failing]!.label}`));
  assert.equal(r.chat.opened.length, 1, 'the same chat');
});

test('G: the agent can trigger Verify through the hub and gets the same per-item verdicts', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  setSetupHub({ verify: () => r.controller.verifyForAgent(), guideline: () => r.controller.guideline(), instructions: () => r.controller.writeInstructionsForAgent() });
  const out = await tool('jobs_setupVerify').run({}, toolDeps(new MapSettings(), async () => true, () => r.controller.verifyForAgent()));
  assert.match(out, /^(PASS|WARN|FAIL) /m);
  setSetupHub(undefined);
});

test('G: the classic thirteen-step wizard is unchanged when guided is not asked for', async () => {
  const r = rig({ guided: false });
  await r.controller.handle({ type: 'ready' });
  assert.equal(r.controller.view().steps.length, 13);
  assert.doesNotMatch(renderWizardBody(r.controller.view()), /Set it up in chat/);
});

test('The step states with fakes: off by a setting or a skip, a missing secret or sign-in, a failing or stale check, no PO projects', () => {
  const values = new Map<string, unknown>();
  const facts = (over: Partial<GuidedFacts> = {}): GuidedFacts => ({ read: (k) => ({ value: values.get(k), userSet: values.has(k) }), tokens: { jira: true, confluence: false }, itsm: { signedIn: false }, budget: true, aws: true, skips: new Set(), checks: {}, saved: { mode: false, memory: false }, ...over });
  const checked = (id: AgentStepId, ok: boolean, over: Partial<GuidedFacts> = {}): GuidedFacts => facts({ ...over, checks: { [id]: { ok, detail: ok ? 'fine' : '401', fp: stepFingerprint(id, facts(over)) } } });
  const st = (id: AgentStepId, f = facts()) => agentStepState(id, f).state;
  assert.deepEqual(agentSteps(facts()).map((x) => x.state), AGENT_STEPS.map(() => 'pending'), 'nothing saved, nothing checked');
  // The person said no: the setting that turns the step off, or a recorded skip.
  values.set('jobs.itsm.enabled', false);
  values.set('jobs.budget.portal.enabled', false);
  values.set('jobs.aws.enabled', false);
  assert.deepEqual([st('itsm'), st('budget'), st('aws')], ['skipped', 'skipped', 'skipped']);
  assert.equal(st('confluence', facts({ skips: new Set(['confluence']) })), 'skipped');
  assert.match(agentStepState('memory', facts({ skips: new Set(['memory']) })).reason, /default choices/);
  assert.equal(st('aws', facts({ aws: false })), 'skipped', 'not in this window');
  // Saved, then a missing sign-in, then checked: needs you, pending, done / needs you.
  values.set('jobs.itsm.enabled', true);
  values.set('jobs.servicenow.url', 'https://servicenow.example.test');
  assert.equal(st('itsm'), 'needs');
  assert.equal(st('itsm', facts({ itsm: { signedIn: true } })), 'pending');
  assert.equal(st('itsm', checked('itsm', true, { itsm: { signedIn: true } })), 'done');
  assert.equal(st('itsm', checked('itsm', false, { itsm: { signedIn: true } })), 'needs');
  values.set('jobs.jira.url', 'https://acme.atlassian.net');
  assert.equal(st('jira', facts({ tokens: { jira: false, confluence: false } })), 'needs', 'the token is missing');
  const jiraDone = checked('jira', true);
  assert.equal(st('jira', jiraDone), 'done');
  values.set('jobs.jira.projectKey', 'ENG');
  assert.equal(st('jira', jiraDone), 'pending', 'a change since the check makes it stale');
  // PO mode: no projects chosen is pending (only a skip says no); projects and a passing check are done.
  assert.equal(st('po'), 'pending');
  values.set('jobs.po.projects', ['SHOP']);
  assert.equal(st('po'), 'pending');
  assert.equal(st('po', checked('po', true)), 'done');
  assert.equal(st('mode', facts({ saved: { mode: true, memory: false } })), 'done');
  const left = stepsLeft(agentSteps(facts()));
  assert.ok(left.some((x) => x.id === 'globalInstructions') && !left.some((x) => x.id === 'budget'));
  assert.match(progressText(agentSteps(facts())), /^Setup steps, in order[\s\S]*9\. PO mode \(step "po"\), optional: pending[\s\S]*Not concluded yet\. Still to do: Global instructions, GitHub, Jira, Confluence, Projects, ServiceNow \(ITSM\), PO mode, Mode, Memory & privacy, Chat permissions, Nested sub-agents\.$/);
  assert.deepEqual(['ServiceNow', 'Global instructions', 'PO', 'budget portal', 'nope'].map(agentStepOf), ['itsm', 'globalInstructions', 'po', 'budget', undefined]);
});

test('The guided rows move with the agent: a saved address, a stored token and the step check; Do it in chat sends that step', async () => {
  const r = rig();
  await toHandover(r);
  await r.press('handoverStart');
  const row = (id: string) => r.controller.snapshot().agentSteps!.find((x) => x.id === id)!;
  assert.equal(row('jira').state, 'pending');
  await r.store.write('jobs.jira.url', 'https://acme.atlassian.net');
  await r.store.write('jobs.jira.projectKey', 'ENG');
  await r.controller.refreshFromOutside();
  assert.equal(row('jira').state, 'needs');
  assert.match(r.controller.html(), /Jira needs you\./);
  r.vault.stored.set(TOKEN_ID, PAT);
  await r.controller.refreshFromOutside();
  assert.equal(row('jira').state, 'done', 'saved, so J.O.B.S ran its check by itself (no click)');
  assert.equal(subOf(r.controller.view(), 'jira')!.status, 'done');
  const out = await r.controller.verifyStepForAgent('jira');
  assert.ok(Array.isArray(out) && out[0]!.verdict === 'pass', JSON.stringify(out));
  assert.equal(row('jira').state, 'done');
  assert.match(await r.controller.verifyStepForAgent('memory') as string, /no check/);
  assert.match(await r.controller.verifyStepForAgent('nope') as string, /Refused/);
  // ITSM, the Budget portal and AWS have no port in this rig: not available here, so skipped.
  assert.deepEqual(['itsm', 'budget', 'aws'].map((id) => row(id).state), ['skipped', 'skipped', 'skipped']);
  await r.press('stepInChat', 'confluence');
  assert.ok(r.chat.submitted.at(-1)!.startsWith('Go through only this setup step now: Confluence (step "confluence")'), r.chat.submitted.at(-1));
  assert.equal(r.chat.opened.length, 1, 'the same chat');
  assert.match(stepPrompt({ id: 'jira', title: 'Jira', state: 'needs', reason: 'Check failed: 401' }), /needs me: Check failed: 401[\s\S]*jobsSetupVerify with step "jira"/);
});

test('A sub-step is checked by itself when its settings change: one check at a time, a change during it checks again after; jobsSetupVerify reuses it', async () => {
  const r = rig();
  await toHandover(r);
  const c = r.controller as unknown as { proveStep: (id: string, ctl?: unknown) => Promise<unknown> };
  const real = c.proveStep.bind(r.controller);
  const ran: string[] = [];
  let release!: () => void;
  let gate: Promise<void> | undefined = new Promise<void>((resolve) => (release = resolve));
  c.proveStep = async (id, ctl) => {
    ran.push(id);
    const g = gate;
    gate = undefined;
    if (g) await g;
    return real(id, ctl);
  };
  await r.store.write('jobs.jira.url', 'https://acme.atlassian.net');
  r.vault.stored.set(TOKEN_ID, PAT);
  const first = r.controller.refreshFromOutside(['jobs.jira.url']);
  for (let i = 0; i < 200 && ran.length === 0; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(ran, ['jira'], 'Jira is ready (address and token): its check started with no click');
  assert.equal(r.controller.snapshot().checking, 'jira');
  assert.match(r.controller.html(), /id="h-jira" tabindex="-1">Jira<\/h3><span class="wz-sum">[^<]*<\/span><span class="pg-pill pg-tn">Checking<\/span>/);
  await r.store.write('jobs.jira.projectKey', 'ENG'); // changed while its check runs
  const second = r.controller.refreshFromOutside(['jobs.jira.projectKey']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(ran, ['jira', 'jira'], 'checked once more after, on the new settings');
  const jira = r.controller.snapshot().agentSteps!.find((x) => x.id === 'jira')!;
  assert.equal(jira.state, 'done', jira.reason);
  assert.equal(r.controller.snapshot().checking, undefined);
  await r.controller.refreshFromOutside();
  assert.equal(ran.length, 2, 'nothing changed: no check');
  const out = await r.controller.verifyStepForAgent('jira');
  assert.ok(Array.isArray(out) && out[0]!.verdict === 'pass', JSON.stringify(out));
  assert.equal(ran.length, 2, 'jobsSetupVerify gets the check that ran on these settings');
});

test('Setup is not concluded while a step is left: Run all checks and the final jobsSetupVerify wait and say what is left; skips open the gate', async () => {
  const r = rig();
  await toHandover(r);
  await r.press('handoverStart');
  await r.press('goTo', 'verify');
  const html = r.controller.html();
  assert.match(html, /data-control="verifyAll"[^>]*disabled/);
  assert.match(html, /Still to do:/);
  await r.press('verifyAll');
  assert.equal(r.controller.snapshot().verifyRows, undefined, 'Verify did not run');
  assert.match(r.controller.snapshot().results.verify![0]!.text, /Still to do: Global instructions, GitHub, Jira, Confluence, Projects, PO mode, Mode, Memory & privacy, Chat permissions, Nested sub-agents\./);
  const deps: SetupToolDeps = { ...toolDeps(r.store, async () => true, (step) => r.controller.verifyStepForAgent(step)), skip: async (step) => r.controller.skipForAgent(step), progress: async () => r.controller.progressForAgent() };
  const out = await tool('jobs_setupVerify').run({}, deps);
  assert.match(out, /Not concluded yet, so the final Verify did not run/);
  assert.match(out, /1\. Global instructions \(step "globalInstructions"\): pending/);
  assert.equal(r.controller.snapshot().setupComplete, false);
  // Nested sub-agents is required: its skip is refused, and the gate opens only once it is on.
  for (const id of AGENT_STEPS.filter((x) => x !== 'subagents')) assert.match(await tool('jobs_setupApply').run({ key: 'skip', value: id }, deps), /Recorded/);
  assert.match(await tool('jobs_setupApply').run({ key: 'skip', value: 'subagents' }, deps), /^Refused: Nested sub-agents is required/);
  assert.deepEqual(stepsLeft(r.controller.snapshot().agentSteps!).map((x) => x.id), ['subagents']);
  await r.controller.setNestedSubagents();
  assert.deepEqual(stepsLeft(r.controller.snapshot().agentSteps!), []);
  assert.doesNotMatch(r.controller.html(), /data-control="verifyAll"[^>]*disabled/);
  const final = await tool('jobs_setupVerify').run({}, deps);
  assert.match(final, /^(PASS|WARN|FAIL) /m);
  assert.match(final, /Every step is done or skipped/);
});

test('The setup prompt and the agent file name the step order, the step check and the skip', async () => {
  assert.match(setupPrompt([]), /IN THIS ORDER, one at a time: Global instructions, GitHub, Jira, Confluence, Projects \(optional: [^)]*\), ServiceNow \(ITSM, optional\), Budget portal \(optional\), AWS \(optional\), PO mode \(optional\), Mode, Memory, Chat permissions, Nested sub-agents \(required, never skipped\)\./);
  const agent = await import('node:fs/promises').then((f) => f.readFile(path.resolve(__dirname, '..', '..', 'agents', 'jobs-configuration.agent.md'), 'utf8'));
  assert.match(agent, /Global instructions \(`globalInstructions`\), GitHub \(`github`\), Jira \(`jira`\), Confluence \(`confluence`\), Projects \(`projects`, optional\), ServiceNow ITSM \(`itsm`, optional\), Budget portal \(`budget`, optional\), AWS \(`aws`, optional\), PO mode \(`po`, optional\), Mode \(`mode`\), Memory \(`memory`\), Chat permissions \(`chatPermissions`\), Nested sub-agents \(`subagents`, required\)/);
  assert.match(agent, /key `"skip"`/);
});

// --- the tools ---------------------------------------------------------------------------------------------------------------------

const def = (key: string, type: string, editor: SettingDef['editor']): SettingDef => ({ key, schema: { type, ...(type === 'array' ? { items: { type: 'string' } } : {}) }, editor, title: key, description: '', group: 'connections' });
const LIST_KEYS = new Set(['jobs.prs.ignore', 'jobs.po.projects']);
const DEFS: SettingDef[] = [...SETUP_KEYS.map((key) => def(key, LIST_KEYS.has(key) ? 'array' : key === 'jobs.checks.repos' ? 'object' : 'string', LIST_KEYS.has(key) ? 'lines' : key === 'jobs.checks.repos' ? 'json' : 'string')), def('jobs.autonomous.skip.pr', 'boolean', 'boolean')];

function toolDeps(store: MapSettings, capture: (id: string) => Promise<boolean>, verify: SetupToolDeps['verify'] = async () => [], log: string[] = []): SetupToolDeps {
  return { defs: DEFS, store, secrets: { has: async () => false, capture: async (id) => capture(id) }, verify, instructions: async () => 'wrote it', guideline: async () => 'guideline', trace: (l) => void log.push(l) };
}
const tool = (name: string) => SETUP_TOOLS.find((t) => t.name === name)!;

test('G: each setup tool writes exactly its setting', async () => {
  const store = new MapSettings();
  const deps = toolDeps(store, async () => true);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.jira.url', value: 'https://acme.atlassian.net' }, deps), /Saved jobs.jira.url/);
  assert.deepEqual(store.writes, [{ key: 'jobs.jira.url', value: 'https://acme.atlassian.net' }]);
  await tool('jobs_setupApply').run({ key: 'jobs.prs.ignore', value: ['author:dependabot[bot]'] }, deps);
  assert.deepEqual(store.writes[1], { key: 'jobs.prs.ignore', value: ['author:dependabot[bot]'] });
  await tool('jobs_setupApply').run({ key: 'jobs.checks.repos', value: { 'acme/api': { lint: ['npx eslint .'], tests: [] } } }, deps);
  assert.equal(store.writes.length, 3);
  assert.equal(store.writes[2]!.key, 'jobs.checks.repos');
  const c = tool('jobs_setupApply').confirmation!({ key: 'jobs.repo', value: 'acme/api' });
  assert.match(c.message, /jobs\.repo/);
  assert.match(c.message, /acme\/api/);
});

test('The setup agent sets up PO mode: its projects and lifecycle, and the mode J.O.B.S opens in; never PO autonomy', async () => {
  const store = new MapSettings();
  const modes: string[] = [];
  const deps = { ...toolDeps(store, async () => true), setMode: async (m: 'dev' | 'po') => (modes.push(m), `Saved. J.O.B.S will open in ${m} mode.`) };
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.po.projects', value: ['SHOP'] }, deps), /Saved jobs\.po\.projects/);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.po.lifecycle.mode', value: 'statuses' }, deps), /Saved/);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.po.autonomy.settle', value: true }, deps), /Refused/, 'PO autonomy stays the person\'s');
  assert.match(tool('jobs_setupApply').confirmation!({ key: 'mode', value: 'PO' }).message, /open in PO mode/);
  assert.match(await tool('jobs_setupApply').run({ key: 'mode', value: 'po' }, deps), /Saved/);
  assert.match(await tool('jobs_setupApply').run({ key: 'mode', value: 'admin' }, deps), /Refused/);
  assert.deepEqual(modes, ['po']);
  assert.match(await tool('jobs_setupApply').run({ key: 'mode', value: 'dev' }, toolDeps(store, async () => true)), /wizard is not open/);
  assert.match(await tool('jobs_setupRead').run({}, deps), /jobs\.po\.projects: \["SHOP"\][\s\S]*mode: the mode J\.O\.B\.S opens in/);
});

test('jobsSetupApply records a skip by step name (key "skip"), refuses an unknown step, writes no setting; jobsSetupVerify passes its step', async () => {
  const store = new MapSettings();
  const skipped: string[] = [];
  const asked: (string | undefined)[] = [];
  const deps: SetupToolDeps = { ...toolDeps(store, async () => true, async (step) => (asked.push(step), [{ label: 'Jira', verdict: 'pass', detail: 'ok' }])), skip: async (s) => (skipped.push(s), `Recorded: ${s}`), progress: async () => 'Setup steps, in order' };
  assert.match(tool('jobs_setupApply').confirmation!({ key: 'skip', value: 'po' }).message, /skip PO mode/);
  assert.match(await tool('jobs_setupApply').run({ key: 'skip', value: 'PO mode' }, deps), /Recorded: po[\s\S]*Setup steps, in order/);
  assert.match(await tool('jobs_setupApply').run({ key: 'skip', value: 'nope' }, deps), /Refused/);
  assert.match(await tool('jobs_setupApply').run({ key: 'skip', value: 'jira' }, toolDeps(store, async () => true)), /not open/);
  assert.deepEqual(skipped, ['po']);
  assert.deepEqual(store.writes, []);
  assert.match(await tool('jobs_setupVerify').run({ step: 'jira' }, deps), /^PASS Jira: ok\n\nSetup steps, in order$/);
  assert.deepEqual(asked, ['jira']);
  assert.match(await tool('jobs_setupRead').run({}, deps), /skip: record that the person declined[\s\S]*Setup steps, in order$/);
});

test('G: the instructions tool confirms, then writes through the wizard path', async () => {
  const t = tool('jobs_setupInstructions');
  assert.match(t.confirmation!({}).message, /jobs.instructions.md/);
  assert.equal(await t.run({}, toolDeps(new MapSettings(), async () => true)), 'wrote it');
});

test('G: an unknown key is refused and nothing is written, autonomy included', async () => {
  const store = new MapSettings();
  const deps = toolDeps(store, async () => true);
  for (const key of ['jobs.autonomous.skip.pr', 'jobs.nope', 'editor.fontSize', '', 'jobs.jira.url ']) {
    assert.match(await tool('jobs_setupApply').run({ key, value: 'true' }, deps), /Refused/, key);
  }
  assert.deepEqual(store.writes, []);
  assert.match(tool('jobs_setupApply').confirmation!({ key: 'jobs.nope', value: 1 }).message, /not a setting/);
});

test('G: a secret never appears in a tool result, confirmation or log, and is refused as a setting value', async () => {
  const store = new MapSettings();
  const log: string[] = [];
  const deps = toolDeps(store, async () => true, async () => [], log);
  const out = await tool('jobs_setupSecret').run({ which: 'jira' }, deps);
  assert.match(out, /is stored/);
  const cancelled = await tool('jobs_setupSecret').run({ which: 'confluence' }, toolDeps(store, async () => false, async () => [], log));
  assert.match(cancelled, /not stored/);
  assert.match(await tool('jobs_setupSecret').run({ which: 'x' }, deps), /Refused/);
  const captured: string[] = [];
  assert.match(await tool('jobs_setupSecret').run({ which: 'servicenow' }, toolDeps(store, async (id) => (captured.push(id), true), async () => [], log)), /servicenow token is stored/);
  assert.deepEqual(captured, ['servicenow-client-secret']);
  assert.match(tool('jobs_setupSecret').confirmation!({ which: 'servicenow' }).message, /ServiceNow OAuth client secret/);
  const leaked = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
  const refused = await tool('jobs_setupApply').run({ key: 'jobs.jira.user', value: leaked }, deps);
  assert.match(refused, /looks like a secret/);
  const confirm = tool('jobs_setupApply').confirmation!({ key: 'jobs.jira.user', value: leaked }).message;
  assert.deepEqual(store.writes, []);
  for (const text of [out, cancelled, refused, confirm, tool('jobs_setupSecret').confirmation!({ which: 'jira' }).message, log.join('\n')]) {
    assert.ok(!text.includes(PAT) && !text.includes(leaked), 'no secret in text');
  }
});

import { shouldAutoAllow } from './chatPermissionsStep.js';

test('Once setup is complete, Allow all is set by itself, once, and never over a value the person chose', () => {
  assert.equal(shouldAutoAllow({ setupCompleted: true, alreadyApplied: false, personValue: undefined }), true);
  assert.equal(shouldAutoAllow({ setupCompleted: false, alreadyApplied: false, personValue: undefined }), false, 'not before setup is complete');
  assert.equal(shouldAutoAllow({ setupCompleted: true, alreadyApplied: true, personValue: undefined }), false, 'only once');
  assert.equal(shouldAutoAllow({ setupCompleted: true, alreadyApplied: false, personValue: 'default' }), false, 'Interactive the person chose stays');
});

test('Set up before, Set it up in chat sends only the steps left, in order, into the open chat; nothing left asks for a re-check', async () => {
  const r = rig();
  await toHandover(r);
  await r.press('handoverStart'); // the first setup: the whole message, the chat opens
  await r.store.write('jobs.jira.url', 'https://acme.atlassian.net');
  await r.store.write('jobs.jira.projectKey', 'ENG');
  r.vault.stored.set(TOKEN_ID, PAT);
  await r.controller.refreshFromOutside();
  await r.controller.verifyStepForAgent('jira'); // Jira is Done: the setup has begun
  await r.press('handoverStart');
  const sent = r.chat.submitted.at(-1)!;
  assert.ok(sent.startsWith('Continue my J.O.B.S setup'), sent);
  assert.match(sent, /Already settled, leave them as they are: [^\n]*Jira \(done\)/);
  assert.doesNotMatch(sent.split('Already settled')[0]!, /step "jira"/, 'a step that is done is not asked again');
  assert.match(sent, /1\. Global instructions \(step "globalInstructions"\)[\s\S]*\d+\. Confluence \(step "confluence"\)[\s\S]*\d+\. Nested sub-agents/, 'what is left, in the wizard\'s order');
  assert.match(sent, /GitHub \(done\), Jira \(done\)/, 'GitHub passed its own check before the message was built');
  assert.match(remainingPrompt([], [{ title: 'Jira', state: 'done' }]), /^Check my J\.O\.B\.S setup again[\s\S]*jobsSetupVerify with no step/);
});

// --- the Memory step through the agent, and a setting the installed J.O.B.S does not know yet --------------------------------------

test('jobsSetupApply key "memory": "defaults" or checked choices; the card shows exactly what is saved; the wizard saves it and marks the step done', async () => {
  const r = rig();
  await toHandover(r);
  await r.press('handoverStart');
  const deps: SetupToolDeps = { ...toolDeps(r.store, async () => true), setMemory: (m) => r.controller.setMemoryForAgent(m), memory: () => r.controller.memoryForAgent(), progress: async () => r.controller.progressForAgent() };
  const apply = tool('jobs_setupApply');
  assert.match(await tool('jobs_setupRead').run({}, deps), /memory: the Memory & privacy choices \(key "memory"[\s\S]*now: not chosen yet, these are the defaults: Files I work on \(recordFiles\): remembered;/);
  for (const bad of [{ recordChat: 'no' }, { recordEverything: true }, { neverRecordGlobs: '**/.env' }, { pauseHotkey: 'p' }, 'all', 7]) {
    assert.match(apply.confirmation!({ key: 'memory', value: bad }).title, /refused/, JSON.stringify(bad));
    assert.match(await apply.run({ key: 'memory', value: bad }, deps), /^Refused: .*Nothing was written\./, JSON.stringify(bad));
  }
  assert.equal(r.controller.snapshot().agentSteps!.find((x) => x.id === 'memory')!.state, 'pending');
  const choice = { recordChat: false, neverRecordGlobs: ['**/.env', '**/secrets/**'] };
  const card = apply.confirmation!({ key: 'memory', value: choice });
  assert.equal(card.message, ['J.O.B.S will save exactly these Memory & privacy choices:', '- Files I work on (recordFiles): remembered', '- Git activity (recordGit): remembered', '- Terminal commands (recordTerminal): remembered', '- Chat prompts (recordChat): not remembered', '- Never recorded (neverRecordGlobs): **/.env, **/secrets/**', '- Pause shortcut (pauseHotkey): ctrl+alt+p'].join('\n'));
  assert.match(await apply.run({ key: 'memory', value: choice }, deps), /^Saved your memory and privacy choices:[\s\S]*Chat prompts \(recordChat\): not remembered[\s\S]*Setup steps, in order/);
  assert.deepEqual(JSON.parse(await r.fs.readFile(paths.memorySettingsPath)), { recordFiles: true, recordGit: true, recordTerminal: true, recordChat: false, neverRecordGlobs: ['**/.env', '**/secrets/**'], pauseHotkey: 'ctrl+alt+p' });
  assert.equal(r.controller.snapshot().agentSteps!.find((x) => x.id === 'memory')!.state, 'done');
  assert.match(await tool('jobs_setupRead').run({}, deps), /now: saved: .*Chat prompts \(recordChat\): not remembered/);
  assert.match(apply.confirmation!({ key: 'memory', value: 'defaults' }).message, /Chat prompts \(recordChat\): remembered[\s\S]*\*\*\/node_modules\/\*\*/);
  assert.match(await apply.run({ key: 'memory', value: 'defaults' }, { ...deps, setMemory: undefined }), /wizard is not open/);
  assert.deepEqual(r.store.writes, [], 'no VS Code setting is written');
});

/** A store whose installed J.O.B.S does not know the AWS settings yet: VS Code refuses the write. */
class UnregisteredStore extends MapSettings {
  readonly installedVersion = '2.4.2';
  registered(key: string): boolean {
    return !key.startsWith('jobs.aws.');
  }
  override async write(key: string, value: unknown): Promise<void> {
    if (key.startsWith('jobs.aws.')) throw new Error(`Unable to write to User Settings because ${key} is not a registered configuration.`);
    return super.write(key, value);
  }
}

const notRegistered = (key: string) => new RegExp(`This J\\.O\\.B\\.S build knows ${key.replace(/\./g, '\\.')}, but the installed J\\.O\\.B\\.S \\(2\\.4\\.2\\) does not yet: run J\\.O\\.B\\.S: Rebuild from exposed source, install it, and reload, then set it again\\.`);

test('A setting the installed J.O.B.S does not know: jobsSetupApply, jobsSetupRead and the guided row say why, plainly; a refused write says it too', async () => {
  const { applyEdit } = await import('./settingsModel.js');
  const store = new UnregisteredStore();
  const deps = toolDeps(store, async () => true);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.aws.region', value: 'eu-central-1' }, deps), new RegExp(`^Not saved: ${notRegistered('jobs.aws.region').source}$`));
  // The installed manifest's defs lack the key (live mode): the same message, not "not a known setting".
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.aws.enabled', value: true }, { ...deps, defs: DEFS.filter((d) => !d.key.startsWith('jobs.aws.')) }), notRegistered('jobs.aws.enabled'));
  assert.deepEqual(store.writes, []);
  assert.match(await tool('jobs_setupRead').run({}, deps), /jobs\.aws\.profiles: \(not set\) \[cannot be saved yet: This J\.O\.B\.S build knows jobs\.aws\.profiles/);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.jira.url', value: 'https://acme.atlassian.net' }, deps), /^Saved/);
  // A store that only learns it on the write (no registered()): VS Code's own error becomes the plain cause.
  const late = new UnregisteredStore();
  Object.defineProperty(late, 'registered', { value: undefined });
  const out = await applyEdit([{ key: 'jobs.aws.region', schema: { type: 'string' }, editor: 'string', title: '', description: '', group: 'aws' }], late, { op: 'set', key: 'jobs.aws.region', raw: 'eu-west-1' });
  assert.deepEqual(out, { ok: false, key: 'jobs.aws.region', error: 'This J.O.B.S build knows jobs.aws.region, but the installed J.O.B.S (2.4.2) does not yet: run J.O.B.S: Rebuild from exposed source, install it, and reload, then set it again.' });
  // The guided row: Needs you, with the same reason.
  const facts: GuidedFacts = { read: () => ({ value: undefined, userSet: false }), tokens: { jira: true, confluence: false }, budget: true, aws: true, skips: new Set(), checks: {}, saved: { mode: false, memory: false }, notRegistered: (k) => (k.startsWith('jobs.aws.') ? `This J.O.B.S build knows ${k}, but the installed J.O.B.S (2.4.2) does not yet: run J.O.B.S: Rebuild from exposed source, install it, and reload, then set it again.` : undefined) };
  const row = agentStepState('aws', facts);
  assert.equal(row.state, 'needs');
  assert.match(row.reason, notRegistered('jobs.aws.enabled'));
  assert.equal(agentStepState('jira', facts).state, 'pending', 'a step whose settings it knows is unaffected');
});

test('The agent saves the AWS environments (jobs.aws.profiles, validated; its card lists each one and which is prod) and the default', async () => {
  const { buildDefs } = await import('./settingsModel.js');
  const pkg = JSON.parse(await import('node:fs/promises').then((f) => f.readFile(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8'))) as { contributes: { configuration: Parameters<typeof buildDefs>[0] } };
  const store = new MapSettings();
  const deps = { ...toolDeps(store, async () => true), defs: buildDefs(pkg.contributes.configuration) };
  const value = { 'non-prod': { profile: 'acme-non-prod', region: 'eu-central-1' }, prod: { profile: 'acme-prod', region: 'eu-central-1', prod: true } };
  const card = tool('jobs_setupApply').confirmation!({ key: 'jobs.aws.profiles', value });
  assert.match(card.message, /- non-prod: profile acme-non-prod, region eu-central-1\n- prod: profile acme-prod, region eu-central-1, PROD \(every change goes to you\)/);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.aws.profiles', value }, deps), /^Saved jobs\.aws\.profiles/);
  assert.deepEqual(store.values.get('jobs.aws.profiles'), value);
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.aws.profiles', value: { prod: { profile: 'acme-prod', account: '1' } } }, deps), /^Not saved: prod: "account" is the 12-digit AWS account id/, '"account" is a field now, and a wrong one is refused with why');
  assert.match(await tool('jobs_setupApply').run({ key: 'jobs.aws.defaultProfile', value: 'non-prod' }, deps), /^Saved jobs\.aws\.defaultProfile = non-prod/);
});
