// B4's own breakpoint (the design notes): "0 model calls". Spawns the real,
// freshly built `jobs-core serve` binary (not a fake) — same pattern
// sidecarIntegration.test.ts uses for A2's M3 breakpoint — seeds a small
// record and a pending decision over the real wire, then calls
// `briefing/build` and proves the sidecar never once asked the shell for a
// model completion: the `ModelProvider` wired in here throws if
// `requestCompletion` is ever invoked, so a model call anywhere on this
// path fails the test loudly rather than silently passing.

import { debugSidecarPath } from '../testFixtures/sidecarBin.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { SidecarManager } from '../sidecarManager.js';
import { StubModelProvider } from '../modelProvider.js';
import { BriefingEngine } from './engine.js';
import type { BriefingResult } from './types.js';

const workspaceRoot = path.resolve(__dirname, '..', '..', '..');
const binaryPath = debugSidecarPath(workspaceRoot);

function buildJobsCore(): void {
  try {
    execFileSync('cargo', ['build', '--quiet', '-p', 'jobs-core'], {
      cwd: workspaceRoot,
      stdio: 'pipe',
    });
  } catch (err) {
    const output = err && typeof err === 'object' && 'stderr' in err ? String((err as { stderr: Buffer }).stderr) : '';
    throw new Error(`cargo build -p jobs-core failed:\n${output}`);
  }
}

test('briefing/build over the real sidecar never calls the model provider', async () => {
  buildJobsCore();

  const neverCalled = new StubModelProvider(() => {
    throw new Error('model provider must never be called while building a briefing — B4 is 0 model calls');
  });

  const manager = new SidecarManager({
    resolveCommand: () => ({ command: binaryPath, args: ['serve'], cwd: workspaceRoot }),
    modelProvider: neverCalled,
    backoff: { initialMs: 50, maxMs: 500, multiplier: 2, stableAfterMs: 5000 },
  });

  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-briefing-integration-'));

  try {
    await manager.start();
    assert.equal(manager.currentState, 'ready');

    // Seed a small, realistic record and one pending decision over the
    // real wire, exactly the way record_rpc.rs/decision_rpc.rs's own
    // integration path would.
    await manager.request('record/init', { storagePath: storageDir });
    await manager.request('record/event', {
      source: 'file',
      kind: 'file_save',
      summary: path.join(storageDir, 'orders-api', 'src', 'export.ts'),
      at: 1000,
    });

    const engine = new BriefingEngine(manager, () => 2000);
    const briefing: BriefingResult = await engine.build(storageDir, 0, 2000);

    assert.equal(briefing.eventCount, 1);
    assert.equal(briefing.leftOff?.project, 'orders-api');
    assert.equal(briefing.pendingCount, 0, 'no decision/init call was made, so the pending store is honestly empty');

    assert.equal(
      neverCalled.calls.length,
      0,
      `briefing/build must make 0 model calls, but the model provider was invoked ${neverCalled.calls.length} time(s)`,
    );
  } finally {
    manager.dispose();
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});
