// Runs the research engine over the research world. Test/rig code. The story checker is the REAL one (the debug `jobs-core` sidecar's `po/detect`),
// the gathering is the real five sources over a real temporary checkout, the Jira and Confluence are the fakes; only the model is a stand-in.

import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { StubModelProvider } from '../../../modelProvider.js';
import { SidecarManager } from '../../../sidecarManager.js';
import { debugSidecarPath } from '../../../testFixtures/sidecarBin.js';
import { sidecarAcChecker, type AcChecker } from '../acChecker.js';
import { MemoryRunStore, ResearchRun, type RunDeps } from '../run.js';
import type { ResearchModel } from '../synthesis.js';
import type { RunSnapshot } from '../types.js';
import type { ResearchWorld } from './researchWorld.js';

const workspaceRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');

/** The real story-checker sidecar (built first), shared by every run of a test file. */
export class RealChecker {
  private manager: SidecarManager | undefined;
  checker: AcChecker | undefined;

  async start(): Promise<AcChecker> {
    try {
      execFileSync('cargo', ['build', '--quiet', '-p', 'jobs-core'], { cwd: workspaceRoot, stdio: 'pipe' });
    } catch (err) {
      const output = err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr: Buffer }).stderr) : '';
      throw new Error(`cargo build -p jobs-core failed:\n${output}`);
    }
    this.manager = new SidecarManager({
      resolveCommand: () => ({ command: debugSidecarPath(workspaceRoot), args: ['serve'], cwd: workspaceRoot }),
      modelProvider: new StubModelProvider(() => {
        throw new Error('po/detect must never ask a model');
      }),
      backoff: { initialMs: 50, maxMs: 500, multiplier: 2, stableAfterMs: 5000 },
    });
    await this.manager.start();
    this.checker = sidecarAcChecker(this.manager);
    return this.checker;
  }

  stop(): void {
    this.manager?.dispose();
  }
}

export interface WorldRun {
  snapshot: RunSnapshot;
  run: ResearchRun;
  store: MemoryRunStore;
  log: string[];
}

export async function runWorld(world: ResearchWorld, model: ResearchModel | undefined, ac: AcChecker | undefined, over: Partial<RunDeps> = {}): Promise<WorldRun> {
  const store = new MemoryRunStore();
  const log: string[] = [];
  const run = new ResearchRun({
    ticket: world.ticket,
    repos: world.known,
    sync: true,
    runner: world.runner,
    jira: world.jira,
    confluence: { reader: world.confluence, spaces: ['SHOP'], hasToken: () => true },
    ...(model ? { model } : {}),
    ...(ac ? { acChecker: ac } : {}),
    store,
    log: (l) => log.push(l),
    ...over,
  });
  const snapshot = await run.start();
  return { snapshot, run, store, log };
}
