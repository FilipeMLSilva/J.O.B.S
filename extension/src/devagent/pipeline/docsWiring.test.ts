// The docs step's production wiring passes the sidecar's cut report through, so a source the model saw only in part is said.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDocsClosing } from './docsWiring.js';

function closing(answer: unknown) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const sidecar = {
    async request<T = unknown>(method: string, params: unknown): Promise<T> {
      calls.push({ method, params: params as Record<string, unknown> });
      return answer as T;
    },
  };
  return { calls, docs: buildDocsClosing({ sidecar, storagePath: '/s', maxContextChars: () => 200_000 }) };
}

test('docs-update reports a cut source (shown and total characters) and none when the source went whole', async () => {
  const cut = closing({ status: 'answered', text: '# Doc', cut: [{ var: 'SOURCE_BLOCK', shownChars: 100_000, totalChars: 130_000 }] });
  assert.deepEqual(await cut.docs.update!({ file: 'src/a.ts', source: 'x', doc: '# Doc' }), { ok: true, markdown: '# Doc', cut: { shownChars: 100_000, totalChars: 130_000 } });
  const asked = cut.calls.find((c) => c.method === 'viewers/ask')!;
  assert.equal(asked.params.prompt, 'docs-update');
  assert.equal(asked.params.maxContextChars, 200_000, 'the person\'s context cap bounds what is sent');
  const whole = closing({ status: 'answered', text: '# Doc' });
  assert.deepEqual(await whole.docs.update!({ file: 'src/a.ts', source: 'x', doc: '# Doc' }), { ok: true, markdown: '# Doc' });
  const tooLarge = closing({ status: 'too_large', message: 'the current document is 150,000 characters' });
  assert.deepEqual(await tooLarge.docs.update!({ file: 'src/a.ts', source: 'x', doc: '# Doc' }), { ok: false, message: 'the current document is 150,000 characters' });
});

test('docs-update gets the structure read from the code after the source, and a J.O.B.S document gets its Structure section written again from the code', async () => {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const sidecar = {
    request: async <T,>(method: string, params: unknown): Promise<T> => {
      const p = params as Record<string, unknown>;
      calls.push({ method, params: p });
      if (method === 'docs/structure') return (p.document ? { document: `${String(p.document)}\n## Structure (read from the code)\n\nfresh\n` } : { prompt: '--- STRUCTURE of src/a.kt (Kotlin, read from the code by J.O.B.S, exact) ---\nL1 class A: extends B\n' }) as T;
      return { status: 'answered', text: '<!-- jobs-docs source=src/a.kt hash=' + '0'.repeat(64) + ' -->\n# Doc\n\n## Structure (read from the code)\n\nstale\n' } as T;
    },
  };
  const docs = buildDocsClosing({ sidecar: sidecar as never, storagePath: '<storage>' });
  const jobsDoc = '<!-- jobs-docs source=src/a.kt hash=' + '0'.repeat(64) + ' -->\n# Doc\n';
  const out = await docs.update!({ file: 'src/a.kt', source: 'class A : B()', doc: jobsDoc });
  const ask = calls.find((c) => c.method !== 'docs/structure')!;
  assert.match(JSON.stringify(ask.params), /class A : B\(\)\\n\\n--- STRUCTURE of src\/a\.kt/);
  assert.equal(calls.filter((c) => c.method === 'docs/structure').length, 2);
  assert.ok(out.ok && out.markdown.endsWith('fresh\n'), JSON.stringify(out));
  calls.length = 0;
  const own = await docs.update!({ file: 'src/a.kt', source: 'class A : B()', doc: '# The repository\'s own document\n' });
  assert.equal(calls.filter((c) => c.method === 'docs/structure').length, 1, 'a repository\'s own document keeps its own form');
  assert.ok(own.ok && own.markdown.includes('stale'));
});
