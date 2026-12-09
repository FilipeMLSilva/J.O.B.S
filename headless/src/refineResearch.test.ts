// M5(c): the headless backlog refiner reads the same `refine` research as the editor (Jira context, archive, docs index), through the one
// source list (`defaultSources`). The editor's "Re-index docs?" toast has no terminal twin, so nothing here asks a question.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { refineResearchSources } from './viewers.js';

const host = { sidecar: { request: async () => ({}) }, config: { storagePath: '/store', workspaceRoot: '/ws' } } as never;
const jira = { researchContext: async () => ({ comments: [], links: [], subtasks: [], attachments: [] }), attachmentText: async () => undefined } as never;

test('the refine profile\'s sources for a headless host: Jira context first, then the archive and the docs index', () => {
  const ids = refineResearchSources(host, jira, () => undefined).map((s) => s.id);
  assert.equal(ids[0], 'jira-context');
  assert.ok(ids.some((id) => /archive/.test(id)) && ids.some((id) => /docs/.test(id)), ids.join(', '));
  assert.equal(ids.length, 3);
});

test('backlogRefinerFor hands the refiner those sources (the old behaviour had none)', () => {
  const src = readFileSync(join(__dirname, 'viewers.ts'), 'utf8');
  assert.match(src, /defaultSources\([\s\S]{0,900}'refine'/, 'the refine profile, not another');
  assert.match(src, /new BacklogRefiner\(\{[\s\S]{0,400}research: \{ sources: \(\) => refineResearchSources\(/);
});
