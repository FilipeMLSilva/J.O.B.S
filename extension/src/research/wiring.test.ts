// The sidecar adapters.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sidecarResearchReport } from './wiring.js';

function fake(answer: unknown, fail = false) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  return {
    calls,
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        calls.push({ method, params: params as Record<string, unknown> });
        if (fail) throw new Error('down');
        return answer as T;
      },
    },
  };
}
test('the research report files a closed breakage action and a trimmed console line, and never throws', async () => {
  const f = fake({}, true);
  const lines: string[] = [];
  sidecarResearchReport(f.sidecar, '<s>', (l) => lines.push(l))('docs research failed:   index\nunreadable');
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(f.calls, [{ method: 'viewers/breakage', params: { storagePath: '<s>', action: 'research-source', stage: 'scan' } }]);
  assert.deepEqual(lines, ['[jobs-research] docs research failed: index unreadable']);
});
