// E4 check: the golden Dev tickets (jobs-pipeline/tests/fixtures/golden, the
// ones that drive a ticket through the pipeline) run through the headless host
// with a fake model transport and scripted ports, against the real freshly
// built `jobs-core serve`. Each must give the fixture's outcome AND the same
// outcome as the extension path (LiveRunEngine over the extension's own
// SidecarManager with a stub model provider and the same scripted ports).

import '../../extension/src/testEnv.js'; // J19: no tracker token from the shell
import { debugSidecarPath } from '../../extension/src/testFixtures/sidecarBin.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { FakeTicketSource } from '../../extension/src/live/fakePorts.js';
import { LIVE_METHODS } from '../../extension/src/live/handlers.js';
import type { AgentPollResult, CodingAgentPort, GitInspectorPort, PlanDto, TicketDto } from '../../extension/src/live/ports.js';
import { LiveRunEngine, type RunResult, type RunUi } from '../../extension/src/live/runEngine.js';
import { StubModelProvider } from '../../extension/src/modelProvider.js';
import { SidecarManager } from '../../extension/src/sidecarManager.js';
import { runBehaviour } from './behaviours.js';
import { loadConfig } from './config.js';
import { HeadlessHost } from './host.js';
import { FakeModelTransport } from './transport.js';

const jobsRoot = path.resolve(__dirname, '..', '..');
const goldenDir = path.join(jobsRoot, 'jobs-pipeline', 'tests', 'fixtures', 'golden');
const binary = debugSidecarPath(jobsRoot);

interface Fixture {
  name: string;
  kind: string;
  via_gate?: boolean;
  ticket?: { id: string; title: string; description: string; repo: string; labels?: string[] };
  agent?: { behavior: string; branch?: string; pr_url?: string; reason?: string; cancel_on_poll?: number };
  git?: { branch_exists: boolean; commits: string[]; diff_files: string[]; diff_content: string };
  expect?: { outcome?: string; assigned?: number };
}

function loadDevFixtures(): { file: string; fx: Fixture }[] {
  return fs
    .readdirSync(goldenDir)
    .filter((f) => /^\d+_.*\.json$/.test(f))
    .map((file) => ({ file, fx: JSON.parse(fs.readFileSync(path.join(goldenDir, file), 'utf8').replace('{{GITHUB_PAT}}', `ghp_${'a1B2'.repeat(9)}`)) as Fixture }))
    .filter(({ fx }) => fx.kind === 'dev');
}

class ScriptedAgent implements CodingAgentPort {
  assigned = 0;
  polls = 0;
  constructor(
    private readonly spec: NonNullable<Fixture['agent']>,
    private readonly stopAll: () => Promise<unknown>,
  ) {}
  async assign(_t: TicketDto, _p: PlanDto): Promise<{ handle: string }> {
    this.assigned += 1;
    this.polls = 0;
    return { handle: `golden/sandbox-repo#${this.assigned}` };
  }
  async poll(): Promise<AgentPollResult> {
    this.polls += 1;
    if (this.spec.cancel_on_poll === this.polls) await this.stopAll();
    switch (this.spec.behavior) {
      case 'pr':
        return { status: 'pr_opened', pr_url: this.spec.pr_url ?? '', branch: this.spec.branch ?? '' };
      case 'fail':
        return { status: 'failed', reason: this.spec.reason ?? 'failed' };
      default:
        return { status: 'pending' };
    }
  }
}

class ScriptedGit implements GitInspectorPort {
  constructor(private readonly g: NonNullable<Fixture['git']>) {}
  async branchExists(): Promise<boolean> {
    return this.g.branch_exists;
  }
  async commits(): Promise<string[]> {
    return this.g.commits;
  }
  async diffFiles(): Promise<string[]> {
    return this.g.diff_files;
  }
  async diffContent(): Promise<string> {
    return this.g.diff_content;
  }
}

class QuietUi implements RunUi {
  constructor(private readonly key: string) {}
  async askTicketKey(): Promise<string> {
    return this.key;
  }
  async withProgress<T>(_t: string, task: (r: (m: string) => void) => Promise<T>): Promise<T> {
    return task(() => {});
  }
  info(): void {}
  warn(): void {}
  error(): void {}
  decisionWaiting(): void {}
  incidentReady(): void {}
  openUrl(): void {}
}

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-headless-'));
}

/** The outcome as a comparable string. */
function outcomeOf(r: RunResult): string {
  return r.kind === 'resolved' ? r.status : r.kind;
}

function expectedOutcome(fx: Fixture): string {
  const o = fx.expect?.outcome as string;
  return o === 'awaiting_decision' ? 'awaiting_decision' : o;
}

async function viaHeadless(fx: Fixture): Promise<{ outcome: string; assigned: number; exit: number }> {
  const storage = tmp();
  const config = loadConfig({ env: { JOBS_HEADLESS_STORAGEPATH: storage, JOBS_HEADLESS_WORKSPACEROOT: storage, JOBS_HEADLESS_SIDECAR: binary, JOBS_HEADLESS_TRANSPORT: 'fake', JOBS_DEV_CODEWRITTENBY: 'coding-agent' }, cwd: storage });
  let agent!: ScriptedAgent;
  const host = await HeadlessHost.start(config, {
    transport: new FakeModelTransport(),
    tickets: new FakeTicketSource(fx.ticket as TicketDto),
    git: new ScriptedGit(fx.git as NonNullable<Fixture['git']>),
    // The agent's kill-switch hook needs the sidecar, which exists only after construction.
    agent: {
      assign: (t, p, runId) => agent.assign(t, p),
      poll: () => agent.poll(),
    } as CodingAgentPort,
  });
  agent = new ScriptedAgent(fx.agent as NonNullable<Fixture['agent']>, () => host.sidecar.request('control/stopAll', {}));
  try {
    const result = await runBehaviour(host, 'run-ticket', [fx.ticket!.id]);
    return { outcome: result.outcome ?? 'none', assigned: agent.assigned, exit: result.exitCode };
  } finally {
    host.dispose();
    fs.rmSync(storage, { recursive: true, force: true });
  }
}

async function viaExtensionPath(fx: Fixture): Promise<{ outcome: string; assigned: number }> {
  const storage = tmp();
  const sidecar = new SidecarManager({
    resolveCommand: () => ({ command: binary, args: ['serve'], cwd: jobsRoot }),
    modelProvider: new StubModelProvider((p) => ({ text: p.prompt })),
  });
  try {
    await sidecar.start();
    await sidecar.request('decision/init', { storagePath: storage });
    const agent = new ScriptedAgent(fx.agent as NonNullable<Fixture['agent']>, () => sidecar.request('control/stopAll', {}));
    const engine = new LiveRunEngine({
      sidecar,
      degraded: () => undefined,
      ui: new QuietUi(fx.ticket!.id),
      storagePath: storage,
      tickets: new FakeTicketSource(fx.ticket as TicketDto),
      agent,
      git: new ScriptedGit(fx.git as NonNullable<Fixture['git']>),
      budget: () => ({ maxModelRequestsPerRun: 25, maxModelRequestsPerDay: 300 }),
      maxContextChars: () => 48000,
      // The fixtures script the hosted coding agent; since F4 the default writer is the local developer.
      codeWrittenBy: () => 'coding-agent',
    });
    for (const method of LIVE_METHODS) sidecar.onSidecarRequest(method, engine.handlers[method]);
    const result = await engine.runTicket();
    return { outcome: outcomeOf(result), assigned: agent.assigned };
  } finally {
    sidecar.dispose();
    fs.rmSync(storage, { recursive: true, force: true });
  }
}

function buildCore(): void {
  execFileSync('cargo', ['build', '--quiet', '-p', 'jobs-core'], { cwd: jobsRoot, stdio: 'pipe' });
}

const fixtures = loadDevFixtures();

test('there are Dev golden tickets to run', () => {
  assert.ok(fixtures.length >= 8, `expected at least 8 dev golden tickets, found ${fixtures.length}`);
});

buildCore();
for (const { file, fx } of fixtures) {
  test(`golden ${file}: headless host matches the fixture and the extension path`, async () => {
    const headless = await viaHeadless(fx);
    const extension = await viaExtensionPath(fx);
    // `pipeline/runLive` always runs through the DecisionGate (the Rust golden test drives some
    // fixtures through the bare DevPipeline). A first failure there becomes a decision for the
    // human instead of a terminal `failed`/`secret_blocked`; those fixtures are held to the
    // extension path, and must still never reach `verified`.
    const bare = !fx.via_gate && ['failed', 'secret_blocked'].includes(expectedOutcome(fx));
    if (bare) {
      assert.notEqual(headless.outcome, 'verified', 'a blocked run must never verify');
    } else {
      assert.equal(headless.outcome, expectedOutcome(fx), 'headless outcome vs fixture');
      assert.equal(headless.assigned, fx.expect?.assigned, 'headless assigned count vs fixture');
    }
    assert.deepEqual(headless, { ...extension, exit: headless.exit }, 'headless vs extension path');
  });
}
