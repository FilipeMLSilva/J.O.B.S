// Found by the real-window E2E (K01): "Diff my source edits" right after Expose took 7 s in the sidecar (Windows was still
// scanning the freshly written source tree). The sidecar answers one request at a time, so the heartbeat ping queued behind it,
// two pings in a row were late, and the window showed "J.O.B.S degraded: sidecar down" plus a breakage report for the maintainers,
// with the sidecar perfectly alive. A sidecar that is busy with a request is up; a hung one is still caught once the request
// is older than the grace.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUSY_GRACE_MS, createSidecarProbe } from '../../src/degraded/probes';

function fake(busy: number | undefined) {
  const m = {
    currentState: 'ready' as const,
    pings: 0,
    busy,
    async ping() {
      m.pings += 1;
      throw new Error('no answer: the sidecar is inside a long request');
    },
    busyForMs() {
      return m.busy;
    },
  };
  return m;
}

test('a ping that cannot be answered because a request is running is not a failure', async () => {
  const m = fake(7000);
  assert.equal(await createSidecarProbe(m).check(), 'up');
  assert.equal(m.pings, 0, 'the ping is not piled up behind the running request');
});

test('a request older than the grace no longer excuses a silent sidecar', async () => {
  const m = fake(BUSY_GRACE_MS + 1);
  await assert.rejects(createSidecarProbe(m).check(), /no answer/);
  assert.equal(m.pings, 1);
});

test('with nothing running, the ping decides as before', async () => {
  const m = fake(undefined);
  await assert.rejects(createSidecarProbe(m).check(), /no answer/);
});
