// M3 breakpoint (the design notes, A2): spawn the real, freshly built
// `jobs-core serve` binary (not the Node fixture sidecarManager.test.ts
// uses for its fast unit tests) and prove two numbers: 0 lost/mismatched
// across 1,000 ping round trips, and a restart-to-successful-ping time of
// at most 2 seconds after the sidecar process is killed outright. This file
// is picked up by `npm test`, which is itself one of `jobs verify`'s steps,
// so the M3 breakpoint is re-checked every time verify runs.

import { debugSidecarPath } from './testFixtures/sidecarBin.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { SidecarManager } from './sidecarManager.js';
import { StubModelProvider } from './modelProvider.js';

const workspaceRoot = path.resolve(__dirname, '..', '..');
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

/** Race one ping against a short per-attempt timeout, so a request that gets
 * orphaned on a connection that is mid-teardown cannot stall the whole
 * restart measurement — the retry loop just tries again on a fresh call. */
async function pingWithTimeout(
  manager: SidecarManager,
  nonce: number,
  timeoutMs: number,
): Promise<{ pong: boolean; nonce?: number }> {
  return Promise.race([
    manager.ping(nonce),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('ping attempt timed out')), timeoutMs)),
  ]);
}

test('real jobs-core sidecar: 1000 round trips lose nothing, and restarts within 2s of being killed', async () => {
  buildJobsCore();

  const manager = new SidecarManager({
    resolveCommand: () => ({ command: binaryPath, args: ['serve'], cwd: workspaceRoot }),
    modelProvider: new StubModelProvider(),
    backoff: { initialMs: 50, maxMs: 500, multiplier: 2, stableAfterMs: 5000 },
  });

  try {
    await manager.start();
    assert.equal(manager.currentState, 'ready');

    const total = 1000;
    let lost = 0;
    let mismatched = 0;
    for (let i = 0; i < total; i++) {
      try {
        const reply = await manager.ping(i);
        if (reply.nonce !== i) {
          mismatched++;
        }
      } catch {
        lost++;
      }
    }
    // eslint-disable-next-line no-console
    console.log(`[M3] round trips=${total} lost=${lost} mismatched=${mismatched}`);
    assert.equal(lost, 0, `expected 0 lost round trips, got ${lost}`);
    assert.equal(mismatched, 0, `expected 0 mismatched round trips, got ${mismatched}`);

    manager.killForTest('SIGKILL');
    const killedAt = Date.now();
    const deadlineMs = 2000;
    let restarted = false;
    while (Date.now() - killedAt < deadlineMs) {
      try {
        await pingWithTimeout(manager, -1, 150);
        restarted = true;
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    const restartMs = Date.now() - killedAt;
    // eslint-disable-next-line no-console
    console.log(`[M3] restart-to-ping=${restartMs}ms (budget ${deadlineMs}ms)`);
    assert.ok(restarted, `sidecar never answered a ping within ${deadlineMs}ms of being killed`);
    assert.ok(restartMs <= deadlineMs, `restart took ${restartMs}ms, over the ${deadlineMs}ms budget`);
  } finally {
    manager.dispose();
  }
});
