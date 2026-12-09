// M-3: the cockpit's top bar replaced the J.O.B.S status bar items. Mode, state, Home entry and the chat-context
// readout are gone; the budget item stays behind `jobs.statusBar.budget`; every command they launched stays reachable.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { budgetStatusBarOn } from '../budget/statusBarSetting.js';
import { nextMode } from './engine.js';

const src = (rel: string): string => readFileSync(join(__dirname, '..', rel), 'utf8');
const code = (rel: string): string => src(rel).replace(/\/\/.*$/gm, '');

test('M-3: the mode item and the chat-context readout create no status bar item, and Home no longer exists', () => {
  assert.doesNotMatch(code('mode/statusBar.ts'), /createStatusBarItem/);
  assert.equal(existsSync(join(__dirname, '..', 'home')), false, 'Home was cut in 2.2.0');
  assert.doesNotMatch(code('context/register.ts'), /createStatusBarItem/);
  assert.doesNotMatch(code('mode/statusBar.ts'), /J\.O\.B\.S: (Dev|PO)/);
});

test('No status bar item for notifications, the inbox, autonomous mode or live mode; their commands stay', () => {
  for (const rel of ['notify/register.ts', 'inbox/panel.ts', 'autonomy/register.ts', 'expose/index.ts']) assert.doesNotMatch(code(rel), /createStatusBarItem/, rel);
  assert.match(code('autonomy/register.ts'), /'jobs\.autonomous\.off'/, 'turning autonomous mode off stays a command');
  assert.match(code('expose/index.ts'), /'jobs\.showLiveOutput'/, 'the live output stays a command');
});

test('M-3: the budget item is kept and follows jobs.statusBar.budget live', () => {
  const ports = code('budget/vscodePorts.ts');
  assert.match(ports, /createStatusBarItem/);
  assert.match(ports, /budgetStatusBarOn/);
  assert.match(ports, /onDidChangeConfiguration/);
  assert.match(ports, /affectsConfiguration\('jobs\.statusBar\.budget'\)/);
});

test('budgetStatusBarOn defaults to off and only an explicit true shows the item (2026-10-22)', () => {
  assert.equal(budgetStatusBarOn(undefined), false);
  assert.equal(budgetStatusBarOn(true), true);
  assert.equal(budgetStatusBarOn('true'), false);
  assert.equal(budgetStatusBarOn(false), false);
  const pkg = JSON.parse(src('../package.json')) as { contributes: { configuration: { properties: Record<string, { default?: unknown }> }[] | { properties: Record<string, { default?: unknown }> } } };
  const groups = Array.isArray(pkg.contributes.configuration) ? pkg.contributes.configuration : [pkg.contributes.configuration];
  const decl = groups.map((g) => g.properties['jobs.statusBar.budget']).find(Boolean);
  assert.equal(decl?.default, false);
});

test('jobs.toggleMode switches at once: the named mode, else the other one; no quick pick', () => {
  assert.equal(nextMode('dev', 'po'), 'po');
  assert.equal(nextMode('po', 'dev'), 'dev');
  assert.equal(nextMode('dev', 'dev'), 'dev');
  assert.equal(nextMode('dev'), 'po');
  assert.equal(nextMode('po', 'nonsense'), 'dev');
  assert.doesNotMatch(code('mode/statusBar.ts'), /showQuickPick/);
});

test('M-3: the commands the removed items launched stay registered and reachable', () => {
  assert.match(code('extension.ts'), /registerCommand\('jobs\.toggleMode'/);
  assert.match(code('cockpit/panel.ts'), /registerCommand\('jobs\.openHome'/); // Home is cut; its command opens the cockpit
  assert.match(code('context/register.ts'), /registerCommand\('jobs\.context\.show'/);
  assert.match(code('budget/index.ts'), /registerCommand\('jobs\.showBudget'/);
  assert.match(code('mode/statusBar.ts'), /export async function runToggleModeCommand/);
  const pkg = JSON.parse(src('../package.json')) as { contributes: { commands: { command: string }[] } };
  const ids = pkg.contributes.commands.map((c) => c.command);
  for (const id of ['jobs.toggleMode', 'jobs.openHome', 'jobs.openCockpit', 'jobs.context.show', 'jobs.showBudget']) assert.ok(ids.includes(id), id);
});
