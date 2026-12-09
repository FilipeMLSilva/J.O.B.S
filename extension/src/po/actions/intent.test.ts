// Hardline 1 (both ways): the intent is written by a person only. No action, command or tool takes or writes intent text from a model;
// the human-intent port is separate and is not exposed as a tool. Hardline 2 and 4 (consent; no write in Dev mode) are pinned in registry.test.ts and
// repeated here in their two-way form.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { poLmTools } from './adapters.js';
import { PO_ACTIONS } from './actions.js';
import { poRig } from './fakes.js';
import { checkParams, consentFor } from './registry.js';
import type { HumanIntentPort, PoActionDef } from './types.js';

/** The only thing that may write an intent: typed, or the person's own chat messages quoted. */
class TestHumanIntent implements HumanIntentPort {
  readonly written: { key: string; text: string; source: string }[] = [];
  record(key: string, text: string, source: 'typed' | 'chat-quote'): void {
    if (source !== 'typed' && source !== 'chat-quote') throw new Error('an intent is only ever typed or quoted from the person\'s own chat');
    this.written.push({ key, text, source });
  }
}

const dir = __dirname;
const sources = (): { file: string; text: string }[] =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((file) => ({ file, text: readFileSync(join(dir, file), 'utf8') }));

const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('no action takes a parameter that could carry an intent, and every action refuses one passed anyway', async () => {
  for (const d of PO_ACTIONS) {
    for (const name of Object.keys(d.params)) assert.doesNotMatch(name, /intent|purpose|goal|why/i, `${d.id}.${name}`);
    const r = checkParams(d, { key: 'SHOP-1', draftId: 'Ticket #1', gapId: 'g', answer: 'yes', changeId: 'c', text: 'x', intent: 'Make it faster', originalIntent: 'x' });
    assert.equal(r.ok, false, d.id);
  }
});

test('control (the other way): a parameter that IS in an action\'s list is accepted, so the refusal above comes from the list and not from a blanket ban', () => {
  const withIntent = { params: { key: { type: 'string', required: true, description: 'k' }, intent: { type: 'string', description: 'x' } } } as Pick<PoActionDef, 'params'>;
  const r = checkParams(withIntent, { key: 'SHOP-1', intent: 'Make it faster' });
  assert.deepEqual(r.ok && r.params, { key: 'SHOP-1', intent: 'Make it faster' });
});

test('the registry\'s ports hold no intent port, no op writes an intent, and no non-test file of the actions touches the human-intent port', () => {
  const rig = poRig();
  assert.deepEqual(Object.keys(rig.ports).filter((k) => /intent/i.test(k)), []);
  for (const { file, text } of sources()) {
    if (file === 'types.ts') continue; // the port is DECLARED there, beside the rule that nothing is built over it
    // (a sentence that TELLS the model the intent is not its to write is fine; an identifier, a property or a call is not)
    assert.doesNotMatch(code(text), /HumanIntentPort|intent(?!Confirmed\b)\w*\s*[:=(.]/i, `${file} must not touch the intent`);
  }
  const types = code(readFileSync(join(dir, 'types.ts'), 'utf8')).replace(/\r/g, '');
  const ports = /export interface PoActionPorts \{[\s\S]*?\n\}/.exec(types)?.[0] ?? '';
  const ops = /export type PoWriteOp =[\s\S]*?;\n/.exec(types)?.[0] ?? '';
  assert.ok(ports.length > 50 && ops.length > 50);
  assert.doesNotMatch(ports, /intent/i);
  assert.doesNotMatch(ops, /intent/i);
});

test('no command and no chat tool is built over the intent: not in the registry\'s tools, not in package.json', () => {
  const tools = poLmTools(() => undefined);
  assert.equal(tools.filter((t) => /intent/i.test(t.name)).length, 0);
  const pkg = JSON.parse(readFileSync(join(dir, '..', '..', '..', 'package.json'), 'utf8')) as {
    contributes: { commands: { command: string }[]; languageModelTools: { name: string; toolReferenceName: string; inputSchema: { properties?: Record<string, unknown> } }[] };
  };
  assert.equal(pkg.contributes.commands.filter((c) => /intent/i.test(c.command)).length, 0);
  for (const t of pkg.contributes.languageModelTools) {
    assert.doesNotMatch(`${t.name} ${t.toolReferenceName}`, /intent/i);
    assert.deepEqual(Object.keys(t.inputSchema.properties ?? {}).filter((k) => /intent/i.test(k)), [], t.name);
  }
});

test('the human-intent port is the one way in (control): typed and quoted-chat intents are recorded, anything else is refused', () => {
  const p = new TestHumanIntent();
  p.record('SHOP-1', 'I want to create a ticket to keep a basket for 7 days', 'typed');
  p.record('SHOP-1', 'keep it for a week', 'chat-quote');
  assert.equal(p.written.length, 2);
  assert.throws(() => p.record('SHOP-1', 'x', 'model' as never));
});

test('hardline 2, both ways: a Jira write needs consent for its own text (without: refused and nothing written; with: written once)', async () => {
  const rig = poRig();
  const p = { key: 'SHOP-1', text: 'Seven days.' };
  const text = PO_ACTIONS.find((d) => d.id === 'quickReply')!.confirm(p);
  assert.equal((await rig.registry.invoke('quickReply', p, { origin: 'tool' })).ok, false);
  assert.equal(rig.writes.length, 0);
  assert.equal((await rig.registry.invoke('quickReply', p, { origin: 'tool', consent: consentFor('tool-confirmation', text) })).ok, true);
  assert.equal(rig.writes.length, 1);
});

test('hardline 4, both ways: in Dev mode a consented write is refused; in PO mode the same call writes', async () => {
  const p = { key: 'SHOP-1', add: ['basket'] };
  const text = PO_ACTIONS.find((d) => d.id === 'setLabels')!.confirm(p);
  const call = { origin: 'panel' as const, consent: consentFor('panel-click', text) };
  const dev = poRig({ mode: 'dev' });
  const refused = await dev.registry.invoke('setLabels', p, call);
  assert.ok(!refused.ok && refused.refusal === 'dev-mode');
  assert.equal(dev.writes.length, 0);
  const po = poRig({ mode: 'po' });
  assert.equal((await po.registry.invoke('setLabels', p, call)).ok, true);
  assert.equal(po.writes.length, 1);
});
