// The one source list. The registration slot for the Jira source, and what each profile builds.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultSources, type PipelineSourceDeps } from './pipelineSources.js';
import { resolveProfile } from './profiles.js';
import type { ResearchSource } from './sources.js';

const jira: ResearchSource = { id: 'jira-context', gather: async () => [] };
const extra: ResearchSource = { id: 'extra', gather: async () => [] };

function deps(over: Partial<PipelineSourceDeps> = {}): PipelineSourceDeps {
  return {
    sidecar: { async request<T>(): Promise<T> { return {} as T; } },
    storagePath: '<s>',
    workspaceRoot: () => '/ws',
    ask: async () => false,
    reindex: async () => undefined,
    report: () => undefined,
    ...over,
  };
}

test('without a Jira source the list is archive and docs; the Jira source goes FIRST when registered, extras LAST', () => {
  assert.deepEqual(defaultSources(deps()).map((s) => s.id), ['archive', 'docs']);
  assert.deepEqual(defaultSources(deps({ jira, extra: [extra] })).map((s) => s.id), ['jira-context', 'archive', 'docs', 'extra']);
});

test('a profile without archive or docs does not build them', () => {
  const p = { ...resolveProfile('refine'), sources: ['jira-comments'] as const };
  assert.deepEqual(defaultSources(deps({ jira }), p).map((s) => s.id), ['jira-context']);
});

test('The read-only Confluence, ITSM and AWS sources are built only when given AND listed by the profile', () => {
  const ro = { aws: () => undefined, confluence: () => undefined, itsm: { client: () => undefined } };
  assert.deepEqual(defaultSources(deps({ jira, ...ro }), 'dev').map((s) => s.id), ['jira-context', 'archive', 'docs', 'confluence', 'itsm', 'aws']);
  assert.deepEqual(defaultSources(deps(ro), 'review').map((s) => s.id), ['archive', 'docs', 'itsm', 'aws']);
  assert.deepEqual(defaultSources(deps(ro), 'refine').map((s) => s.id), ['archive', 'docs']);
  assert.deepEqual(defaultSources(deps(), 'dev').map((s) => s.id), ['archive', 'docs'], 'absent ports: not read');
});
