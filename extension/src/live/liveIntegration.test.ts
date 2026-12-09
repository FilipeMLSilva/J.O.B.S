// B8/M2+M3 end to end: the real, freshly built `jobs-core serve` sidecar
// runs `pipeline/runLive`, calling back into the extension's handlers (fake
// ports here) over the real bridge framing — then the same run is stopped
// mid-poll through `control/stopAll`, which only works if the sidecar answers
// it while blocked waiting on the extension.

import { debugSidecarPath } from '../testFixtures/sidecarBin.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { StubModelProvider } from '../modelProvider.js';
import { SidecarManager } from '../sidecarManager.js';
import { FakeCodingAgent, FakeGitInspector, FakeTicketSource } from './fakePorts.js';
import type { AgentPollResult, CodingAgentPort, GitInspectorPort, PlanDto, TicketDto } from './ports.js';
import { LiveRunEngine, type RunUi } from './runEngine.js';
import { LIVE_METHODS } from './handlers.js';

const workspaceRoot = path.resolve(__dirname, '..', '..', '..');
const binaryPath = debugSidecarPath(workspaceRoot);

function buildJobsCore(): void {
  try {
    execFileSync('cargo', ['build', '--quiet', '-p', 'jobs-core'], { cwd: workspaceRoot, stdio: 'pipe' });
  } catch (err) {
    const output = err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr: Buffer }).stderr) : '';
    throw new Error(`cargo build -p jobs-core failed:\n${output}`);
  }
}

class SilentUi implements RunUi {
  readonly messages: string[] = [];
  async askTicketKey(): Promise<string> {
    return 'ABC-42';
  }
  async withProgress<T>(_t: string, task: (r: (m: string) => void) => Promise<T>): Promise<T> {
    return task(() => {});
  }
  info(m: string): void {
    this.messages.push(`info: ${m}`);
  }
  warn(m: string): void {
    this.messages.push(`warn: ${m}`);
  }
  error(m: string): void {
    this.messages.push(`error: ${m}`);
  }
  decisionWaiting(): void {}
  incidentReady(): void {}
  openUrl(): void {}
}

const ticket: TicketDto = {
  id: 'ABC-42',
  title: 'Add a health check',
  description: 'Add `src/health.ts` and cover it in `tests/health.test.ts`.',
  repo: 'example-org/example-repo',
  labels: [],
};

class MatchingGit extends FakeGitInspector implements GitInspectorPort {
  async diffFiles(): Promise<string[]> {
    return ['src/health.ts', 'tests/health.test.ts'];
  }
}

async function withSidecar(
  body: (ctx: { sidecar: SidecarManager; storage: string; ui: SilentUi; build: (agent: CodingAgentPort) => LiveRunEngine }) => Promise<void>,
): Promise<void> {
  buildJobsCore();
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-live-int-'));
  const sidecar = new SidecarManager({
    resolveCommand: () => ({ command: binaryPath, args: ['serve'], cwd: workspaceRoot }),
    modelProvider: new StubModelProvider(() => ({ text: 'Confirmed scope: `src/health.ts`, `tests/health.test.ts`.' })),
  });
  const ui = new SilentUi();
  const build = (agent: CodingAgentPort): LiveRunEngine => {
    const engine = new LiveRunEngine({
      sidecar,
      degraded: () => undefined,
      ui,
      storagePath: storage,
      tickets: new FakeTicketSource(ticket),
      agent,
      git: new MatchingGit(),
      // These runs exercise the hosted coding-agent path, which is opt-in (J1: the default is local).
      codeWrittenBy: () => 'coding-agent',
    });
    for (const method of LIVE_METHODS) sidecar.onSidecarRequest(method, engine.handlers[method]);
    return engine;
  };
  try {
    await sidecar.start();
    await sidecar.request('decision/init', { storagePath: storage });
    await body({ sidecar, storage, ui, build });
  } finally {
    sidecar.dispose();
    fs.rmSync(storage, { recursive: true, force: true });
  }
}

test('a live run through the real sidecar reaches a verified PR via the extension-side ports', async () => {
  await withSidecar(async ({ build, ui }) => {
    const agent = new FakeCodingAgent([{ status: 'pending' }, { status: 'pr_opened', pr_url: 'https://example.invalid/pr/9', branch: 'copilot/fix-9' }]);
    const result = await build(agent).runTicket();
    assert.deepEqual(result, { kind: 'resolved', status: 'verified', prUrl: 'https://example.invalid/pr/9' });
    assert.equal(agent.assigned.length, 1);
    assert.deepEqual(agent.assigned[0].plan.planned_files, ['src/health.ts', 'tests/health.test.ts']);
    assert.equal(agent.polled.length, 2);
    assert.match(ui.messages.join('\n'), /pull request ready for review/);
  });
});

test('Stop everything reaches a run that is blocked waiting on the extension, and the run ends stopped', async () => {
  await withSidecar(async ({ sidecar, build }) => {
    class StoppingAgent implements CodingAgentPort {
      assigned = 0;
      async assign(_t: TicketDto, _p: PlanDto): Promise<{ handle: string }> {
        this.assigned += 1;
        return { handle: 'example-org/example-repo#7' };
      }
      async poll(): Promise<AgentPollResult> {
        // While the sidecar is blocked on this very call, the user stops everything.
        await sidecar.request('control/stopAll', {});
        return { status: 'pending' };
      }
    }
    const agent = new StoppingAgent();
    const result = await build(agent).runTicket();
    assert.deepEqual(result, { kind: 'resolved', status: 'stopped' });
    assert.equal(agent.assigned, 1);
    const status = await sidecar.request<{ stopped: boolean; runningCount: number }>('control/status', {});
    assert.deepEqual(status, { stopped: true, runningCount: 0 });
    // And nothing starts again until the user resumes.
    const again = await build(new FakeCodingAgent()).runTicket();
    assert.equal(again.kind, 'refused');
  });
});

test('in PO mode the real sidecar refuses a live run and never reaches the ports', async () => {
  await withSidecar(async ({ sidecar, storage, build, ui }) => {
    await sidecar.request('mode/init', { storagePath: storage });
    const set = await sidecar.request<{ ok: boolean }>('mode/set', { mode: 'po' });
    assert.equal(set.ok, true);
    const agent = new FakeCodingAgent();
    const result = await build(agent).runTicket();
    assert.equal(result.kind, 'refused');
    assert.match(ui.messages.join('\n'), /PO mode/);
    assert.equal(agent.assigned.length, 0);
  });
});
