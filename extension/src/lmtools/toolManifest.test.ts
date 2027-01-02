// A structural test over the real source and manifest: the bundle registers exactly the tools `package.json` contributes.
// The planted cases show it fails when a registered tool is not contributed, and when a contributed one is never registered.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { poLmTools } from '../po/actions/adapters.js';
import { ATLASSIAN_TOOLS } from './atlassianTools.js';
import { AWS_TOOLS } from './awsTools.js';
import { LM_TOOLS } from './core.js';
import { ITSM_TOOLS } from './itsmTools.js';
import { SETUP_TOOLS } from './setupTools.js';
import { FLOW_TOOLS } from '../flows/agentTools.js';
import { contributedTools, registrationsIn, toolDrift } from './toolManifest.js';

const SRC = join(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { contributes: { languageModelTools: { name: string }[] } };

/** The tool lists a `for (const def of <NAME>)` registration may name; a name not here is a registration this test cannot see, so it fails. */
const LISTS: Record<string, readonly { name: string }[]> = {
  LM_TOOLS,
  SETUP_TOOLS,
  FLOW_TOOLS,
  ITSM_TOOLS,
  ATLASSIAN_TOOLS,
  AWS_TOOLS,
  poLmTools: poLmTools(() => undefined),
};

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(n) && !/\.test\.ts$/.test(n)) out.push(p);
  }
  return out;
}

function registeredNames(texts: readonly string[]): { names: string[]; unknownLists: string[] } {
  const names: string[] = [];
  const unknownLists: string[] = [];
  for (const t of texts) {
    const r = registrationsIn(t);
    names.push(...r.literals);
    for (const l of r.lists) {
      const defs = LISTS[l];
      if (defs) names.push(...defs.map((d) => d.name));
      else unknownLists.push(l);
    }
  }
  return { names, unknownLists };
}

const texts = walk(SRC).map((p) => readFileSync(p, 'utf8'));

test('the bundle registers exactly the language-model tools package.json contributes', { timeout: 30_000 }, () => {
  const { names, unknownLists } = registeredNames(texts);
  assert.deepEqual(unknownLists, [], 'a registration loop over a list this test does not know: add it to LISTS');
  assert.ok(names.length > 50, 'the scan sees the registrations (it is not vacuous)');
  assert.deepEqual(toolDrift(names, contributedTools(manifest)), { uncontributed: [], unregistered: [] });
});

test('planted: a registered tool the manifest does not contribute is found', { timeout: 30_000 }, () => {
  const planted = `vscode.lm.registerTool('jobs_ghostTool', { invoke() {} })`;
  const { names } = registeredNames([...texts, planted]);
  assert.deepEqual(toolDrift(names, contributedTools(manifest)).uncontributed, ['jobs_ghostTool']);
  const unknown = registeredNames([...texts, 'for (const def of GHOST_TOOLS) {\n context.subscriptions.push(vscode.lm.registerTool<X>(def.name, {}));\n}']);
  assert.deepEqual(unknown.unknownLists, ['GHOST_TOOLS']);
});

test('planted: a tool the manifest contributes but no code registers is found', { timeout: 30_000 }, () => {
  const bigger = { contributes: { languageModelTools: [...manifest.contributes.languageModelTools, { name: 'jobs_neverRegistered' }] } };
  const { names } = registeredNames(texts);
  assert.deepEqual(toolDrift(names, contributedTools(bigger)).unregistered, ['jobs_neverRegistered']);
});
