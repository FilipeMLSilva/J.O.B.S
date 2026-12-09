// Wizard UI tests. M1: every step renders in every state, no raw JSON anywhere,
// both themes in the C7 harness, every engine method has a control. M2: the access
// token never reaches a webview message, and nothing is written without the
// explicit confirm message.

import '../testEnv.js'; // J19: no tracker token from the shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { STEP_IDS } from './types.js';
import { WizardEngine, type SetupHostPorts, type WizardPaths, type WizardPorts } from './engine.js';
import { FakeConfluence } from '../confluence/fakeConfluence.js';
import { BUDGET_QUESTION, BUDGET_SETTINGS, type BudgetWizardPort } from './budgetStep.js';
import { AWS_QUESTION, AWS_SETTINGS, awsMappingFrom, awsRowsFor, type AwsWizardPort } from './awsStep.js';
import type { AwsDetect, AwsIdentity } from '../aws/cli.js';
import { FakeCommandRunner, FakeCopilotPort, FakeFsPort, FakeInstructionsConfigPort, FakeProbePromptPort, FakeSecretVault, FakeSetupHost, fixedCopilotChatDetector, fakeJiraFor, gitResponder, type FakeCommandResponder } from './fakePorts.js';
import { buildWizardHtml } from './webviewHtml.js';
import { renderWizardBody } from './wizardRender.js';
import { readSchemas, type SettingsStore } from './settingsModel.js';
import { readFileSync } from 'node:fs';
import { JIRA_PROJECT_KEY_SETTING, storedProjectKey, CONTROLS, buildWizardView, type WizardSnapshot } from './wizardModel.js';
import { wizardFixture, wizardFixtureView, type WizardFixtureName } from './wizardFixtures.js';
import { WizardController, TOKEN_ID, type WizardHost } from './wizardController.js';
import { deduceMapping, formatMapping, ITSM_SETTINGS, parseMapping, type ItsmTestRead, type ItsmWizardPort } from './itsmStep.js';
import { SETUP_KEYS, SETUP_TOOLS, type SetupToolDeps } from '../lmtools/setupTools.js';
import type { PortalDiscoveryReport } from '../budget/portalDiscovery.js';
import { HARNESS_THEMES, HARNESS_UI, harnessPage, harnessViews } from '../ui/harness.js';

const FIXTURES: WizardFixtureName[] = ['fresh', 'partial', 'done', 'failing'];

/** Every fixture with the page on each of the 9 steps. */
function allRenders(): { name: string; html: string; view: ReturnType<typeof buildWizardView>; snap: WizardSnapshot }[] {
  const out = [];
  for (const name of FIXTURES) {
    for (let i = 0; i < STEP_IDS.length; i++) {
      const snap = { ...wizardFixture(name), currentIndex: i };
      const view = buildWizardView(snap);
      out.push({ name: `${name}/${STEP_IDS[i]}`, html: renderWizardBody(view), view, snap });
    }
  }
  return out;
}

test('M1: every step renders in every state, in engine order, with one section each', () => {
  for (const r of allRenders()) {
    const ids = [...r.html.matchAll(/<section class="wz-step" id="step-([A-Za-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(ids, [...STEP_IDS], r.name);
    assert.equal((r.html.match(/aria-current="step"/g) ?? []).length, 1, `${r.name}: one current step`);
    assert.equal((r.html.match(/class="pg-panel wz-open[^"]*" hidden>/g) ?? []).length, STEP_IDS.length - 1, `${r.name}: only the current step is shown`); // The other steps are a row; their body is in the page, hidden
    for (const label of ['Done', 'Now', 'Needs you', 'Skipped', 'Later']) void label;
  }
});

// ON PURPOSE: the rail became the design's progress segments under the header (one per step, same states).
test('M1: the progress segments show done, current, needs-you and skipped', () => {
  const seen = new Set<string>();
  for (const r of allRenders()) for (const m of r.html.matchAll(/class="wz-seg st-([a-z]+)/g)) seen.add(m[1]!);
  for (const s of ['done', 'current', 'needs', 'skipped', 'todo']) assert.ok(seen.has(s), `rail state ${s} appears`);
});

test('M1: a fresh machine says what was found in plain words', () => {
  const html = renderWizardBody(wizardFixtureView('fresh'));
  assert.match(html, /GitHub CLI \(gh\): not found\./);
  assert.match(html, /Copilot Chat: not found\./);
  const signedIn = renderWizardBody(wizardFixtureView('partial'));
  assert.match(signedIn, /Copilot Chat: signed in/);
});

test('M1: the page never contains the state as JSON, JSON-shaped text or internal field names', () => {
  const pages = [
    ...allRenders().map((r) => ({ name: r.name, html: r.html, state: JSON.stringify(r.view) })),
    ...FIXTURES.map((n) => ({ name: `page/${n}`, html: buildWizardHtml(HARNESS_UI, wizardFixtureView(n)), state: JSON.stringify(wizardFixtureView(n)) })),
    { name: 'page/blank', html: buildWizardHtml(), state: '' },
  ];
  for (const p of pages) {
    if (p.state) assert.ok(!p.html.includes(p.state), `${p.name}: contains the JSON of the state`);
    assert.doesNotMatch(p.html, /\{"/, `${p.name}: {" shaped text`);
    assert.doesNotMatch(p.html, /"[A-Za-z_]+"\s*:/, `${p.name}: "key": shaped text`);
    assert.doesNotMatch(p.html, /JSON\.stringify|currentStepId|proofId|stepId|finalContent|lastScan|defaultMode|\[object Object\]/, `${p.name}: internal name or leak`);
  }
});

test('M1: no inline handlers, no remote CSP, no borders, in both themes (C7 harness)', () => {
  const views = harnessViews().filter((v) => v.id.startsWith('wizard'));
  assert.deepEqual(views.map((v) => v.id).sort(), ['wizard', 'wizard-done', 'wizard-fresh', 'wizard-g-hand', 'wizard-g-handover', 'wizard-g-probe', 'wizard-g-scan', 'wizard-g-verify']);
  for (const v of views) {
    for (const theme of HARNESS_THEMES) {
      const page = harnessPage(v, theme);
      assert.doesNotMatch(page, /\son[a-z]+\s*=\s*["']/i, `${v.id}/${theme}: inline handler`);
      const csp = /Content-Security-Policy" content="([^"]*)"/.exec(page)![1]!;
      assert.doesNotMatch(csp, /https?:|\*/, `${v.id}: remote CSP`);
      assert.match(csp, /script-src 'nonce-/);
      const css = [...page.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
      const borders = [...css.matchAll(/(^|[\s;{])(border(?:-(?!radius)[a-z-]+)?)\s*:\s*([^;}]+)/g)].filter((m) => m[3]!.trim() !== '0' && m[3]!.trim() !== 'none');
      assert.deepEqual(borders.map((m) => m[0]), [], `${v.id}/${theme}: border`);
      assert.match(page, /body class="[^"]*vscode-(dark|light)/);
    }
  }
});

test('M1: every engine method has a control, and every control is on a rendered page', () => {
  const internal = new Set(['constructor', 'recordProof', 'resolveTool', 'connectionProofs', 'atlassianTimeouts']);
  const methods = Object.getOwnPropertyNames(WizardEngine.prototype).filter((n) => !internal.has(n) && typeof Object.getOwnPropertyDescriptor(WizardEngine.prototype, n)!.value === 'function');
  assert.ok(methods.length >= 18, `enumerated ${methods.length} methods`);
  const reachable = new Set(CONTROLS.flatMap((c) => c.engine as readonly string[]));
  for (const m of methods) assert.ok(reachable.has(m), `engine.${m}() has a control`);
  for (const m of reachable) assert.ok(methods.includes(m), `a control names engine.${m}() which does not exist`);

  // The writing controls live on the confirm button of a preview, so render a preview on each writing step too.
  const withPreviews = (['setup', 'globalInstructions', 'jira', 'confluence', 'itsm', 'budget', 'aws', 'mode', 'memory'] as const).map((step) => {
    const snap = { ...wizardFixture('fresh'), currentIndex: STEP_IDS.indexOf(step), preview: { id: 'x', step, title: 't', where: '/w', text: 'x', confirmLabel: 'Write' } };
    return renderWizardBody(buildWizardView(snap));
  });
  // Cancel only exists while something is running, so render a busy page too.
  const busyPage = renderWizardBody(buildWizardView({ ...wizardFixture('fresh'), currentIndex: STEP_IDS.indexOf('jira'), busy: { step: 'jira', text: 'Connecting to Jira…' } }));
  // The separate-Confluence-token controls only render once that choice is made (saved and not saved).
  const separate = [false, true].map((saved) =>
    renderWizardBody(buildWizardView({ ...wizardFixture('fresh'), currentIndex: STEP_IDS.indexOf('confluence'), drafts: { ...wizardFixture('fresh').drafts, confluenceToken: 'separate' }, confluenceTokenSaved: saved })),
  );
  // The Budget portal step asks first (Yes / I don't have one); Find my budget and the test read show after a yes, the sign-in and preview under Details.
  const budgetYes = [false, true].map((details) => renderWizardBody(buildWizardView({ ...wizardFixture('fresh'), currentIndex: STEP_IDS.indexOf('budget'), budget: { choice: 'yes', details } }))).join('\n');
  // The AWS step asks first; then it looks for the CLI (Detect again), offers the install page when it is missing, and the sign-in after an expired SSO proof.
  const atAws = (aws: NonNullable<WizardSnapshot['aws']>) => renderWizardBody(buildWizardView({ ...wizardFixture('fresh'), currentIndex: STEP_IDS.indexOf('aws'), aws }));
  const awsPages = [atAws({ choice: 'ask' }), atAws({ choice: 'yes', detected: { installed: false, profiles: [] } }), atAws({ choice: 'yes', detected: { installed: true, version: 'aws-cli/2.17.0', profiles: ['dev'] }, ssoExpired: true })];
  // B2c: Sign out shows once signed in (a session is kept).
  const itsmSigned = renderWizardBody(buildWizardView({ ...wizardFixture('fresh'), currentIndex: STEP_IDS.indexOf('itsm'), itsm: { signedIn: true, groups: [] } }));
  // The guided steps carry the handover, by-hand, back-to-guided and Fix in chat controls.
  const guidedSnap = { ...wizardFixture('failing'), guided: true, handover: { overview: ['x'] }, currentIndex: STEP_IDS.indexOf('setup') };
  const guided = [renderWizardBody(buildWizardView(guidedSnap)), renderWizardBody(buildWizardView({ ...guidedSnap, currentIndex: STEP_IDS.indexOf('verify'), verifyRows: [{ label: 'Jira', tone: 'fail', detail: 'x', fixStep: 'jira' }] })), renderWizardBody(buildWizardView({ ...wizardFixture('fresh'), guided: false })), renderWizardBody(buildWizardView({ ...guidedSnap, guidedOpen: 'chatPermissions' }))]; // The Chat permissions row's two buttons
  const html = [...allRenders().map((r) => r.html), ...withPreviews, ...separate, budgetYes, ...awsPages, itsmSigned, busyPage, ...guided].join('\n');
  for (const c of CONTROLS) assert.match(html, new RegExp(`data-(control|writes)="${c.id}"`), `control ${c.id} is rendered somewhere`);
});

test('M1: every control, field and button is a real focusable element (keyboard)', () => {
  const html = allRenders().map((r) => r.html).join('\n');
  assert.doesNotMatch(html, /<div[^>]*data-control|<span[^>]*data-control|<a [^>]*data-control/, 'controls are buttons or inputs');
  assert.doesNotMatch(html, /tabindex="[1-9]/, 'no positive tabindex: DOM order is tab order');
  const page = buildWizardHtml(HARNESS_UI);
  assert.match(page, /addEventListener\('click'/);
  assert.match(page, /event\.key !== 'Enter'/);
});

test('M1: field validation messages render next to the field', () => {
  const snap = { ...wizardFixture('fresh'), currentIndex: STEP_IDS.indexOf('jira'), errors: { jiraUrl: 'The address must start with https://' } };
  const html = renderWizardBody(buildWizardView(snap));
  assert.match(html, /aria-invalid="true"/);
  assert.match(html, /role="alert">The address must start with https:\/\//);
});

// --- M2 ------------------------------------------------------------------------------

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: Parameters<typeof readSchemas>[0] } };
const PAT = 'pat-SECRET-0123456789';

const paths: WizardPaths = {
  mcpConfigPath: '/store/mcp.json',
  scanInstructionsHintPath: '/store/jobs.instructions.md',
  modeSettingsPath: '/store/mode.json',
  memorySettingsPath: '/store/memory.json',
};

function rig(token: string | null = PAT, ghOk = true, settings?: SettingsStore | null, setup?: SetupHostPorts, git?: FakeCommandResponder, itsm?: ItsmWizardPort, budget?: BudgetWizardPort, aws?: AwsWizardPort) {
  const fs = new FakeFsPort();
  const vault = new FakeSecretVault(token);
  const instructionsConfig = new FakeInstructionsConfigPort();
  instructionsConfig.markActive('/home/user/.vscode/User/prompts');
  const runner = new FakeCommandRunner((command, args) => {
      const gitAnswer = git?.(command, args);
      if (gitAnswer) return gitAnswer;
      if (command === 'gh' && args[0] === '--version') return { code: 0, stdout: 'gh version 2.62.0\n', stderr: '' };
      if (command === 'gh' && args[0] === 'auth') return ghOk ? { code: 0, stdout: '', stderr: 'Logged in' } : { code: 1, stdout: '', stderr: 'not logged in' };
      if (command === 'gh' && args[0] === 'repo') return { code: 0, stdout: 'orders-api\n', stderr: '' };
      return undefined;
  });
  const ports: WizardPorts = {
    runner,
    fs,
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(undefined, { text: 'ok', latencyMs: 500 }),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig,
    jira: fakeJiraFor(),
    confluence: (url) => new FakeConfluence({ url }),
    secrets: vault,
    ...(setup ? { setup } : {}),
  };
  const engine = new WizardEngine(ports, paths);
  const posted: unknown[] = [];
  const opened: string[] = [];
  const terminals: string[] = [];
  let completed = 0;
  const host: WizardHost = {
    post: (m) => void posted.push(m),
    openLink: (u) => void opened.push(u),
    runInTerminal: (_name, command) => void terminals.push(command),
    installCopilotChat: async () => {},
    openSettings: () => void opened.push('settings'),
  };
  // A settings store by default (the Jira and Confluence steps save to it); `null`: a host without one.
  const store = settings === null ? undefined : (settings ?? new MapSettings());
  const controller = new WizardController({ engine, vault, fs, paths, host, ...(store ? { settings: store } : {}), ...(itsm ? { itsm } : {}), ...(budget ? { budget } : {}), ...(aws ? { aws } : {}), onSetupCompleted: () => void completed++ });
  return { fs, vault, engine, controller, posted, opened, terminals, runner, settings: (store ?? new MapSettings()) as MapSettings, completed: () => completed };
}

class MapSettings implements SettingsStore {
  values = new Map<string, unknown>();
  /** Every write, in order (Stage I: nothing is saved before the confirm). */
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

const atlassianValues = { jiraUrl: 'https://acme.atlassian.net', confluenceUrl: 'https://acme.atlassian.net/wiki', projectKey: '' };

/** Saves the Jira and Confluence steps (each a preview, then its confirm). */
async function saveJiraAndConfluence(r: ReturnType<typeof rig>, values: Record<string, unknown> = atlassianValues): Promise<void> {
  await r.controller.handle({ type: 'control', control: 'jiraPreview', values });
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  await r.controller.handle({ type: 'control', control: 'confluencePreview', values });
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
}

test('M2: the token goes through the password box and storage, never through a webview message', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
  assert.equal(r.vault.stored.get(TOKEN_ID), PAT, 'stored in the vault');
  assert.equal(r.vault.prompts.length, 1);
  assert.match(r.controller.html(), /Jira token: saved in VS Code secret storage/);

  await saveJiraAndConfluence(r);
  await r.controller.handle({ type: 'control', control: 'jiraTest', values: {} });
  await r.controller.handle({ type: 'control', control: 'confluenceTest', values: {} });
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });

  assert.ok(r.posted.length > 5);
  assert.ok(!JSON.stringify(r.posted).includes(PAT), 'no posted message contains the token');
  assert.ok(!r.controller.html().includes(PAT));
  assert.ok(!JSON.stringify(r.fs.writes).includes(PAT), 'no file contains the token');
  assert.ok(!JSON.stringify([...r.settings.values]).includes(PAT), 'no setting contains the token');
  assert.equal(r.fs.files.has('/store/mcp.json'), false, 'no connector file is written');
  assert.ok(r.posted.every((m) => (m as { type: string }).type === 'view'));
  // A page message cannot carry the token in either: the page has no field for it.
  assert.doesNotMatch(r.controller.html(), /type="password"/);
});

test('M2: the page learns only saved or not saved; cancelling the box saves nothing', async () => {
  const r = rig(null);
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
  assert.equal(r.vault.stored.size, 0);
  assert.match(r.controller.html(), /No token was entered/);
  assert.match(r.controller.html(), /Jira token: not saved yet/);
});

test('M2: 0 writes without the explicit confirm message', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  // Every writing control, sent as a plain click: previews only.
  for (const control of ['instructionsPreview', 'instructionsWrite', 'jiraPreview', 'jiraWrite', 'confluencePreview', 'confluenceWrite', 'budgetPreview', 'budgetWrite', 'awsPreview', 'awsWrite', 'modePreview', 'modeWrite', 'memoryPreview', 'memoryWrite']) {
    await r.controller.handle({ type: 'control', control, values: { ...atlassianValues, budgetUrl: 'https://portal.example.test', budgetPath: '/api/budget', mode: 'po' } });
  }
  assert.equal(r.fs.writes.length, 0, 'no write from clicks');
  assert.equal(r.settings.writes.length, 0, 'no setting saved from clicks');
  // Wrong or invented preview ids.
  await r.controller.handle({ type: 'confirm', previewId: 'nope' });
  await r.controller.handle({ type: 'confirm', previewId: '' });
  await r.controller.handle({ type: 'confirm' });
  assert.equal(r.fs.writes.length, 0, 'no write from a bogus confirm');
});

test('M2: confirm writes exactly once, only what was previewed, and cancel writes nothing', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'instructionsPreview', values: { preferences: 'Be brief.' } });
  const p = r.controller.snapshot().preview!;
  assert.equal(p.step, 'globalInstructions');
  assert.match(p.where, /jobs\.instructions\.md$/);
  assert.match(p.text ?? '', /Be brief\./);
  assert.equal(r.fs.writes.length, 0);

  await r.controller.handle({ type: 'cancel', previewId: p.id });
  await r.controller.handle({ type: 'confirm', previewId: p.id });
  assert.equal(r.fs.writes.length, 0, 'cancelled preview cannot be confirmed');

  await r.controller.handle({ type: 'control', control: 'instructionsPreview', values: { preferences: 'Be brief.' } });
  const p2 = r.controller.snapshot().preview!;
  await r.controller.handle({ type: 'confirm', previewId: p2.id });
  assert.equal(r.fs.writes.length, 1);
  assert.equal(r.fs.writes[0]!.content, p2.text, 'wrote exactly what the preview showed');
  await r.controller.handle({ type: 'confirm', previewId: p2.id });
  assert.equal(r.fs.writes.length, 1, 'a preview is single use');
});

test('M2: editing a field after the preview cancels the preview, nothing is written', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'modePreview', values: { mode: 'po' } });
  const id = r.controller.snapshot().preview!.id;
  await r.controller.handle({ type: 'draft', values: { mode: 'dev' }, validate: false });
  await r.controller.handle({ type: 'confirm', previewId: id });
  assert.equal(r.fs.writes.length, 0);
  assert.match(r.controller.html(), /nothing was written|Nothing was written/i);
});

test('M2: bad Jira input shows a message next to the field and previews nothing', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  for (const bad of ['acme.atlassian.net', 'http://acme.atlassian.net', 'https://user:pw@acme.atlassian.net']) {
    await r.controller.handle({ type: 'control', control: 'jiraPreview', values: { ...atlassianValues, jiraUrl: bad } });
    assert.equal(r.controller.snapshot().preview, undefined, bad);
    assert.ok(r.controller.snapshot().errors.jiraUrl, bad);
  }
  await r.controller.handle({ type: 'control', control: 'jiraPreview', values: { ...atlassianValues, projectKey: 'abc' } });
  assert.ok(r.controller.snapshot().errors.projectKey);
  assert.equal(r.fs.writes.length, 0);
});

test('M2: the Jira preview lists the settings in words; no token, no connector, no uv', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'jiraPreview', values: atlassianValues });
  const html = r.controller.html();
  assert.match(html, /Review before writing/);
  assert.match(html, /jobs\.jira\.url/);
  assert.doesNotMatch(html, /uvx|mcp-atlassian|\$\{input:/);
  assert.doesNotMatch(html, /\{"/);
});

test('M2: Verify passes end to end, marks setup complete once, and shows one row per check', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
  await r.controller.handle({ type: 'control', control: 'instructionsPreview', values: {} });
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  await saveJiraAndConfluence(r);
  r.settings.values.set('chat.subagents.allowInvocationsFromSubagents', true); // ON PURPOSE: required, so Verify checks it too
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  const rows = r.controller.snapshot().verifyRows!;
  assert.deepEqual(rows.map((x) => x.label), ['Copilot', 'Global instructions', 'GitHub', 'Jira', 'Confluence', 'Nested sub-agents']);
  assert.ok(rows.every((x) => x.tone === 'pass'), JSON.stringify(rows));
  assert.equal(r.completed(), 1);
  assert.equal(r.controller.snapshot().setupComplete, true);
});

// "a sub-agent can't hand off again unless turned on in VS Code: make it part of setup and a requirement".
test('Nested sub-agents: Verify fails while chat.subagents.allowInvocationsFromSubagents is off; Turn it on writes true at user scope and the row passes', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
  await r.controller.handle({ type: 'control', control: 'instructionsPreview', values: {} });
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  await saveJiraAndConfluence(r);
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  const row = () => r.controller.snapshot().verifyRows!.find((x) => x.label === 'Nested sub-agents')!;
  assert.equal(row().tone, 'fail');
  assert.match(row().detail, /required, but it is off \(VS Code's default\)[\s\S]*Dev to Planner to Researcher/);
  assert.equal(r.completed(), 0, 'setup is not complete while it is off');
  assert.match(r.controller.html(), /data-control="subagentsOn"[^>]*>Turn it on</);
  await r.controller.handle({ type: 'control', control: 'subagentsOn', values: {} });
  assert.deepEqual(r.settings.writes.at(-1), { key: 'chat.subagents.allowInvocationsFromSubagents', value: true });
  assert.equal(row().tone, 'pass');
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  assert.equal(r.completed(), 1);
});

test('M2: a failing check fails Verify, points to its step, and does not complete setup', async () => {
  const r = rig(PAT, false);
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'skip', values: {} }); // moves on from scan; scan is not skippable
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  const rows = r.controller.snapshot().verifyRows!;
  const gh = rows.find((x) => x.label === 'GitHub')!;
  assert.equal(gh.tone, 'fail');
  assert.equal(gh.fixStep, 'github');
  assert.equal(r.completed(), 0);
  assert.match(r.controller.html(), /Go to GitHub/);
});

test('M2: skipping marks the step skipped, and Verify does not count it as passed', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  const at = STEP_IDS.indexOf('jira');
  r.engine.goTo(at);
  await r.controller.handle({ type: 'control', control: 'skip', values: {} });
  assert.equal(r.controller.view().steps[at]!.status, 'skipped');
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  const rows = r.controller.snapshot().verifyRows!;
  assert.ok(rows.some((x) => x.label === 'Jira' && x.tone === 'warn'));
});

test('M2: host controls open links and settings, and Verify links to Settings', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'githubInstall', values: {} });
  await r.controller.handle({ type: 'control', control: 'openSettings', values: {} });
  assert.deepEqual(r.opened, ['https://cli.github.com/', 'settings']);
  assert.match(renderWizardBody(wizardFixtureView('done')), /data-control="openSettings"/);
});

test('F3: the Jira project key is kept as a jobs.jira.projectKey setting, shown on the settings page, and pre-fills the next wizard', async () => {
  const store = new MapSettings();
  const r = rig(PAT, true, store);
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'jiraPreview', values: { ...atlassianValues, projectKey: 'ABC' } });
  assert.equal(store.values.has(JIRA_PROJECT_KEY_SETTING), false, 'nothing is saved before the confirm');
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(store.values.get(JIRA_PROJECT_KEY_SETTING), 'ABC');
  // A new session reads it back as the draft.
  const next = rig(PAT, true, store);
  assert.equal(next.controller.snapshot().drafts.projectKey, 'ABC');
  // An empty key leaves the saved one alone.
  await r.controller.handle({ type: 'control', control: 'jiraPreview', values: { ...atlassianValues, projectKey: '' } });
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(store.values.get(JIRA_PROJECT_KEY_SETTING), 'ABC');
  // The setting is declared with a title and description, so the settings page lists it.
  const schema = readSchemas(pkg.contributes.configuration)[JIRA_PROJECT_KEY_SETTING];
  assert.ok(schema?.title && (schema.markdownDescription || schema.description));
  assert.equal(storedProjectKey(' abc '), 'ABC');
  assert.equal(storedProjectKey('not a key'), '');
  assert.equal(storedProjectKey(undefined), '');
});

// --- Stage I: the Setup proposal step (items 38-42) -----------------------------------------------------------------------

const DEPENDABOT = 'author:dependabot[bot] || branch:dependabot/*';

function setupRig(over: { settings?: boolean; host?: (h: FakeSetupHost) => void; dependabot?: boolean } = {}) {
  const host = new FakeSetupHost();
  host.envVars.JOBS_JIRA_URL = 'https://jira.example.test';
  over.host?.(host);
  const store = new MapSettings();
  const git = gitResponder({ remote: 'origin\thttps://github.com/acme/widget-api.git (fetch)\n', log: 'ABC-12 retry the call\nABC-13 log it\nABC-14 more' });
  const r = rig(PAT, true, over.settings === false ? null : store, host, git);
  if (over.dependabot !== false) r.fs.seed('/work/orders-api/.github/dependabot.yml', 'version: 2');
  const looks = (): number => r.runner.calls.filter((c) => c.command === 'git' && c.args[0] === 'remote').length;
  const press = (control: string, arg?: string, values: Record<string, unknown> = {}) => r.controller.handle({ type: 'control', control, values, ...(arg !== undefined ? { arg } : {}) });
  const toSetup = async (): Promise<void> => {
    await r.controller.handle({ type: 'ready' });
    await press('next');
    await press('next');
  };
  return { ...r, host, store, looks, press, toSetup };
}

const stepNow = (r: { engine: WizardEngine }): string => r.engine.currentStepId;

test('I38: reaching the step by next inspects exactly once, and a second arrival does not', async () => {
  const r = setupRig();
  await r.toSetup();
  assert.equal(stepNow(r), 'setup');
  assert.equal(r.looks(), 1);
  await r.press('next');
  await r.press('back');
  assert.equal(stepNow(r), 'setup');
  await r.press('goTo', '2');
  assert.equal(r.looks(), 1, 'coming back does not look again');
  assert.equal(r.store.writes.length, 0);
});

test('I38: goTo and skip also inspect once on arrival; Skip on setup does not inspect again and moves on', async () => {
  const a = setupRig();
  await a.controller.handle({ type: 'ready' });
  await a.press('goTo', '2');
  assert.equal(stepNow(a), 'setup');
  assert.equal(a.looks(), 1);

  const b = setupRig();
  await b.controller.handle({ type: 'ready' });
  await b.press('next'); // copilot
  await b.press('skip'); // skipping copilot lands on setup
  assert.equal(stepNow(b), 'setup');
  assert.equal(b.looks(), 1);
  await b.press('skip'); // skipping setup
  assert.equal(stepNow(b), 'globalInstructions');
  assert.equal(b.looks(), 1, 'Skip on setup inspects nothing');
  await b.press('goTo', '2');
  assert.equal(b.looks(), 1, 'a skipped step is not looked at on return');
});

test('I38: jumping past the step never inspects', async () => {
  const r = setupRig();
  await r.controller.handle({ type: 'ready' });
  await r.press('goTo', '3');
  assert.equal(r.looks(), 0);
});

test('I39: nothing is saved by the inspection or the preview; the confirm writes exactly planWrites; a second confirm writes nothing', async () => {
  const r = setupRig();
  await r.toSetup();
  assert.equal(r.store.writes.length, 0, 'after the inspection');
  await r.press('setupPreview');
  const preview = r.controller.snapshot().preview!;
  assert.equal(preview.step, 'setup');
  assert.equal(preview.confirmLabel, 'Apply this setup');
  assert.equal(r.store.writes.length, 0, 'after the preview');
  await r.controller.handle({ type: 'confirm', previewId: preview.id });
  assert.deepEqual(r.store.writes.map((w) => [w.key, w.value]), [
    ['jobs.repo', 'acme/widget-api'],
    ['jobs.jira.url', 'https://jira.example.test'],
    ['jobs.jira.projectKey', 'ABC'],
    ['jobs.prs.ignore', [DEPENDABOT]],
  ]);
  assert.ok(r.controller.snapshot().finished.includes('setup'));
  await r.controller.handle({ type: 'confirm', previewId: preview.id });
  assert.equal(r.store.writes.length, 4, 'the same confirm again writes nothing');
  assert.equal(r.controller.snapshot().preview, undefined);
});

test('I39: the setupWrite control only opens the preview; it never writes from a click', async () => {
  const r = setupRig();
  await r.toSetup();
  await r.press('setupWrite');
  assert.equal(r.store.writes.length, 0);
  assert.ok(r.controller.snapshot().preview);
});

test('I39: toggling setupIgnore after the preview drops the preview, and the next one has no ignore write', async () => {
  const r = setupRig();
  await r.toSetup();
  await r.press('setupPreview');
  const first = r.controller.snapshot().preview!;
  assert.ok(first.rows!.some((row) => row.label === 'Hide pull requests'));
  await r.controller.handle({ type: 'draft', values: { setupIgnore: false } });
  assert.equal(r.controller.snapshot().preview, undefined, 'the stale preview is dropped, not rewritten');
  await r.controller.handle({ type: 'confirm', previewId: first.id });
  assert.equal(r.store.writes.length, 0, 'confirming the dropped preview writes nothing');
  await r.press('setupPreview');
  const second = r.controller.snapshot().preview!;
  assert.ok(!second.rows!.some((row) => row.label === 'Hide pull requests'));
  await r.controller.handle({ type: 'confirm', previewId: second.id });
  assert.deepEqual(r.store.writes.map((w) => w.key), ['jobs.repo', 'jobs.jira.url', 'jobs.jira.projectKey']);
});

test('I40: with everything already set the preview finishes the step as already set and opens no preview', async () => {
  const r = setupRig({
    host: (h) => {
      h.values.set('repo', 'acme/widget-api');
      h.values.set('jira.url', 'https://jira.example.test');
      h.values.set('jira.projectKey', 'ABC');
      h.values.set('prs.ignore', [DEPENDABOT]);
    },
  });
  await r.toSetup();
  await r.press('setupPreview');
  const snap = r.controller.snapshot();
  assert.equal(snap.preview, undefined);
  assert.ok(snap.finished.includes('setup'));
  assert.match(snap.results.setup!.map((x) => x.text).join(' '), /already set/);
  assert.equal(r.store.writes.length, 0);
});

test('I40: without a settings store the preview fails with a fail line and nothing is saved', async () => {
  const r = setupRig({ settings: false });
  await r.toSetup();
  await r.press('setupPreview');
  const snap = r.controller.snapshot();
  assert.equal(snap.preview, undefined);
  assert.equal(snap.results.setup![0]!.tone, 'fail');
  assert.match(snap.results.setup![0]!.text, /settings could not be reached/);
  assert.ok(!snap.finished.includes('setup'));
});

test('I40: the preview before the machine was looked at fails the same way', async () => {
  const r = setupRig();
  await r.controller.handle({ type: 'ready' });
  await r.press('setupPreview');
  assert.equal(r.controller.snapshot().results.setup![0]!.tone, 'fail');
});

test('I41: the later steps empty fields are pre-filled after the inspection and a typed value is kept', async () => {
  const r = setupRig();
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'draft', values: { repo: 'typed/repo' } });
  await r.press('next');
  await r.press('next');
  const d = r.controller.snapshot().drafts;
  assert.deepEqual([d.repo, d.jiraUrl, d.projectKey], ['typed/repo', 'https://jira.example.test', 'ABC']);
  const fresh = setupRig();
  await fresh.toSetup();
  const f = fresh.controller.snapshot().drafts;
  assert.deepEqual([f.repo, f.jiraUrl, f.projectKey], ['acme/widget-api', 'https://jira.example.test', 'ABC']);
});

test('I41: looking again never overwrites what the person typed after the first look', async () => {
  const r = setupRig();
  await r.toSetup();
  await r.controller.handle({ type: 'draft', values: { projectKey: 'XYZ', jiraUrl: 'https://mine.example.test' } });
  await r.press('setupInspect');
  const d = r.controller.snapshot().drafts;
  assert.deepEqual([d.projectKey, d.jiraUrl], ['XYZ', 'https://mine.example.test']);
  assert.equal(r.looks(), 2);
});

// 42: the render

const setupSnap = (setup?: WizardSnapshot['setup']): WizardSnapshot => ({ ...wizardFixture('fresh'), currentIndex: STEP_IDS.indexOf('setup'), ...(setup ? { setup } : {}) });
const SETUP_VIEW = (over: Partial<NonNullable<WizardSnapshot['setup']>> = {}): NonNullable<WizardSnapshot['setup']> => ({
  summary: 'Your code is on acme/widget-api.',
  rows: [{ label: 'GitHub repository', value: 'acme/widget-api', reason: 'the origin remote of api', by: 'rule' }],
  ignore: [],
  notes: [],
  writes: 1,
  ...over,
});
const stepHtml = (snap: WizardSnapshot): string => /<section class="wz-step" id="step-setup"[\s\S]*?<\/section>/.exec(renderWizardBody(buildWizardView(snap)))![0];

test('I42: found lines show the reason, and chosen by the model only for by:model', () => {
  const rule = stepHtml(setupSnap(SETUP_VIEW()));
  assert.match(rule, /GitHub repository: acme\/widget-api \(the origin remote of api\)/);
  assert.doesNotMatch(rule, /chosen by the model/);
  const model = stepHtml(setupSnap(SETUP_VIEW({ rows: [{ label: 'GitHub repository', value: 'acme/b', reason: 'the origin remote of b', by: 'model' }] })));
  assert.match(model, /\(the origin remote of b, chosen by the model from what was found\)/);
  const none = stepHtml(setupSnap(SETUP_VIEW({ rows: [{ label: 'GitHub host', value: '', reason: '', by: 'none' }] })));
  assert.match(none, /GitHub host: nothing found/);
  assert.match(stepHtml(setupSnap(SETUP_VIEW({ degraded: 'no model was available' }))), /The model could not help/);
});

test('I42: the ignore checkbox shows only with suggestions', () => {
  assert.doesNotMatch(stepHtml(setupSnap(SETUP_VIEW())), /data-field="setupIgnore"/);
  const withIgnore = stepHtml(setupSnap(SETUP_VIEW({ ignore: [{ label: 'Dependabot', pattern: DEPENDABOT, evidence: 'Dependabot is configured in api' }] })));
  assert.match(withIgnore, /data-field="setupIgnore"/);
  assert.match(withIgnore, /Can hide Dependabot pull requests/);
  assert.doesNotMatch(stepHtml(setupSnap()), /data-field="setupIgnore"/);
});

test('I42: Show the proposal is disabled until a proposal exists', () => {
  const button = (html: string): string => /<button[^>]*data-control="setupPreview"[^>]*>/.exec(html)![0];
  assert.match(button(stepHtml(setupSnap())), /disabled/);
  assert.doesNotMatch(button(stepHtml(setupSnap(SETUP_VIEW()))), /disabled/);
  assert.match(stepHtml(setupSnap()), /Not looked at yet/);
});

// --- the ITSM step ---------------------------------------------------------------------------------------------------------------

class FakeItsm implements ItsmWizardPort {
  creds = false;
  signIns = 0;
  forgets = 0;
  reads = 0;
  signInResult: { ok: boolean; text: string } = { ok: true, text: 'Signed in to ServiceNow. J.O.B.S keeps the session.' };
  readResult: ItsmTestRead = { ok: true, count: 7, groups: ['Payments', 'Network Operations'], text: '7 records in your scope (Alice Example, in 2 groups).' };
  async signedIn() {
    return this.creds;
  }
  async signIn() {
    this.signIns++;
    if (this.signInResult.ok) this.creds = true;
    return this.signInResult;
  }
  async forget() {
    this.forgets++;
    this.creds = false;
  }
  async testRead() {
    this.reads++;
    return this.readResult;
  }
}

const itsmValues = { itsmUrl: 'https://acme.service-now.com', itsmMapping: '' };
const atItsm = (r: ReturnType<typeof rig>) => r.engine.goTo(STEP_IDS.indexOf('itsm'));

test('ITSM: the step sits after Confluence, is mandatory (no generic skip) and offers "I don\'t use ITSM"', async () => {
  const r = rig(PAT, true, new MapSettings(), undefined, undefined, new FakeItsm());
  await r.controller.handle({ type: 'ready' });
  const steps = r.controller.view().steps;
  const i = steps.findIndex((s) => s.id === 'itsm');
  assert.equal(steps[i - 1]?.id, 'confluence');
  assert.equal(steps[i]!.canSkip, false, 'not skippable the generic way');
  assert.ok(steps[i]!.actions.some((a) => a.control === 'itsmNoUse'));
  assert.ok(['itsmSignIn', 'itsmTest', 'itsmPreview'].every((c) => steps[i]!.actions.some((a) => a.control === c)));
  assert.match(r.controller.html(), /I don&#39;t use ITSM|I don't use ITSM/);
});

test('ITSM: "I don\'t use ITSM" skips the step, turns ITSM off, and Verify lists it as skipped instead of failing', async () => {
  const settings = new MapSettings();
  const itsm = new FakeItsm();
  const r = rig(PAT, true, settings, undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmNoUse', values: {} });
  assert.equal(settings.values.get('jobs.itsm.enabled'), false);
  assert.equal(r.controller.view().steps[STEP_IDS.indexOf('itsm')]!.status, 'skipped');
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  const rows = r.controller.snapshot().verifyRows!;
  assert.ok(rows.some((x) => x.label === 'ServiceNow (ITSM)' && x.tone === 'warn'));
  assert.equal(itsm.reads, 0, 'nothing was read');
});

test('ITSM: reachable later: signing in again after skipping brings the step back', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.servicenow.url', 'https://acme.service-now.com');
  const itsm = new FakeItsm();
  const r = rig(PAT, true, settings, undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmNoUse', values: {} });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmSignIn', values: {} });
  assert.notEqual(r.controller.view().steps[STEP_IDS.indexOf('itsm')]!.status, 'skipped');
  assert.equal(itsm.signIns, 1);
});

test('ITSM: nothing is saved before the confirm; the confirm saves the address, ITSM on and the mapping (2.5.4: no user name, no PIN layout)', async () => {
  const settings = new MapSettings();
  const r = rig(PAT, true, settings, undefined, undefined, new FakeItsm());
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmPreview', values: { ...itsmValues, itsmMapping: 'Payments = PAY = acme/payments-api, acme/ledger' } });
  assert.equal(settings.writes.length, 0, 'a preview writes nothing');
  const p = r.controller.snapshot().preview!;
  assert.equal(p.step, 'itsm');
  assert.ok(!p.rows!.some((x) => /user name|PIN/i.test(x.label)), 'nothing of a sign-in in the preview');
  await r.controller.handle({ type: 'confirm', previewId: p.id });
  assert.equal(settings.values.get('jobs.servicenow.url'), 'https://acme.service-now.com');
  assert.ok(![...settings.values.keys()].some((k) => k === 'jobs.servicenow.user' || k.startsWith('jobs.servicenow.signin.')), 'no user name or sign-in setting is written');
  assert.equal(settings.values.get('jobs.itsm.enabled'), true);
  assert.deepEqual(settings.values.get('jobs.itsm.mapping'), { Payments: { project: 'PAY', repos: ['acme/payments-api', 'acme/ledger'] } });
});

test('ITSM: a bad address or a bad mapping line stops the preview with the reason', async () => {
  const settings = new MapSettings();
  const r = rig(PAT, true, settings, undefined, undefined, new FakeItsm());
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmPreview', values: { ...itsmValues, itsmUrl: 'http://acme.service-now.com' } });
  assert.equal(r.controller.snapshot().preview, undefined);
  assert.match(r.controller.html(), /must start with https/);
  await r.controller.handle({ type: 'control', control: 'itsmPreview', values: { ...itsmValues, itsmMapping: 'Payments = not a key = acme/x' } });
  assert.equal(r.controller.snapshot().preview, undefined);
  assert.match(r.controller.html(), /Line 1: A Jira project key/);
  assert.equal(settings.writes.length, 0);
});

test('ITSM: signing in needs the saved address first; then it signs in through the port (in VS Code\'s browser; nothing is asked here)', async () => {
  const settings = new MapSettings();
  const itsm = new FakeItsm();
  const r = rig(PAT, true, settings, undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmSignIn', values: itsmValues });
  assert.equal(itsm.signIns, 0, 'no sign-in to an unsaved address');
  assert.match(r.controller.html(), /address is not saved yet/);
  settings.values.set('jobs.servicenow.url', 'https://acme.service-now.com');
  await r.controller.handle({ type: 'control', control: 'itsmSignIn', values: itsmValues });
  assert.equal(itsm.signIns, 1);
  assert.match(r.controller.html(), /Signed in to ServiceNow\. J\.O\.B\.S keeps the session/);
  assert.match(r.controller.html(), /Sign-in: signed in/);
  assert.match(r.controller.html(), /data-control="itsmForget"/);
  await r.controller.handle({ type: 'control', control: 'itsmForget', values: {} });
  assert.equal(itsm.forgets, 1);
  assert.doesNotMatch(r.controller.html(), /data-control="itsmForget"/);
});

test('ITSM: a failed sign-in says why and the step stays open', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.servicenow.url', 'https://acme.service-now.com');
  const itsm = new FakeItsm();
  itsm.signInResult = { ok: false, text: 'The ServiceNow sign-in was cancelled.' };
  const r = rig(PAT, true, settings, undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmSignIn', values: itsmValues });
  assert.match(r.controller.html(), /The ServiceNow sign-in was cancelled/);
  assert.equal(r.controller.view().steps[STEP_IDS.indexOf('itsm')]!.status, 'needs');
});

test('ITSM: the test read shows the count and fills in the mapping where it can be worked out, asking only for the rest', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.jira.projectKey', 'PAY');
  settings.values.set('jobs.checks.repos', { 'acme/payments-api': {}, 'acme/network-tools': {} });
  const itsm = new FakeItsm();
  const r = rig(PAT, true, settings, undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmTest', values: itsmValues });
  assert.equal(itsm.reads, 1);
  assert.match(r.controller.html(), /7 records in your scope/);
  assert.match(r.controller.html(), /Your assignment groups: Payments, Network Operations/);
  const mapping = r.controller.snapshot().drafts.itsmMapping;
  assert.deepEqual(mapping.split('\n'), ['Payments = PAY = acme/payments-api', 'Network Operations = PAY = acme/network-tools']);
  assert.match(r.controller.html(), /Mapping: 2 of 2 groups worked out/);
  // a second read never overwrites what the person typed
  await r.controller.handle({ type: 'control', control: 'itsmTest', values: { ...itsmValues, itsmMapping: 'Payments = XYZ = acme/other' } });
  assert.equal(r.controller.snapshot().drafts.itsmMapping, 'Payments = XYZ = acme/other');
});

test('ITSM: with nothing to deduce from, the lines are left for the person to complete, and the page says so', async () => {
  const itsm = new FakeItsm();
  const r = rig(PAT, true, new MapSettings(), undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmTest', values: itsmValues });
  assert.equal(r.controller.snapshot().drafts.itsmMapping, 'Payments =  = \nNetwork Operations =  = ');
  assert.match(r.controller.html(), /Mapping: 0 of 2 groups worked out/);
  // an unfinished line refuses to be saved
  await r.controller.handle({ type: 'control', control: 'itsmPreview', values: { ...itsmValues, itsmMapping: r.controller.snapshot().drafts.itsmMapping } });
  assert.equal(r.controller.snapshot().preview, undefined);
  assert.match(r.controller.html(), /give a Jira project, a repository, or both/);
});

test('ITSM: a failed test read is shown as it is (never an empty list without a reason)', async () => {
  const itsm = new FakeItsm();
  itsm.readResult = { ok: false, text: 'ServiceNow answered with a web page, not data: sign in again.' };
  const r = rig(PAT, true, new MapSettings(), undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmTest', values: itsmValues });
  assert.match(r.controller.html(), /answered with a web page/);
});

test('ITSM: saving after a good test read finishes the step; Verify then reads once and shows the row; a failing read fails Verify at the step', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.servicenow.url', 'https://acme.service-now.com');
  const itsm = new FakeItsm();
  const r = rig(PAT, true, settings, undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmTest', values: { ...itsmValues, itsmMapping: 'Payments = PAY = acme/x' } });
  await r.controller.handle({ type: 'control', control: 'itsmPreview', values: { ...itsmValues, itsmMapping: 'Payments = PAY = acme/x' } });
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(r.controller.view().steps[STEP_IDS.indexOf('itsm')]!.status, 'done');
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  const ok = r.controller.snapshot().verifyRows!.find((x) => x.label === 'ServiceNow (ITSM)')!;
  assert.equal(ok.tone, 'pass');
  assert.match(ok.detail, /7 records in your scope/);
  itsm.readResult = { ok: false, text: 'You are not signed in to ServiceNow.' };
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  const bad = r.controller.snapshot().verifyRows!.find((x) => x.label === 'ServiceNow (ITSM)')!;
  assert.equal(bad.tone, 'fail');
  assert.equal(bad.fixStep, 'itsm');
  assert.equal(r.completed(), 0, 'setup is not complete while ITSM fails');
});

test('ITSM: Verify without a saved address says "not set up yet"', async () => {
  const r = rig(PAT, true, new MapSettings(), undefined, undefined, new FakeItsm());
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  const row = r.controller.snapshot().verifyRows!.find((x) => x.label === 'ServiceNow (ITSM)')!;
  assert.equal(row.tone, 'fail');
  assert.match(row.detail, /not set up yet/);
});

test('ITSM: a host without ServiceNow says so and does not check it', async () => {
  const r = rig();
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  assert.match(r.controller.html(), /ServiceNow is not available in this window/);
  await r.controller.handle({ type: 'control', control: 'verifyAll', values: {} });
  assert.ok(!r.controller.snapshot().verifyRows!.some((x) => x.label === 'ServiceNow (ITSM)'));
});

test('ITSM: the Setup agent sees the groups and the deduced mapping in its guideline, and never a secret', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.jira.projectKey', 'PAY');
  settings.values.set('jobs.repo', 'acme/payments-api');
  const itsm = new FakeItsm();
  itsm.creds = true;
  const r = rig(PAT, true, settings, undefined, undefined, itsm);
  await r.controller.handle({ type: 'ready' });
  atItsm(r);
  await r.controller.handle({ type: 'control', control: 'itsmTest', values: itsmValues });
  const g = r.controller.guideline();
  assert.match(g, /ITSM \(ServiceNow\):/);
  assert.match(g, /sign-in: signed in/);
  assert.match(g, /Payments, Network Operations/);
  assert.match(g, /Payments = PAY = acme\/payments-api/);
});

test('ITSM: every ITSM setting the step saves is in the setup catalog, in package.json, and named in the Setup agent', () => {
  const agent = readFileSync(path.resolve(__dirname, '..', '..', 'agents', 'jobs-configuration.agent.md'), 'utf8');
  const schemas = readSchemas(pkg.contributes.configuration);
  for (const key of ITSM_SETTINGS) {
    assert.ok(SETUP_KEYS.includes(key), `${key} is in SETUP_KEYS`);
    assert.ok(key in schemas, `${key} is in package.json`);
    const short = key.replace(/^jobs\.servicenow\.signin\./, '.').replace(/^jobs\.servicenow\./, '');
    assert.ok(agent.includes(key) || agent.includes(`\`${short}\``), `${key} is in the Setup agent's guideline`);
  }
});

test('ITSM: mapping helpers: deduce, format and parse round-trip, and a saved mapping is kept', () => {
  const rows = deduceMapping(['Payments', 'Network Operations'], ['PAY'], ['acme/payments-api', 'acme/network-tools']);
  assert.deepEqual(rows.map((x) => [x.group, x.project, x.repos, x.deduced]), [['Payments', 'PAY', ['acme/payments-api'], true], ['Network Operations', 'PAY', ['acme/network-tools'], true]]);
  const back = parseMapping(formatMapping(rows));
  assert.ok(back.ok && back.rows.length === 2 && back.rows[0]!.repos[0] === 'acme/payments-api');
  const saved = deduceMapping(['Payments'], ['PAY', 'ABC'], [], { Payments: { project: 'ABC', repos: ['acme/x'] } });
  assert.deepEqual(saved[0], { group: 'Payments', project: 'ABC', repos: ['acme/x'], deduced: false });
  assert.deepEqual(deduceMapping(['Zed'], ['PAY', 'ABC'], ['a/b', 'c/d'])[0], { group: 'Zed', project: '', repos: [], deduced: false }, 'two projects and two repos: nothing to pick from, so it asks');
  assert.equal(parseMapping('Payments').ok, false);
  assert.equal(parseMapping('Payments = PAY = nope').ok, false);
  assert.equal(parseMapping('A = PAY = a/b\na = PAY = a/c').ok, false, 'the same group twice');
  assert.deepEqual(parseMapping('\n\n'), { ok: true, rows: [] });
});

// --- the Budget portal step ---------------------------------------------------------------------------------------------------------------

class FakeBudget implements BudgetWizardPort {
  signIns = 0;
  reads = 0;
  links: string[] = [];
  result = { ok: true, text: 'Remaining $12.50 of $30.00.' };
  report: PortalDiscoveryReport = FOUND;
  async signIn() {
    this.signIns++;
  }
  async testRead() {
    this.reads++;
    return this.result;
  }
  async discover(link: string) {
    this.links.push(link);
    return this.report;
  }
}

const PAGE_LINK = 'https://portal.example.test/do-it-yourself/copilot?tab=budget';
const LEARNED = { opened: true, signedIn: true, origin: 'https://portal.example.test', loginPath: '/do-it-yourself/copilot?tab=budget', link: PAGE_LINK, tokenUrl: 'https://sso.example.test/oidc/token', clientId: 'portal-ui' };
const FOUND: PortalDiscoveryReport = { ...LEARNED, found: true, budgetPath: '/api/copilot/budget', budget: { limit: 30, consumed: 17.5, remaining: 12.5 } };
const NOT_FOUND: PortalDiscoveryReport = { ...LEARNED, found: false, problem: `J.O.B.S opened ${PAGE_LINK} and signed in, but no answer with the budget figures (budgetLimit, consumedAmount, remainingAmount) came back within 45 seconds (3 data answers looked at).` };

const budgetValues = { budgetUrl: 'https://portal.example.test', budgetPath: '/api/budget', budgetTokenUrl: '', budgetClientId: 'portal-ui', budgetLoginPath: '/copilot?tab=budget' };
const atBudget = (r: ReturnType<typeof rig>) => r.engine.goTo(STEP_IDS.indexOf('budget'));
const budgetRig = (settings = new MapSettings(), budget = new FakeBudget()) => ({ r: rig(PAT, true, settings, undefined, undefined, undefined, budget), settings, budget });

test('Budget portal: the step follows ITSM and asks first, with "Yes, set it up" and "I don\'t have one" and no portal fields yet', async () => {
  const { r } = budgetRig();
  await r.controller.handle({ type: 'ready' });
  atBudget(r);
  const steps = r.controller.view().steps;
  const i = steps.findIndex((s) => s.id === 'budget');
  assert.equal(steps[i - 1]?.id, 'itsm');
  assert.equal(steps[i]!.title, 'Budget portal');
  assert.ok(steps[i]!.found.some((f) => f.text === BUDGET_QUESTION));
  assert.deepEqual(steps[i]!.actions.map((a) => a.label), ['Yes, set it up', "I don't have one"]);
  assert.deepEqual(steps[i]!.fields, []);
  await r.controller.handle({ type: 'control', control: 'budgetYes', values: {} });
  const yes = r.controller.view().steps[i]!;
  // One field, the page link, and Find my budget; the addresses stay under Details.
  assert.deepEqual(yes.fields.map((f) => f.name), ['budgetLink']);
  assert.deepEqual(yes.actions.map((a) => a.control), ['budgetFind', 'budgetTest', 'budgetDetails', 'budgetNoUse']);
  assert.equal(yes.actions.find((a) => a.primary)?.control, 'budgetFind');
  await r.controller.handle({ type: 'control', control: 'budgetDetails', values: {} });
  const details = r.controller.view().steps[i]!;
  assert.deepEqual(details.fields.map((f) => f.name), ['budgetLink', 'budgetUrl', 'budgetPath', 'budgetTokenUrl', 'budgetClientId', 'budgetLoginPath']);
  assert.ok(['budgetFind', 'budgetSignIn', 'budgetTest', 'budgetPreview'].every((c) => details.actions.some((a) => a.control === c)));
  assert.equal(details.actions.find((a) => a.control === 'budgetDetails')?.label, 'Hide details');
});

test('Budget portal: Find my budget opens the page link, saves what the page\'s traffic showed (no token), then reads the budget: the step is done', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.budget.portal.url', 'https://portal.example.test');
  settings.values.set('jobs.budget.portal.loginPath', '/do-it-yourself/copilot?tab=budget');
  settings.values.set('jobs.budget.portal.budgetPath', '/do-it-yourself/copilot?tab=budget');
  const { r, budget } = budgetRig(settings);
  await r.controller.handle({ type: 'ready' });
  atBudget(r);
  const step = () => r.controller.view().steps[STEP_IDS.indexOf('budget')]!;
  assert.equal(step().fields.find((f) => f.name === 'budgetLink')?.value, PAGE_LINK, 'prefilled from the saved address and page');
  await r.controller.handle({ type: 'control', control: 'budgetFind', values: { budgetLink: ` ${PAGE_LINK} ` } });
  assert.deepEqual(budget.links, [PAGE_LINK]);
  assert.equal(settings.values.get('jobs.budget.portal.budgetPath'), '/api/copilot/budget', 'the page address is replaced by the data address');
  assert.equal(settings.values.get('jobs.budget.portal.tokenUrl'), 'https://sso.example.test/oidc/token');
  assert.equal(settings.values.get('jobs.budget.portal.clientId'), 'portal-ui');
  assert.equal(settings.values.get('jobs.budget.portal.enabled'), true);
  const html = r.controller.html();
  assert.match(html, /Opened your budget page/);
  assert.match(html, /Signed in to the developer portal/);
  assert.match(html, /Budget found: limit \$30\.00, consumed \$17\.50, remaining \$12\.50/);
  assert.match(html, /Saved: address https:\/\/portal\.example\.test/);
  assert.match(html, /Checked: Remaining \$12\.50 of \$30\.00/);
  assert.equal(budget.reads, 1, 'then the usual read');
  assert.equal(step().status, 'done');
});

test('Budget portal: no budget answer on the page says exactly that, keeps what was learned and opens Details for the endpoint by hand', async () => {
  const { r, settings, budget } = budgetRig();
  budget.report = NOT_FOUND;
  await r.controller.handle({ type: 'ready' });
  atBudget(r);
  await r.controller.handle({ type: 'control', control: 'budgetYes', values: {} });
  await r.controller.handle({ type: 'control', control: 'budgetFind', values: { budgetLink: PAGE_LINK } });
  assert.equal(settings.values.get('jobs.budget.portal.url'), 'https://portal.example.test');
  assert.equal(settings.values.get('jobs.budget.portal.loginPath'), '/do-it-yourself/copilot?tab=budget');
  assert.equal(settings.values.get('jobs.budget.portal.tokenUrl'), 'https://sso.example.test/oidc/token');
  assert.equal(settings.values.has('jobs.budget.portal.budgetPath'), false);
  const html = r.controller.html();
  assert.match(html, /no answer with the budget figures \(budgetLimit, consumedAmount, remainingAmount\) came back within 45 seconds/);
  assert.match(html, /Enter the budget endpoint by hand under Details/);
  assert.ok(r.controller.view().steps[STEP_IDS.indexOf('budget')]!.fields.some((f) => f.name === 'budgetPath'), 'Details is open');
  assert.equal(budget.reads, 0);
  assert.notEqual(r.controller.view().steps[STEP_IDS.indexOf('budget')]!.status, 'done');
  // A bad link opens nothing.
  await r.controller.handle({ type: 'control', control: 'budgetFind', values: { budgetLink: 'not a link' } });
  assert.equal(budget.links.length, 1);
  assert.ok(r.controller.view().steps[STEP_IDS.indexOf('budget')]!.fields.find((f) => f.name === 'budgetLink')?.error);
});

test('Budget portal: Verify says a saved budget endpoint that is the web page itself is a web page, and points to Find my budget and budgetPage', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.budget.portal.url', 'https://portal.example.test');
  settings.values.set('jobs.budget.portal.loginPath', '/do-it-yourself/copilot?tab=budget');
  settings.values.set('jobs.budget.portal.budgetPath', '/do-it-yourself/copilot?tab=budget');
  const { r, budget } = budgetRig(settings);
  await r.controller.handle({ type: 'ready' });
  await r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  const row = r.controller.snapshot().verifyRows!.find((x) => x.label === 'Budget portal')!;
  assert.equal(row.tone, 'fail');
  assert.match(row.detail, /is the web page you open in a browser, not the budget data/);
  assert.match(row.detail, /Find my budget/);
  assert.match(row.detail, /budgetPage/);
  assert.equal(budget.reads, 0, 'no read of a page');
});

test('Budget portal: the Setup agent\'s budgetPage runs the same Find my budget through the wizard and answers what it found', async () => {
  const { r, settings } = budgetRig();
  await r.controller.handle({ type: 'ready' });
  const apply = SETUP_TOOLS.find((t) => t.name === 'jobs_setupApply')!;
  assert.match(apply.confirmation!({ key: 'budgetPage', value: PAGE_LINK }).message, /opens https:\/\/portal\.example\.test\/do-it-yourself\/copilot\?tab=budget in VS Code's browser; you sign in[\s\S]*No token/);
  assert.match(apply.confirmation!({ key: 'budgetPage', value: 'not a link' }).title, /refused/);
  const deps: SetupToolDeps = { defs: [], store: settings, secrets: { has: async () => false, capture: async () => false }, verify: async () => [], instructions: async () => undefined, guideline: async () => '', trace: () => {} };
  assert.match(await apply.run({ key: 'budgetPage', value: PAGE_LINK }, deps), /wizard is not open/);
  const withWizard: SetupToolDeps = { ...deps, findBudget: (link) => r.controller.findBudgetForAgent(link) };
  const out = await apply.run({ key: 'budgetPage', value: PAGE_LINK }, withWizard);
  assert.match(out, /Budget found: limit \$30\.00/);
  assert.match(out, /Checked: Remaining/);
  assert.equal(settings.values.get('jobs.budget.portal.budgetPath'), '/api/copilot/budget');
  assert.match(await apply.run({ key: 'budgetPage', value: `${PAGE_LINK}&t=${'A'.repeat(48)}` }, withWizard), /^Refused: That link carries something that looks like a secret/);
  const read = await SETUP_TOOLS.find((t) => t.name === 'jobs_setupRead')!.run({}, deps);
  assert.match(read, /budgetPage: the link of the page where the person sees their developer portal budget/);
});

test('Budget portal: "I don\'t have one" turns the portal off, moves on, and Verify lists it as skipped, not failed', async () => {
  const { r, settings, budget } = budgetRig();
  await r.controller.handle({ type: 'ready' });
  atBudget(r);
  await r.controller.handle({ type: 'control', control: 'budgetNoUse', values: {} });
  assert.equal(settings.values.get('jobs.budget.portal.enabled'), false);
  assert.equal(r.controller.view().steps[STEP_IDS.indexOf('budget')]!.status, 'skipped');
  assert.equal(r.engine.currentStepId, 'aws', 'the AWS step follows');
  await r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  const row = r.controller.snapshot().verifyRows!.find((x) => x.label === 'Budget portal')!;
  assert.equal(row.tone, 'warn');
  assert.match(row.detail, /no developer portal budget/);
  assert.equal(budget.reads, 0, 'nothing was read');
  // A later session remembers the answer.
  assert.equal(rig(PAT, true, settings, undefined, undefined, undefined, new FakeBudget()).controller.snapshot().budget!.choice, 'no');
});

test('Budget portal: Verify skips it when no portal is set up and it was never set up, and fails it when the portal cannot be read', async () => {
  const untouched = budgetRig();
  await untouched.r.controller.handle({ type: 'ready' });
  await untouched.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  const skipped = untouched.r.controller.snapshot().verifyRows!.find((x) => x.label === 'Budget portal')!;
  assert.equal(skipped.tone, 'warn');
  assert.equal(untouched.budget.reads, 0);

  const settings = new MapSettings();
  settings.values.set('jobs.budget.portal.url', 'https://portal.example.test');
  settings.values.set('jobs.budget.portal.budgetPath', '/api/budget');
  const failing = budgetRig(settings);
  failing.budget.result = { ok: false, text: 'Sign in to the developer portal again.' };
  await failing.r.controller.handle({ type: 'ready' });
  await failing.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  const row = failing.r.controller.snapshot().verifyRows!.find((x) => x.label === 'Budget portal')!;
  assert.equal(row.tone, 'fail');
  assert.equal(row.fixStep, 'budget');
  failing.budget.result = { ok: true, text: 'Remaining $12.50 of $30.00.' };
  await failing.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  assert.equal(failing.r.controller.snapshot().verifyRows!.find((x) => x.label === 'Budget portal')!.tone, 'pass');
});

test('Budget portal: nothing is saved before the confirm; the sign-in needs the saved address; the test read reports what is left', async () => {
  const { r, settings, budget } = budgetRig();
  await r.controller.handle({ type: 'ready' });
  atBudget(r);
  await r.controller.handle({ type: 'control', control: 'budgetYes', values: {} });
  await r.controller.handle({ type: 'control', control: 'budgetSignIn', values: budgetValues });
  assert.equal(budget.signIns, 0, 'no sign-in to an unsaved portal');
  await r.controller.handle({ type: 'control', control: 'budgetPreview', values: { ...budgetValues, budgetPath: '' } });
  assert.equal(r.controller.snapshot().preview, undefined, 'the budget endpoint is required');
  await r.controller.handle({ type: 'control', control: 'budgetPreview', values: budgetValues });
  assert.equal(settings.writes.length, 0, 'a preview writes nothing');
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(settings.values.get('jobs.budget.portal.url'), 'https://portal.example.test');
  assert.equal(settings.values.get('jobs.budget.portal.budgetPath'), '/api/budget');
  assert.equal(settings.values.get('jobs.budget.portal.clientId'), 'portal-ui');
  assert.equal(settings.values.has('jobs.budget.portal.tokenUrl'), false, 'an empty field is left at its default');
  assert.equal(settings.values.get('jobs.budget.portal.enabled'), true);
  await r.controller.handle({ type: 'control', control: 'budgetSignIn', values: {} });
  assert.equal(budget.signIns, 1);
  await r.controller.handle({ type: 'control', control: 'budgetTest', values: {} });
  assert.match(r.controller.html(), /Remaining \$12\.50 of \$30\.00/);
  assert.equal(r.controller.view().steps[STEP_IDS.indexOf('budget')]!.status, 'done');
});

test('Budget portal: every setting the step saves is in the setup catalog, in package.json, and named in the Setup agent', () => {
  const agent = readFileSync(path.resolve(__dirname, '..', '..', 'agents', 'jobs-configuration.agent.md'), 'utf8');
  const schemas = readSchemas(pkg.contributes.configuration);
  for (const key of BUDGET_SETTINGS) {
    assert.ok(SETUP_KEYS.includes(key), `${key} is in SETUP_KEYS`);
    assert.ok(key in schemas, `${key} is in package.json`);
    assert.ok(agent.includes(key), `${key} is in the Setup agent's guideline`);
  }
  assert.match(agent, new RegExp(BUDGET_QUESTION.replace(/\?/g, '\\?')));
});

// --- the AWS step -------------------------------------------------------------------------------------------------------------------------

class FakeAws implements AwsWizardPort {
  detects = 0;
  proofs: [string, string][] = [];
  found: AwsDetect = { installed: true, version: 'aws-cli/2.17.0', profiles: ['default', 'dev', 'prod-sso'] };
  identity: AwsIdentity = { ok: true, text: 'Signed in to AWS account 123456789012 as arn:aws:sts::123456789012:assumed-role/dev/me (profile dev).', account: '123456789012' };
  async detect() {
    this.detects++;
    return this.found;
  }
  async whoAmI(profile: string, region: string) {
    this.proofs.push([profile, region]);
    return this.identity;
  }
}

const awsRig = (settings = new MapSettings(), aws = new FakeAws()) => ({ r: rig(PAT, true, settings, undefined, undefined, undefined, new FakeBudget(), aws), settings, aws });
const atAwsStep = (r: ReturnType<typeof rig>) => r.engine.goTo(STEP_IDS.indexOf('aws'));

test('AWS: the step follows the Budget portal and asks first; Yes looks for the CLI and offers a row per profile, proposing environments, prod and the default', async () => {
  const { r, aws } = awsRig();
  await r.controller.handle({ type: 'ready' });
  atAwsStep(r);
  const steps = r.controller.view().steps;
  const i = steps.findIndex((s) => s.id === 'aws');
  assert.equal(steps[i - 1]?.id, 'budget');
  assert.equal(steps[i + 1]?.id, 'mode');
  assert.equal(steps[i]!.title, 'AWS');
  assert.ok(steps[i]!.found.some((f) => f.text === AWS_QUESTION));
  assert.deepEqual(steps[i]!.actions.map((a) => a.label), ['Yes, set it up', "I don't use AWS"]);
  assert.deepEqual(steps[i]!.fields, []);
  assert.equal(aws.detects, 0, 'nothing is looked at before the answer');
  await r.controller.handle({ type: 'control', control: 'awsYes', values: {} });
  assert.equal(aws.detects, 1);
  const yes = r.controller.view().steps[i]!;
  const field = (name: string) => yes.fields.find((f) => f.name === name);
  assert.deepEqual([0, 1, 2].map((n) => [field(`awsRow.${n}.use`)?.value, field(`awsRow.${n}.env`)?.value, field(`awsRow.${n}.prod`)?.value]), [[true, 'default', false], [true, 'dev', false], [true, 'prod-sso', true]], 'every profile included (four or fewer), named after itself, prod from its name');
  assert.ok(field('awsRow.0.region'));
  const def = field('awsDefault')!;
  assert.equal(def.kind, 'radio');
  assert.deepEqual(def.options!.map((o) => o.value), ['default', 'dev', 'prod-sso']);
  assert.equal(def.value, 'default', 'the first non-prod one');
  assert.ok(['awsTest', 'awsPreview'].every((c) => yes.actions.some((a) => a.control === c)));
  assert.ok(!yes.actions.some((a) => a.control === 'awsSsoLogin'), 'no sign-in button before an expired proof');
  // Unticking a profile hides its fields and drops it from the default's choices.
  await r.controller.handle({ type: 'draft', values: { 'awsRow.0.use': false }, validate: true });
  const after = r.controller.view().steps[i]!;
  assert.equal(after.fields.find((f) => f.name === 'awsRow.0.env'), undefined);
  assert.deepEqual(after.fields.find((f) => f.name === 'awsDefault')!.options!.map((o) => o.value), ['dev', 'prod-sso']);
  assert.equal(r.controller.snapshot().aws!.defaultEnv, 'dev');
});

test('AWS: without the CLI the step says so, offers the install page and Detect again, and lets the person say no', async () => {
  const fake = new FakeAws();
  fake.found = { installed: false, profiles: [] };
  const { r, settings } = awsRig(new MapSettings(), fake);
  await r.controller.handle({ type: 'ready' });
  atAwsStep(r);
  await r.controller.handle({ type: 'control', control: 'awsYes', values: {} });
  const step = r.controller.view().steps[STEP_IDS.indexOf('aws')]!;
  assert.match(r.controller.html(), /The AWS CLI is not installed/);
  assert.deepEqual(step.fields, []);
  assert.deepEqual(step.actions.map((a) => a.control), ['awsInstall', 'awsDetect', 'awsNoUse']);
  await r.controller.handle({ type: 'control', control: 'awsInstall', values: {} });
  assert.match(r.opened.at(-1)!, /docs\.aws\.amazon\.com\/cli\/.*getting-started-install/);
  await r.controller.handle({ type: 'control', control: 'awsNoUse', values: {} });
  assert.equal(settings.values.get('jobs.aws.enabled'), false);
  assert.equal(r.controller.view().steps[STEP_IDS.indexOf('aws')]!.status, 'skipped');
  assert.equal(r.engine.currentStepId, 'mode');
  // A later session remembers the answer.
  assert.equal(rig(PAT, true, settings, undefined, undefined, undefined, undefined, new FakeAws()).controller.snapshot().aws!.choice, 'no');
});

test('AWS: Connect proves every included profile; an expired SSO sign-in offers aws sso login in a terminal; it saves the environments only after the confirm', async () => {
  const { r, settings, aws } = awsRig();
  settings.values.set('jobs.aws.profile', 'old');
  await r.controller.handle({ type: 'ready' });
  atAwsStep(r);
  await r.controller.handle({ type: 'control', control: 'awsYes', values: {} });
  const rows = { 'awsRow.0.use': false, 'awsRow.1.use': true, 'awsRow.1.env': 'non-prod', 'awsRow.1.region': 'eu-west-1', 'awsRow.2.use': true, 'awsRow.2.env': 'prod', 'awsRow.2.prod': true };
  aws.identity = { ok: false, kind: 'sso-expired', text: 'The AWS sign-in (SSO) of profile dev has expired.' };
  await r.controller.handle({ type: 'control', control: 'awsTest', values: rows });
  assert.deepEqual(aws.proofs, [['dev', 'eu-west-1'], ['prod-sso', '']], 'each included profile, in its region');
  const step = r.controller.view().steps[STEP_IDS.indexOf('aws')]!;
  assert.equal(step.status, 'needs');
  assert.ok(step.actions.some((a) => a.control === 'awsSsoLogin'));
  await r.controller.handle({ type: 'control', control: 'awsSsoLogin', values: {} });
  assert.deepEqual(r.terminals, ['aws sso login --profile dev'], 'the first expired profile signs in');
  aws.identity = new FakeAws().identity;
  await r.controller.handle({ type: 'control', control: 'awsTest', values: {} });
  assert.match(r.controller.html(), /non-prod: Signed in to AWS account 123456789012/);
  assert.match(r.controller.html(), /prod: Signed in to AWS account 123456789012/);
  // A bad region, or two environments with one name, are refused before anything is saved.
  await r.controller.handle({ type: 'control', control: 'awsPreview', values: { 'awsRow.1.region': 'europe' } });
  assert.equal(r.controller.snapshot().preview, undefined);
  await r.controller.handle({ type: 'control', control: 'awsPreview', values: { 'awsRow.1.region': 'eu-west-1', 'awsRow.2.env': 'NON-PROD' } });
  assert.equal(r.controller.snapshot().preview, undefined);
  assert.match(r.controller.snapshot().errors['awsRow.2.env']!, /used for dev already/);
  await r.controller.handle({ type: 'control', control: 'awsPreview', values: { 'awsRow.2.env': 'prod' } });
  const preview = r.controller.snapshot().preview!;
  assert.deepEqual(preview.rows, [
    { label: 'AWS', value: 'on' },
    { label: 'Environment non-prod', value: 'profile dev, region eu-west-1' },
    { label: 'Environment prod', value: "profile prod-sso, region the profile's own, PROD: every change goes to you" },
    { label: 'Default environment', value: 'non-prod' },
  ]);
  assert.match(preview.where, /jobs\.aws\.profile cleared: superseded/);
  assert.equal(settings.writes.length, 0, 'a preview writes nothing');
  await r.controller.handle({ type: 'confirm', previewId: preview.id });
  assert.equal(settings.values.get('jobs.aws.enabled'), true);
  assert.deepEqual(settings.values.get('jobs.aws.profiles'), { 'non-prod': { profile: 'dev', region: 'eu-west-1' }, prod: { profile: 'prod-sso', prod: true } });
  assert.equal(settings.values.get('jobs.aws.defaultProfile'), 'non-prod');
  assert.equal(settings.values.has('jobs.aws.profile'), false, 'the older single profile is cleared');
  assert.equal(r.controller.view().steps[STEP_IDS.indexOf('aws')]!.status, 'done');
  assert.match(r.controller.guideline(), /- on, environments \(jobs\.aws\.profiles\): non-prod \(profile dev, region eu-west-1, default\); prod \(profile prod-sso, prod\)/);
});

test('AWS: with no profile on the machine the step keeps one profile field and the older settings', async () => {
  const fake = new FakeAws();
  fake.found = { installed: true, version: 'aws-cli/2.17.0', profiles: [] };
  const { r, settings } = awsRig(new MapSettings(), fake);
  await r.controller.handle({ type: 'ready' });
  atAwsStep(r);
  await r.controller.handle({ type: 'control', control: 'awsYes', values: {} });
  const step = r.controller.view().steps[STEP_IDS.indexOf('aws')]!;
  assert.deepEqual(step.fields.map((f) => f.name), ['awsProfile', 'awsRegion']);
  await r.controller.handle({ type: 'control', control: 'awsTest', values: { awsRegion: 'eu-west-1' } });
  await r.controller.handle({ type: 'control', control: 'awsPreview', values: {} });
  await r.controller.handle({ type: 'confirm', previewId: r.controller.snapshot().preview!.id });
  assert.equal(settings.values.get('jobs.aws.region'), 'eu-west-1');
  assert.equal(settings.values.has('jobs.aws.profiles'), false);
});

test('AWS: Verify has a row only when AWS is on, and it proves the saved profile', async () => {
  const off = awsRig();
  await off.r.controller.handle({ type: 'ready' });
  await off.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  assert.equal(off.r.controller.snapshot().verifyRows!.find((x) => x.label === 'AWS'), undefined);
  assert.equal(off.aws.proofs.length, 0);

  const settings = new MapSettings();
  settings.values.set('jobs.aws.enabled', true);
  settings.values.set('jobs.aws.profile', 'prod-sso');
  const on = awsRig(settings);
  on.aws.identity = { ok: false, kind: 'sso-expired', text: 'expired' };
  await on.r.controller.handle({ type: 'ready' });
  await on.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  const row = on.r.controller.snapshot().verifyRows!.find((x) => x.label === 'AWS')!;
  assert.equal(row.tone, 'fail');
  assert.equal(row.fixStep, 'aws');
  assert.deepEqual(on.aws.proofs, [['prod-sso', '']]);
  on.aws.identity = new FakeAws().identity;
  await on.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  assert.equal(on.r.controller.snapshot().verifyRows!.find((x) => x.label === 'AWS')!.tone, 'pass');
  assert.match(on.r.controller.guideline(), /AWS \(read only[\s\S]*- on: profile prod-sso/);
});

test('AWS: Verify proves every environment of jobs.aws.profiles, and fails naming the one that does not answer', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.aws.enabled', true);
  settings.values.set('jobs.aws.profiles', { 'non-prod': { profile: 'unp', region: 'eu-central-1' }, prod: { profile: 'up', region: 'eu-central-1', prod: true } });
  const fake = new FakeAws();
  fake.whoAmI = async (profile: string, region: string) => {
    fake.proofs.push([profile, region]);
    return profile === 'up' ? { ok: false, kind: 'sso-expired', text: 'The AWS sign-in (SSO) of profile up has expired.' } : new FakeAws().identity;
  };
  const on = awsRig(settings, fake);
  await on.r.controller.handle({ type: 'ready' });
  await on.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  const row = on.r.controller.snapshot().verifyRows!.find((x) => x.label === 'AWS')!;
  assert.deepEqual(fake.proofs, [['unp', 'eu-central-1'], ['up', 'eu-central-1']]);
  assert.equal(row.tone, 'fail');
  assert.match(row.detail, /non-prod: Signed in[\s\S]*prod: The AWS sign-in \(SSO\) of profile up has expired/);
  assert.match(on.r.controller.guideline(), /the SSO sign-in has expired: the person runs aws sso login --profile up/);
});

test('AWS: Verify flags an environment signed in to another account than its expected "account"; a match, or no account, passes', async () => {
  const settings = new MapSettings();
  settings.values.set('jobs.aws.enabled', true);
  settings.values.set('jobs.aws.profiles', { 'non-prod': { profile: 'unp', account: '999999999999' }, prod: { profile: 'up', prod: true, account: '123456789012' } });
  const on = awsRig(settings);
  await on.r.controller.handle({ type: 'ready' });
  await on.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  const row = on.r.controller.snapshot().verifyRows!.find((x) => x.label === 'AWS')!;
  assert.equal(row.tone, 'fail');
  assert.match(row.detail, /non-prod: Signed in to AWS account 123456789012 .* Wrong AWS account: environment non-prod \(profile unp\) is signed in to AWS account 123456789012, but jobs\.aws\.profiles expects account 999999999999 for non-prod/);
  assert.doesNotMatch(row.detail, /expects account 123456789012/, 'prod signs in to the account it expects');
  settings.values.set('jobs.aws.profiles', { 'non-prod': { profile: 'unp', account: '123456789012' }, prod: { profile: 'up', prod: true } });
  await on.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  assert.equal(on.r.controller.snapshot().verifyRows!.find((x) => x.label === 'AWS')!.tone, 'pass');
  settings.values.set('jobs.aws.profiles', { 'non-prod': { profile: 'unp', account: '12345' } });
  await on.r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
  const bad = on.r.controller.snapshot().verifyRows!.find((x) => x.label === 'AWS')!;
  assert.equal(bad.tone, 'fail', 'an account that is not an id fails with its reason');
  assert.match(bad.detail, /non-prod: "account" is the 12-digit AWS account id/);
});

test('AWS: the step keeps an environment\'s expected account when it saves the rows again', () => {
  const rows = awsRowsFor(['unp', 'up'], { profiles: { 'non-prod': { profile: 'unp', account: '111111111111' } } });
  assert.equal(rows[0]!.account, '111111111111');
  assert.equal(rows[1]!.account, undefined);
  assert.deepEqual(awsMappingFrom(rows.map((r) => ({ ...r, use: true }))), { 'non-prod': { profile: 'unp', account: '111111111111' }, up: { profile: 'up' } });
});

/** A store whose installed J.O.B.S does not know the AWS settings yet (live mode ahead of the install): VS Code refuses the write. */
class UnregisteredAwsSettings extends MapSettings {
  readonly installedVersion = '2.4.2';
  registered(key: string): boolean {
    return !key.startsWith('jobs.aws.');
  }
  override async write(key: string, value: unknown): Promise<void> {
    if (!this.registered(key)) throw new Error(`Unable to write to User Settings because ${key} is not a registered configuration.`);
    return super.write(key, value);
  }
}

const NOT_REGISTERED = /This J\.O\.B\.S build knows jobs\.aws\.enabled, but the installed J\.O\.B\.S \(2\.4\.2\) does not yet: run J\.O\.B\.S: Rebuild from exposed source, install it, and reload, then set it again\./;

test('AWS: a setting the installed J.O.B.S does not know yet: the step says so plainly, before anything is shown or written', async () => {
  const settings = new UnregisteredAwsSettings();
  const { r } = awsRig(settings);
  await r.controller.handle({ type: 'ready' });
  atAwsStep(r);
  await r.controller.handle({ type: 'control', control: 'awsYes', values: {} });
  await r.controller.handle({ type: 'control', control: 'awsPreview', values: {} });
  assert.equal(r.controller.snapshot().preview, undefined);
  assert.match(r.controller.snapshot().results.aws!.map((l) => l.text).join('\n'), NOT_REGISTERED);
  await r.controller.handle({ type: 'control', control: 'awsNoUse', values: {} });
  assert.match(r.controller.snapshot().results.aws![0]!.text, NOT_REGISTERED);
  assert.equal(r.engine.currentStepId, 'aws', 'nothing was written, so the step stays');
  assert.equal(settings.writes.length, 0);
});

test('AWS: every setting the step saves is in the setup catalog, in package.json, and named in the Setup agent; the CLI path is not the agent\'s', () => {
  const agent = readFileSync(path.resolve(__dirname, '..', '..', 'agents', 'jobs-configuration.agent.md'), 'utf8');
  const schemas = readSchemas(pkg.contributes.configuration);
  for (const key of AWS_SETTINGS) {
    assert.ok(SETUP_KEYS.includes(key), `${key} is in SETUP_KEYS`);
    assert.ok(key in schemas, `${key} is in package.json`);
    assert.ok(agent.includes(key), `${key} is in the Setup agent's guideline`);
  }
  assert.ok('jobs.aws.cliPath' in schemas);
  assert.ok(!SETUP_KEYS.includes('jobs.aws.cliPath'), 'which program J.O.B.S runs is not the agent\'s to set');
  assert.equal((schemas['jobs.aws.cliPath'] as { scope?: string }).scope, 'machine', 'a workspace cannot point it elsewhere');
  assert.equal(schemas['jobs.aws.enabled']!.default, false);
  assert.match(agent, new RegExp(AWS_QUESTION.replace(/\?/g, '\\?')));
});

// --- PO mode in Verify ---------------------------------------------------------------------------------------------------------------------

test('PO mode: Verify has no row when PO follows no project, passes when its projects are visible to the Jira token, and fails naming the missing one', async () => {
  const verified = async (projects?: string[]) => {
    const r = rig();
    if (projects) r.settings.values.set('jobs.po.projects', projects);
    await r.controller.handle({ type: 'ready' });
    await r.controller.handle({ type: 'control', control: 'tokenEnter', values: {} });
    await saveJiraAndConfluence(r);
    await r.controller.handle({ type: 'control', control: 'verifyConnections', values: {} });
    return { r, row: r.controller.snapshot().verifyRows!.find((x) => x.label === 'PO mode') };
  };
  assert.equal((await verified()).row, undefined, 'not a PO: nothing to check, no row');
  const ok = (await verified(['ENG'])).row!;
  assert.equal(ok.tone, 'pass', ok.detail);
  const { r: missing, row: found } = await verified(['ENG', 'SHOP']);
  const row = found!;
  assert.equal(row.tone, 'fail');
  assert.match(row.detail, /SHOP is not among the projects your Jira token can see/);
  // The Setup agent reads what PO follows (and the mode it opens in).
  assert.match(missing.controller.guideline(), /PO mode \(refining and creating user stories\):\n- follows the Jira projects: ENG, SHOP/);
});
