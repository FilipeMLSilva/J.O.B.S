// /M2: the typed catalogue covers every contributed command, every language-model tool and every PO action, and the resolver gives a run only the
// tools its capabilities grant. The planted cases show each gate FAILS on a missing entry (the gate is not vacuous).

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PO_ACTIONS } from '../po/actions/actions.js';
import { CATALOGUE, coverageGaps, type CatalogueEntry } from './catalogue.js';
import { COMMAND_GRANT, TIMER_FILES_NOT_TRIGGERS, TOOL_GRANT, TRIGGERS, UI_COMMANDS } from './capabilityTable.js';
import { isPoDoor, scanHandlers } from './genHandlers.js';
import handlers from './handlers.generated.json';
import { UnknownCapabilityError, toolNamesFor, toolsFor } from './resolver.js';
import { CAPABILITIES, WRITE_CAPABILITIES, isCapability } from './types.js';

const SRC = join(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(SRC, '..', 'package.json'), 'utf8')) as { contributes: { commands: { command: string }[]; languageModelTools: { name: string }[] } };
const real = {
  commands: manifest.contributes.commands.map((c) => c.command),
  tools: manifest.contributes.languageModelTools.map((t) => t.name),
  poActionIds: PO_ACTIONS.map((d) => d.id as string),
};
const T = { timeout: 30_000 };

test('the catalogue covers every contributed command, every language-model tool and every PO action', T, () => {
  assert.ok(real.commands.length > 150 && real.tools.length > 80 && real.poActionIds.length > 40, 'the real lists are read (not vacuous)');
  assert.deepEqual(coverageGaps(CATALOGUE, real), { commands: [], tools: [], poActions: [], duplicates: [] });
});

test('planted: a command, a tool and a PO action with no catalogue entry are each found', T, () => {
  const without = (id: string): CatalogueEntry[] => CATALOGUE.filter((e) => e.id !== id);
  assert.deepEqual(coverageGaps(without('jobs.showStatus'), real).commands, ['jobs.showStatus']);
  assert.deepEqual(coverageGaps(without('jobs_secretScan'), real).tools, ['jobs_secretScan']);
  assert.deepEqual(coverageGaps(without('po:closeTicket'), real).poActions, ['closeTicket']);
  assert.deepEqual(coverageGaps(CATALOGUE, { ...real, commands: [...real.commands, 'jobs.neverListed'] }).commands, ['jobs.neverListed']);
  assert.equal(coverageGaps([...CATALOGUE, CATALOGUE[0]!], real).duplicates.length, 1);
});

test('the table has no stale key: every command and tool it names is contributed', T, () => {
  const cmds = new Set(real.commands);
  const tools = new Set(real.tools);
  assert.deepEqual([...Object.keys(COMMAND_GRANT), ...UI_COMMANDS].filter((c) => !cmds.has(c)), []);
  assert.deepEqual(Object.keys(TOOL_GRANT).filter((t) => !tools.has(t)), []);
  assert.equal(new Set([...Object.keys(COMMAND_GRANT), ...UI_COMMANDS]).size, Object.keys(COMMAND_GRANT).length + UI_COMMANDS.length, 'no command is in both lists');
});

test('every entry has a closed-list capability (or ungranted) and a real handler location', T, () => {
  for (const e of CATALOGUE) {
    assert.ok(e.capability === 'ungranted' || isCapability(e.capability), `${e.id}: ${e.capability}`);
    assert.notEqual(e.handler, 'unlocated', `${e.id} has no located handler: rerun genHandlers.ts`);
    if (!e.handler.startsWith('reserved') && !e.handler.startsWith('contract')) assert.ok(statSync(join(SRC, e.handler)).isFile(), `${e.id}: ${e.handler} does not exist`);
  }
  assert.equal(new Set(CATALOGUE.map((e) => `${e.kind}|${e.id}`)).size, CATALOGUE.length);
});

test('handlers.generated.json is current (rescanned)', T, () => {
  const fresh = scanHandlers(real.commands, real.tools, isPoDoor);
  assert.deepEqual(handlers, fresh, 'stale: run `node --import tsx src/contract/genHandlers.ts` from extension/');
});

test('no capability reaches git push, gh, a terminal or the network; no PO local or nav action is grantable', T, () => {
  assert.ok(!CAPABILITIES.some((c) => /push|gh|shell|terminal|network|merge/.test(c)));
  for (const e of CATALOGUE.filter((x) => x.kind === 'po-action')) {
    const kind = PO_ACTIONS.find((d) => `po:${d.id}` === e.id)!.kind;
    assert.equal(e.capability, kind === 'write' ? 'jira.write' : 'ungranted', e.id);
  }
  for (const c of ['jobs_postReview', 'jobs_answerGate', 'jobs_startPipeline']) assert.equal(CATALOGUE.find((e) => e.id === c)!.capability, 'ungranted', c);
});

test('triggers: every setInterval file is a named trigger or named as not one; every trigger file exists', T, () => {
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.ts$/.test(n) && !/\.test\.ts$/.test(n) && /setInterval\(/.test(readFileSync(p, 'utf8'))) files.push(p.slice(SRC.length + 1).replace(/\\/g, '/'));
    }
  };
  walk(SRC);
  const known = new Set([...TRIGGERS.map((t) => t.file), ...TIMER_FILES_NOT_TRIGGERS]);
  assert.deepEqual(files.filter((f) => !known.has(f) && !f.startsWith('contract/')), [], 'a new timer file: add it to TRIGGERS or TIMER_FILES_NOT_TRIGGERS');
  for (const t of TRIGGERS) assert.ok(statSync(join(SRC, t.file)).isFile(), t.file);
  assert.ok(CATALOGUE.filter((e) => e.kind === 'trigger').length >= 8);
});

// ---- M2: the resolver -------------------------------------------------------------------------------------------------------------------------------------

test('resolver: an empty grant gives only submit', T, () => {
  assert.deepEqual(toolNamesFor([]), ['jobs_submit']);
});

test('resolver: aws.read never yields an aws.write tool, and the answer is exact, sorted and deterministic', T, () => {
  const names = toolNamesFor(['aws.read']);
  assert.deepEqual(names, ['jobs_awsLogs', 'jobs_awsRun', 'jobs_awsWhoAmI', 'jobs_submit']);
  assert.ok(!names.includes('jobs_awsWrite'));
  assert.deepEqual(toolNamesFor(['aws.write']), ['jobs_awsWrite', 'jobs_submit']);
  assert.deepEqual(toolNamesFor(['aws.read', 'aws.read']), names, 'duplicates do not change it');
  assert.deepEqual(toolNamesFor(['aws.read', 'read.ticket']), toolNamesFor(['read.ticket', 'aws.read']), 'order does not change it');
  assert.deepEqual(names, [...names].sort());
});

test('resolver: an unknown capability is refused, not ignored', T, () => {
  assert.throws(() => toolsFor(['aws.read', 'git.push']), UnknownCapabilityError);
  assert.throws(() => toolsFor(['terminal']), /not a capability/);
  assert.throws(() => toolsFor(['']), UnknownCapabilityError);
});

test('resolver: no tool is returned for a capability that was not granted; ungranted tools are never returned', T, () => {
  for (const cap of CAPABILITIES) {
    for (const e of toolsFor([cap])) assert.ok(e.capability === cap || e.capability === 'submit', `${cap} yielded ${e.id} (${e.capability})`);
  }
  const all = toolsFor([...CAPABILITIES]);
  assert.ok(all.every((e) => e.capability !== 'ungranted'));
  assert.ok(!all.some((e) => e.id === 'jobs_postReview'));
  assert.ok(WRITE_CAPABILITIES.every((c) => isCapability(c)));
});

// 
test('M6: Confluence has its own capabilities (read and write), and its tools are mapped to them, not to jira.read', T, () => {
  assert.ok(CAPABILITIES.includes('confluence.read') && CAPABILITIES.includes('confluence.write'));
  assert.ok(WRITE_CAPABILITIES.includes('confluence.write') && !WRITE_CAPABILITIES.includes('confluence.read'));
  for (const id of ['jobs_confluenceSearch', 'jobs_confluenceRead']) assert.equal(CATALOGUE.find((e) => e.id === id)!.capability, 'confluence.read', id);
  assert.equal(CATALOGUE.find((e) => e.id === 'jobs.confluence.whoami')!.capability, 'confluence.read');
  assert.ok(!toolNamesFor(['jira.read']).some((n) => /confluence/i.test(n)), 'a jira.read grant no longer reaches Confluence');
  assert.ok(toolNamesFor(['confluence.read']).includes('jobs_confluenceRead'));
});

test('M6: no contract can request the "ungranted" marker: it is not a capability, the resolver refuses it, and no contract in the code lists it', T, async () => {
  assert.ok(!isCapability('ungranted') && !(CAPABILITIES as readonly string[]).includes('ungranted'));
  assert.throws(() => toolsFor(['ungranted' as never]), UnknownCapabilityError);
  const { TEST_VALIDATE_CONTRACT } = await import('../devagent/pipeline/testValidate.js');
  const { SELF_REVIEW_CONTRACT } = await import('../devagent/pipeline/selfMode.js');
  for (const c of [TEST_VALIDATE_CONTRACT, SELF_REVIEW_CONTRACT]) assert.ok(c.capabilities.every((cap) => isCapability(cap)) && !(c.capabilities as string[]).includes('ungranted'), c.id);
  // every source file that declares a contract names no 'ungranted' capability
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? (n === 'node_modules' ? [] : walk(join(d, n))) : n.endsWith('.ts') && !n.endsWith('.test.ts') ? [join(d, n)] : []));
  for (const f of walk(SRC)) {
    const src = readFileSync(f, 'utf8');
    if (!/ActionContract</.test(src) || /capabilityTable|catalogue|resolver|types\.ts|schema/.test(f)) continue;
    assert.doesNotMatch(src, /capabilities:\s*\[[^\]]*'ungranted'/, f);
  }
});
