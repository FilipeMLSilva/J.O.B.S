// Behaviours the real-window E2E checks that no other fast test pinned (found while mapping the E2E to the regression suite,
// TESTING.md "E2E -> regression coverage"). The E2E is slow and needs a desktop; these catch the same breakages without VS Code.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AUTONOMOUS_WARNING, AUTONOMOUS_WARNING_TITLE } from '../../src/autonomy/approvals';
import { STEP_IDS } from '../../src/wizard/types';
import { filterItems, ticketFilterItem } from '../../src/viewers/filter';
import { PO_ACTIONS } from '../../src/po/actions/actions';
import { commandIdOf, toolNameOf } from '../../src/po/actions/registry';

const ROOT = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  contributes: { commands: { command: string; title: string }[]; configuration: { properties: Record<string, unknown> } };
};

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.ts$/.test(name) && !/\.test\.ts$/.test(name)) out.push(p);
  }
  return out;
}

// The `jobs.po.<id>` commands are registered in a loop over the registry (po/actions/register.ts), so no literal `registerCommand('jobs.po.x'` exists
// for the regex to see. They are derived from the registry's real action list instead of exempting the prefix, so a contributed `jobs.po.nonsense`
// (no registry entry) still fails. The loop itself is checked below: if it stopped registering through `commandIdOf`, the derivation would lie.
const allSource = (): string => sources(join(ROOT, 'src')).map((f) => readFileSync(f, 'utf8')).join('\n');

function handledCommands(src: string): Set<string> {
  const registered = [...src.matchAll(/registerCommand\(\s*'(jobs\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]!);
  const viaTable = [...src.matchAll(/(?:CMD_[A-Z_]+|[A-Z_]+_COMMAND) = '(jobs\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]!);
  const viaRegistry = PO_ACTIONS.map((d) => commandIdOf(d.id));
  return new Set([...registered, ...viaTable, ...viaRegistry]);
}

// F04: the command matrix presses every command; a command with no handler fails there. Same breakage, no window.
test('F04: every contributed command is registered, and none twice', () => {
  const src = allSource();
  const registered = [...src.matchAll(/registerCommand\(\s*'(jobs\.[A-Za-z0-9_.]+)'/g)].map((m) => m[1]!);
  const contributed = pkg.contributes.commands.map((c) => c.command);
  const unhandled = contributed.filter((c) => !handledCommands(src).has(c));
  assert.deepEqual(unhandled, [], 'contributed but no handler anywhere in src');
  const dup = registered.filter((c, i) => registered.indexOf(c) !== i);
  assert.deepEqual([...new Set(dup)], [], 'VS Code throws "command already exists" for a command registered twice');
});

test('F04: the PO prefix is not exempt: a contributed jobs.po.nonsense is reported as having no handler', () => {
  const src = allSource();
  const known = handledCommands(src);
  const unhandled = [...pkg.contributes.commands.map((c) => c.command), 'jobs.po.nonsense'].filter((c) => !known.has(c));
  assert.deepEqual(unhandled, ['jobs.po.nonsense']);
});

test('F04: the PO loop registers through commandIdOf over PO_ACTIONS, and extension activation calls it', () => {
  const reg = readFileSync(join(ROOT, 'src', 'po', 'actions', 'register.ts'), 'utf8');
  assert.match(reg, /for \(const d of PO_ACTIONS\)[\s\S]{0,200}registerCommand\(commandIdOf\(d\.id\)/);
  assert.match(readFileSync(join(ROOT, 'src', 'extension.ts'), 'utf8'), /registerPoActions\(/);
});

test('every contributed jobs.po.* command and jobs_po* tool has a registry entry, and every registry entry is contributed', () => {
  const tools = (pkg.contributes as unknown as { languageModelTools: { name: string }[] }).languageModelTools.map((t) => t.name);
  const contributedCmds = pkg.contributes.commands.map((c) => c.command).filter((c) => c.startsWith('jobs.po.')).sort();
  const contributedTools = tools.filter((n) => /^jobs_po[A-Z]/.test(n)).sort();
  assert.deepEqual(contributedCmds, PO_ACTIONS.map((d) => commandIdOf(d.id)).sort());
  assert.deepEqual(contributedTools, PO_ACTIONS.map((d) => toolNameOf(d.id)).sort());
});


// F13: the warning dialog's wording (the dialog itself is VS Code's).
test('F13: the autonomous-mode warning says you are accountable, that it never merges and that every guard holds', () => {
  assert.equal(AUTONOMOUS_WARNING_TITLE, 'Turn on autonomous mode?');
  assert.match(AUTONOMOUS_WARNING, /accountable/i);
  assert.match(AUTONOMOUS_WARNING, /never merges/i);
  assert.match(AUTONOMOUS_WARNING, /guard/i);
  assert.match(AUTONOMOUS_WARNING, /secret scan/i);
  assert.match(AUTONOMOUS_WARNING, /AUTONOMOUS/);
});


test('F02: the wizard has thirteen steps (2.4.3: Jira, Confluence, ITSM, Budget portal, AWS after GitHub) in a fixed order', () => {
  assert.deepEqual([...STEP_IDS], ['scan', 'copilot', 'setup', 'globalInstructions', 'github', 'jira', 'confluence', 'itsm', 'budget', 'aws', 'mode', 'memory', 'verify']);
});

// F05: the settings the Settings check looks for.
test('F05: the notification, autonomous, expose and model settings are contributed', () => {
  for (const k of ['jobs.notify.toastNeedsYou', 'jobs.notify.updatesTrayOnly', 'jobs.notify.autonomousHistoryOnly', 'jobs.notify.holdWhileFocused', 'jobs.autonomous.skip.planning', 'jobs.autonomous.skip.validation', 'jobs.autonomous.skip.docs', 'jobs.autonomous.skip.commitPush', 'jobs.autonomous.skip.pr', 'jobs.models.plan', 'jobs.checks.repos', 'jobs.statusBar.budget', 'jobs.expose.enabled', 'jobs.models.development', 'jobs.models.light', 'jobs.models.summarize']) assert.ok(k in pkg.contributes.configuration.properties, k);
  assert.ok(Object.keys(pkg.contributes.configuration.properties).length >= 40);
});

// F10/F09 viewers: the Find-by-key promise the E2E uses (ABC-101 || ABC-104 gives two rows).
test('Filter E2E step: ABC-101 || ABC-104 over the E2E board gives exactly those two', () => {
  const board = ['ABC-101', 'ABC-102', 'ABC-103', 'ABC-104', 'ABC-105', 'ABC-110'].map((key) => ticketFilterItem({ key, summary: `Ticket ${key}`, status: 'To Do', assignee: null }));
  assert.deepEqual(filterItems(board, 'ABC-101 || ABC-104').ids, ['ABC-101', 'ABC-104']);
  assert.deepEqual(filterItems(board, 'ABC-10').ids, [], 'ABC-10 is not ABC-101');
  assert.deepEqual(filterItems(board, 'ABC-1O1').suggestions.map((s) => s.query), ['ABC-101']);
});
