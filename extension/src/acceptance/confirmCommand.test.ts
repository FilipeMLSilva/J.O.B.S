// M5(a): `jobs.ticket.confirmCriteria` is declared, hidden from the palette like the other programmatic `jobs.ticket.*` entries, registered by the
// acceptance host, wired to the runtime's `confirmCriteria`, and the cockpit's "Confirm these criteria" button calls it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertWired } from '../testWired.js';

const root = join(__dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

test('jobs.ticket.confirmCriteria is contributed and hidden from the palette', () => {
  const pkg = JSON.parse(read('package.json')) as { contributes: { commands: { command: string }[]; menus: { commandPalette: { command: string; when?: string }[] } } };
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'jobs.ticket.confirmCriteria'));
  assert.deepEqual(pkg.contributes.menus.commandPalette.filter((c) => c.command === 'jobs.ticket.confirmCriteria'), [{ command: 'jobs.ticket.confirmCriteria', when: 'false' }]);
});

test('the acceptance host registers it against the runtime\'s confirmCriteria, and the cockpit button runs it', () => {
  const host = read('src/acceptance/acceptanceVscode.ts');
  assertWired(host, ['registerCommand', 'confirmCriteria', 'jobs.ticket.confirmCriteria']);
  const panel = read('src/cockpit/panel.ts');
  assert.match(panel, /case 'confirm-criteria':[\s\S]{0,300}executeCommand[\s\S]{0,160}'jobs\.ticket\.confirmCriteria'/);
});
