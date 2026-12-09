// Where the roster shows up. The Mechanism view's roster rows and the Adaptive / Hardline names, the Settings page name,
// and the contributed commands that open them. (Home's cards and state text went with Home in 2.2.0.)

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BUILT_IN_MECHANISM, EXPOSED_MECHANISM } from '../mechanism/fixtures.js';
import { buildMechanismHtml } from '../mechanism/html.js';
import { deriveMechanismView } from '../mechanism/model.js';
import { HARNESS_UI } from '../ui/harness.js';
import { buildSettingsHtml, mechanismName } from '../wizard/settingsHtml.js';
import { buildDefs } from '../wizard/settingsModel.js';
import { COMMANDS } from '../chat/core.js';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { commands: { command: string; title: string }[]; chatParticipants: { commands: { name: string }[] }[] } };

const ROWS = [
  { repo: 'acme/web', agent: 'stack-a', source: 'default' as const },
  { repo: 'acme/svc', agent: 'svc-agent', source: 'yours' as const },
];

test('Mechanism view: Adaptive names the blanket and tags the integrated agent; Hardline says they were adopted', () => {
  const adaptive = deriveMechanismView(BUILT_IN_MECHANISM, undefined, undefined, undefined, { rows: ROWS, blanketOn: true });
  assert.equal(adaptive.mechanismName, 'Adaptive Mechanism');
  assert.deepEqual(adaptive.roster.map((r) => [r.repo, r.agent, r.tag]), [['acme/web', 'stack-a', 'J.O.B.S default'], ['acme/svc', 'svc-agent', 'yours, integrated']]);
  assert.match(adaptive.rosterNote, /blanket is on/);
  const hardline = deriveMechanismView(EXPOSED_MECHANISM, undefined, undefined, undefined, { rows: ROWS, blanketOn: false });
  assert.equal(hardline.mechanismName, 'Hardline Mechanism');
  assert.equal(hardline.roster[1]!.tag, 'adopted from yours');
  assert.match(hardline.rosterNote, /new files in Diff my source edits/);
  const html = buildMechanismHtml(adaptive, HARNESS_UI);
  assert.doesNotMatch(html, /data-mechanism=/, 'the name chip by the title is gone; the marker line is the one statement (the name stays in the view model and in Settings)');
  assert.match(html, /id="roster"/);
  assert.match(html, /data-roster-repo="acme\/svc"[\s\S]*svc-agent[\s\S]*yours, integrated/);
  assert.doesNotMatch(buildMechanismHtml(hardline, HARNESS_UI), /Hardline Mechanism</);
  assert.match(buildMechanismHtml(deriveMechanismView(BUILT_IN_MECHANISM), HARNESS_UI), /Pick agents per repo in J\.O\.B\.S: Agents/, 'with no roster given the view still renders');
});

test('Settings page names the mechanism', () => {
  const store = { read: (k: string) => ({ value: k === 'jobs.expose.enabled' ? false : undefined, source: 'default' as const }), write: async () => undefined } as never;
  assert.equal(mechanismName(false), 'Adaptive Mechanism');
  assert.equal(mechanismName(true), 'Hardline Mechanism');
  assert.match(buildSettingsHtml(buildDefs(pkg as never), store, HARNESS_UI, { exposed: false }), /<strong id="mech-name">Adaptive Mechanism<\/strong>/);
  assert.match(buildSettingsHtml(buildDefs(pkg as never), store, HARNESS_UI, { exposed: true }), /<strong id="mech-name">Hardline Mechanism<\/strong>/);
});

test('the roster commands are contributed', () => {
  for (const id of ['jobs.openAgents', 'jobs.newAgent', 'jobs.turnOff', 'jobs.turnOn', 'jobs.restorePreviousCopilot']) {
    assert.ok(pkg.contributes.commands.some((c) => c.command === id), `${id} contributed`);
  }
});

test('@jobs /agents is declared in package.json and in the chat commands', () => {
  assert.ok(COMMANDS.some((c) => c.name === 'agents'));
  assert.ok(pkg.contributes.chatParticipants[0]!.commands.some((c) => c.name === 'agents'));
});
