// Step engine tests, plus the M2 breakpoint: "5/5 proofs pass against the
// mock + fakes (Copilot, global instructions, gh, Jira, Confluence); a
// planted bad token makes Verify fail and point to the Jira step." Copilot,
// global instructions and gh are exercised with fakes here (their own real
// integration proofs — vscode.lm, a real gh binary — belong at work, per
// F0/A5); Jira and Confluence go through J.O.B.S's own clients (the
// connector is gone), faked here (their wire is proved in jira/ and confluence/).

import '../testEnv.js'; // J19: no tracker token from the shell
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STEP_IDS, type ProofResult } from './types.js';
import { WizardEngine, type WizardPaths, type WizardPorts } from './engine.js';
import { FakeConfluence } from '../confluence/fakeConfluence.js';
import type { ConnectionTargets } from './engine.js';
import { engineMethodFor, verifyPassed } from './methods.js';
import {
  FakeCommandRunner,
  FakeCopilotPort,
  FakeProbePromptPort,
  FakeFsPort,
  FakeInstructionsConfigPort,
  FakeSecretInputPort,
  FakeSetupHost,
  fixedCopilotChatDetector, fakeJiraFor, gitResponder } from './fakePorts.js';
import type { CommandRunner } from './ports.js';

const TARGETS: ConnectionTargets = {
  jira: { url: 'https://jira.example.com' },
  confluence: { url: 'https://confluence.example.com', tokenId: 'atlassian-token' },
};

const paths: WizardPaths = {
  mcpConfigPath: '/store/mcp.json',
  scanInstructionsHintPath: '/store/jobs.instructions.md',
  modeSettingsPath: '/store/mode.json',
  memorySettingsPath: '/store/memory.json',
};

function ghResponse(command: string, args: string[]): { code: number; stdout: string; stderr: string } | undefined {
  if (command === 'gh' && args[0] === 'auth') return { code: 0, stdout: '', stderr: 'Logged in to github.com' };
  if (command === 'gh' && args[0] === 'repo') return { code: 0, stdout: 'orders-api\n', stderr: '' };
  if (command === 'gh' && args[0] === '--version') return { code: 0, stdout: 'gh version 2.62.0\n', stderr: '' };
  return undefined;
}

function ghRunner(): FakeCommandRunner {
  return new FakeCommandRunner(ghResponse);
}

function buildPorts(token: string): WizardPorts {
  return {
    runner: ghRunner(),
    fs: new FakeFsPort(),
    detectCopilotChat: fixedCopilotChatDetector(true),
    copilot: new FakeCopilotPort(undefined, { text: 'ok', latencyMs: 500 }),
    probePrompt: new FakeProbePromptPort(),
    instructionsConfig: new FakeInstructionsConfigPort(),
    jira: fakeJiraFor({ badTokens: ['bad-token'] }),
    confluence: (url) => new FakeConfluence({ url }),
    secrets: new FakeSecretInputPort(token),
  };
}

async function driveThroughAtlassian(engine: WizardEngine, ports: WizardPorts): Promise<void> {
  await engine.scan();
  await engine.proveCopilot();
  const { dir, filePath } = await engine.planInstructions({ userPreferences: 'Be concise.' });
  await engine.approveInstructions(true);
  (ports.instructionsConfig as FakeInstructionsConfigPort).markActive(dir);
  void filePath;
  await engine.proveInstructionsLoaded();
  await engine.proveGithub('me/orders-api');
}

test('step engine: sequences forward and back within bounds', () => {
  const engine = new WizardEngine(buildPorts('good-token'), paths);
  assert.equal(engine.currentStepId, 'scan');
  for (const _ of STEP_IDS) {
    engine.next();
  }
  assert.equal(engine.currentStepId, 'verify'); // clamped at the last step
  engine.back();
  assert.equal(engine.currentStepId, STEP_IDS[STEP_IDS.length - 2]);
  engine.goTo(0);
  assert.equal(engine.currentStepId, 'scan');
});

test('A5b breakpoint: provePromptShape is a real proof, recorded separately from verify()\'s pinned 5', async () => {
  const ports = buildPorts('good-token');
  ports.copilot = new FakeCopilotPort(undefined, { text: '{"status": "ok"}', latencyMs: 300 });
  const engine = new WizardEngine(ports, paths);

  const proof = await engine.provePromptShape();
  assert.equal(proof.ok, true, `expected 1/1 to pass: ${JSON.stringify(proof)}`);
  assert.equal(proof.proofId, 'copilot-prompt-shape');

  const recorded = engine.lastProofs.find((p) => p.proofId === 'copilot-prompt-shape');
  assert.ok(recorded, 'provePromptShape() must record its proof on the engine');

  // verify()'s own breakpoint text is "returns exactly the 5 proofs A5's
  // breakpoint counts" — A5b's proof must not silently become a 6th.
  await driveThroughAtlassian(engine, ports);
  const proofs = await engine.verify('me/orders-api', undefined, TARGETS);
  assert.equal(proofs.length, 5);
});

test('mode step: setMode/persistMode/currentMode round-trip', async () => {
  const engine = new WizardEngine(buildPorts('good-token'), paths);
  assert.equal(engine.currentMode, 'dev');
  engine.setMode('po');
  assert.equal(engine.currentMode, 'po');
  assert.match(engine.describeModeRestriction(), /cannot: use the coding agent/);
  await engine.persistMode();
});

test('M2 breakpoint: 5/5 proofs pass against fakes (Copilot, global instructions, gh) with J.O.B.S own Jira and Confluence clients (faked)', async () => {
  const ports = buildPorts('good-token');
  const engine = new WizardEngine(ports, paths);
  await driveThroughAtlassian(engine, ports);

  const proofs = await engine.verify('me/orders-api', undefined, TARGETS);
  assert.equal(proofs.length, 5);
  const failing = proofs.filter((p) => !p.ok);
  assert.deepEqual(
    failing.map((p) => p.label),
    [],
    `expected 5/5 to pass, failing: ${JSON.stringify(failing)}`,
  );

  const labels = proofs.map((p) => p.label).sort();
  assert.deepEqual(labels, ['Confluence', 'Copilot', 'GitHub', 'Global instructions', 'Jira'].sort());
});

test('M2 breakpoint: a planted bad Atlassian token makes Verify fail and points to the Jira step', async () => {
  const ports = buildPorts('bad-token');
  const engine = new WizardEngine(ports, paths);
  await driveThroughAtlassian(engine, ports);

  const proofs = await engine.verify('me/orders-api', undefined, TARGETS);
  assert.equal(proofs.length, 5);

  const jira = proofs.find((p) => p.label === 'Jira');
  assert.ok(jira, 'expected a Jira proof in the results');
  assert.equal(jira!.ok, false);
  assert.equal(jira!.stepId, 'jira', 'a failing Jira proof must point back to the Jira step');
  assert.match(jira!.detail, /401/);

  // The fake Confluence takes any token: only Jira is broken here.
  const confluence = proofs.find((p) => p.label === 'Confluence');
  assert.equal(confluence!.ok, true);

  const stillPassing = proofs.filter((p) => p.label !== 'Jira');
  assert.ok(
    stillPassing.every((p) => p.ok),
    'every other proof should still pass while only Jira is broken',
  );
});

test('D6: the health audit feeds Verify as a 6th proof, after the 5 connection proofs', async () => {
  const ports = buildPorts('good-token');
  ports.health = {
    async audit() {
      return { ok: true, summaryLine: 'J.O.B.S is healthy.', findings: [] };
    },
  };
  const engine = new WizardEngine(ports, paths);
  await driveThroughAtlassian(engine, ports);

  const proofs = await engine.verifyWithHealth('me/orders-api', undefined, TARGETS);
  assert.equal(proofs.length, 6);
  assert.equal(proofs[5]!.proofId, 'health-audit');
  assert.equal(proofs[5]!.ok, true);
  assert.ok(engine.lastProofs.some((p) => p.proofId === 'health-audit'));
  // verify() itself stays at A5's pinned 5.
  assert.equal((await engine.verify('me/orders-api', undefined, TARGETS)).length, 5);
});

test('D6: without a health port, verifyWithHealth is just the 5 proofs', async () => {
  const ports = buildPorts('good-token');
  const engine = new WizardEngine(ports, paths);
  await driveThroughAtlassian(engine, ports);
  assert.equal((await engine.verifyWithHealth('me/orders-api', undefined, TARGETS)).length, 5);
  assert.equal(await engine.proveHealth(), undefined);
});

test('M3: the webview Verify call reaches verifyWithHealth; a failed health audit fails Verify and a warning passes it', async () => {
  assert.equal(engineMethodFor('verify'), 'verifyWithHealth');
  assert.equal(engineMethodFor('scan'), 'scan', 'other methods pass through unchanged');

  const run = async (health: { ok: boolean; findings: { id: string; severity: 'ok' | 'warn' | 'fail'; label: string; detail: string }[] }) => {
    const ports = buildPorts('good-token');
    ports.health = {
      async audit() {
        return { ok: health.ok, summaryLine: 'audit', findings: health.findings };
      },
    };
    const engine = new WizardEngine(ports, paths);
    await driveThroughAtlassian(engine, ports);
    // Dispatch exactly as the panel does: webview method name -> engine method.
    const fn = (engine as unknown as Record<string, (...a: unknown[]) => Promise<ProofResult[]>>)[engineMethodFor('verify')]!;
    return fn.call(engine, 'me/orders-api', undefined, TARGETS);
  };

  const failed = await run({ ok: false, findings: [{ id: 'ledger', severity: 'fail', label: 'Decision ledger', detail: 'x' }] });
  assert.equal(failed.length, 6);
  assert.equal(failed[5]!.ok, false);
  assert.equal(verifyPassed(failed), false, 'a failed health audit fails Verify');

  const warned = await run({ ok: true, findings: [{ id: 'budget', severity: 'warn', label: 'Budget', detail: 'x' }] });
  assert.equal(warned.length, 6);
  assert.equal(verifyPassed(warned), true, 'a warning passes Verify');
});

// --- Stage I: the steps (Jira, Confluence, ITSM, Budget portal after GitHub), and the setup proposal (items 37-39 at the engine) ----

test('STEP_IDS: the connections follow GitHub in the order Jira, Confluence, ITSM, Budget portal, with setup right after copilot', () => {
  assert.deepEqual([...STEP_IDS], ['scan', 'copilot', 'setup', 'globalInstructions', 'github', 'jira', 'confluence', 'itsm', 'budget', 'aws', 'mode', 'memory', 'verify']);
  const engine = new WizardEngine(buildPorts('good-token'), paths);
  engine.goTo(2);
  assert.equal(engine.currentStepId, 'setup');
  engine.next();
  assert.equal(engine.currentStepId, 'globalInstructions');
});

function setupPorts(host: FakeSetupHost, token = 'good-token', git = gitResponder({ remote: 'origin\thttps://github.com/acme/widget-api.git (fetch)\n', log: 'ABC-12 retry the call\nABC-13 log it\n' })): WizardPorts {
  const ports = buildPorts(token);
  ports.runner = new FakeCommandRunner((command, args) => git(command, args) ?? ghResponse(command, args));
  ports.setup = host;
  return ports;
}

test('without setup ports the inspection sees no folder and no setting, and says so', async () => {
  const engine = new WizardEngine(buildPorts('good-token'), paths);
  const proposal = await engine.proposeSetup(false);
  assert.equal(engine.lastSetupFacts!.folders.length, 0);
  assert.ok(proposal.notes.some((n) => /No folder is open/.test(n.text)));
  assert.equal(proposal.choices.find((c) => c.id === 'repo')!.picked, -1);
});

test('proposeSetup reads the folder through the ports and writes NOTHING (no file, no secret)', async () => {
  const host = new FakeSetupHost();
  host.envVars.JOBS_JIRA_URL = 'https://jira.example.test';
  const ports = setupPorts(host);
  const engine = new WizardEngine(ports, paths);
  const proposal = await engine.proposeSetup(false);
  const repo = proposal.choices.find((c) => c.id === 'repo')!;
  assert.equal(repo.candidates[0]!.value, 'acme/widget-api');
  assert.equal(proposal.choices.find((c) => c.id === 'jiraProject')!.candidates[0]!.value, 'ABC');
  assert.equal(engine.lastSetupProposal, proposal);
  assert.equal((ports.fs as FakeFsPort).writes.length, 0);
  assert.equal(engine.lastSetupFacts!.jira.status, 'not-checked');
  assert.equal(engine.lastSetupFacts!.jira.tokenSaved, false);
  assert.equal((ports.jira as ReturnType<typeof fakeJiraFor>).made.length, 0, 'no Jira client without a saved token');
  const secretAsked = ports.secrets as unknown as { prompts?: unknown[] };
  assert.deepEqual(secretAsked.prompts ?? [], [], 'no token prompt');
});

test('with a saved token the Jira address is checked with it', async () => {
  const host = new FakeSetupHost();
  host.envVars.JOBS_JIRA_URL = 'https://jira.example.test';
  const ports = setupPorts(host, 'good-token');
  const engine = new WizardEngine(ports, paths);
  await engine.proposeSetup(true);
  const facts = engine.lastSetupFacts!;
  assert.equal(facts.jira.status, 'ok');
  assert.equal(facts.jira.url, 'https://jira.example.test');
  assert.deepEqual(facts.jira.projects, ['ENG']);
  assert.ok((ports.jira as ReturnType<typeof fakeJiraFor>).made.every((m) => m.token === 'good-token'));
});

test('the light model is asked only when a choice is undecided, and a failure is reported once', async () => {
  const decided = new FakeSetupHost();
  decided.withPicker = true;
  await new WizardEngine(setupPorts(decided), paths).proposeSetup(false);
  assert.equal(decided.pickerCalls.length, 0);

  const host = new FakeSetupHost();
  host.withPicker = true;
  host.folderList = ['/work/a', '/work/b'];
  const ports = buildPorts('good-token');
  const gitByFolder: CommandRunner = {
    async run(command, args, opts) {
      if (command === 'git') {
        const remote = opts?.cwd === '/work/a' ? 'acme/a' : 'acme/b';
        return { code: 0, stdout: args[0] === 'remote' ? `origin\thttps://github.com/${remote}.git (fetch)\n` : '', stderr: '' };
      }
      return ghRunner().run(command, args, opts);
    },
  };
  ports.runner = gitByFolder;
  ports.setup = host;
  host.answer = { ok: true, text: JSON.stringify({ picks: { repo: 2 }, summary: 'Your code is in the second of the two repositories found.' }) };
  const engine = new WizardEngine(ports, paths);
  const proposal = await engine.proposeSetup(false);
  assert.equal(host.pickerCalls.length, 1);
  assert.match(host.pickerCalls[0]!.FACTS_BLOCK!, /1\. acme\/a[\s\S]*2\. acme\/b/);
  assert.equal(proposal.choices.find((c) => c.id === 'repo')!.by, 'model');
  assert.deepEqual(host.reports, []);

  host.answer = new Error('model down');
  const failed = await new WizardEngine(ports, paths).proposeSetup(false);
  assert.match(failed.degraded ?? '', /model call failed/);
  assert.deepEqual(host.reports, ['model']);
  assert.equal(failed.choices.find((c) => c.id === 'repo')!.candidates[failed.choices.find((c) => c.id === 'repo')!.picked]!.value, 'acme/a');
});
