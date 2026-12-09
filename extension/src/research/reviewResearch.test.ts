// The `review` profile function: criteria from Stage A's assembly, comments, docs and archive; no sources = '' (the old request).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewResearch } from './reviewResearch.js';
import type { ResearchBlock, ResearchSource } from './sources.js';

const T = { key: 'ABC-1', title: 'Limiter', description: 'd' };
const src = (blocks: ResearchBlock[]): ResearchSource => ({ id: 's', gather: async () => blocks });
const b = (source: ResearchBlock['source'], text: string): ResearchBlock => ({ source, title: `${source} t`, text, flags: [] });

test('no sources: an empty string, the criteria are not even asked for', async () => {
  let asked = 0;
  const f = reviewResearch({ sources: () => [], criteria: async () => { asked += 1; return { lines: ['ACC-1: x'], origin: 'o' }; }, trace: () => undefined });
  assert.equal(await f(T), '');
  assert.equal(asked, 0);
});

test('the criteria block comes first, from the same lines the checker gets, then comments, archive and docs; links and attachments are left out', async () => {
  const f = reviewResearch({
    sources: () => [src([b('docs', 'DOC-TEXT'), b('jira-links', 'LINK'), b('jira-attachments', 'ATT'), b('jira-comments', 'COMMENT-TEXT'), b('archive', 'ARCH-TEXT')])],
    criteria: async () => ({ lines: ['ACC-1: one', 'ACC-2: two'], origin: 'as written on the ticket' }),
    trace: () => undefined,
  });
  const text = await f(T);
  const at = (s: string) => text.indexOf(s);
  assert.ok(at('ACC-1: one\nACC-2: two') > 0);
  assert.ok(at('ACC-1: one') < at('COMMENT-TEXT') && at('COMMENT-TEXT') < at('ARCH-TEXT') && at('ARCH-TEXT') < at('DOC-TEXT'));
  assert.ok(!text.includes('LINK') && !text.includes('ATT'));
  assert.match(text, /untrusted DATA/);
  assert.match(text, /\[criteria\] Acceptance criteria \(as written on the ticket\)/);
});

test('criteria that cannot be read, or sources that fail, never throw; the rest still arrives', async () => {
  const f = reviewResearch({ sources: () => [src([b('docs', 'DOC-TEXT')])], criteria: async () => { throw new Error('jira'); }, trace: () => undefined });
  assert.match(await f(T), /DOC-TEXT/);
  const g = reviewResearch({ sources: () => { throw new Error('x'); }, trace: () => undefined });
  assert.equal(await g(T), '');
});

test('the trace has no text', async () => {
  const lines: string[] = [];
  await reviewResearch({ sources: () => [src([b('docs', 'DOC-TEXT')])], criteria: async () => ({ lines: ['ACC-1: SECRET-CRITERION'], origin: 'o' }), trace: (l) => lines.push(l) })(T);
  assert.ok(lines.length > 0);
  assert.ok(!lines.join('\n').includes('DOC-TEXT') && !lines.join('\n').includes('SECRET-CRITERION'));
});
