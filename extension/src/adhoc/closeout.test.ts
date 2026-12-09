//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DocsOutcome } from '../devagent/pipeline/docsStep.js';
import { closeOut, type CloseoutPorts } from './closeout.js';

function ports(o: { dirty?: string[]; checks?: boolean; docs?: DocsOutcome } = {}) {
  const calls: string[] = [];
  const p: CloseoutPorts = {
    uncommitted: async () => (calls.push('status'), o.dirty ?? []),
    checks: async () => (calls.push('checks'), o.checks === false ? { ok: false, detail: 'The test command `npm test` exited with code 1.' } : { ok: true, text: 'test `npm test`: passed' }),
    changed: async () => (calls.push('changed'), ['src/a.ts']),
    docs: async (scope) => (calls.push(`docs:${scope.join(',')}`), o.docs ?? { kind: 'committed', sha: 'abc', files: ['docs/generated/src/a.ts.md'], modelCalls: 1, failed: [] }),
    suggestDocsTicket: () => void calls.push('suggest'),
  };
  return { p, calls };
}

test('in order: nothing uncommitted, the checks, then the documentation of the files the work changes', async () => {
  const r = ports();
  assert.deepEqual(await closeOut('ABC-1', r.p), { ok: true, note: 'Checks: test `npm test`: passed. Documentation updated: docs/generated/src/a.ts.md.' });
  assert.deepEqual(r.calls, ['status', 'checks', 'changed', 'docs:src/a.ts']);
});

test('uncommitted files, failing checks, a declined or failed documentation: nothing goes out, and each says why', async () => {
  const dirty = ports({ dirty: ['src/a.ts', 'notes.txt'] });
  const d = await closeOut('ABC-1', dirty.p);
  assert.ok(!d.ok && /2 file\(s\) are not committed \(src\/a\.ts, notes\.txt\)/.test(d.reason));
  assert.deepEqual(dirty.calls, ['status'], 'no checks, no model request');
  const red = ports({ checks: false });
  const c = await closeOut('ABC-1', red.p);
  assert.ok(!c.ok && /The checks of ABC-1 failed, so nothing was pushed\. The test command/.test(c.reason));
  assert.ok(!red.calls.some((x) => x.startsWith('docs')), 'no documentation for work that fails its checks');
  for (const docs of [{ kind: 'declined' }, { kind: 'failed', message: 'model down' }, { kind: 'committed', sha: 'a', files: [], modelCalls: 1, failed: ['src/a.ts: empty'] }] as DocsOutcome[]) {
    const out = await closeOut('ABC-1', ports({ docs }).p);
    assert.ok(!out.ok && /nothing was pushed/.test(out.reason), docs.kind);
  }
});

test('no documentation structure: it goes out, and the documentation ticket is suggested; up to date: it goes out', async () => {
  const bare = ports({ docs: { kind: 'no-structure' } });
  const out = await closeOut('ABC-1', bare.p);
  assert.ok(out.ok && /a documentation ticket was suggested/.test(out.note));
  assert.ok(bare.calls.includes('suggest'));
  assert.ok((await closeOut('ABC-1', ports({ docs: { kind: 'skipped', reason: 'the documents of the touched files are up to date' } }).p)).ok);
});
