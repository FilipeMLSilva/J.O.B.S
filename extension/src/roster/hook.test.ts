// Uninstall lifts the blanket. The real `vscode:uninstall` hook runs under plain Node in a child process against a
// throwaway home whose settings.json carries the five keys J.O.B.S wrote; afterwards the person's settings are exactly what
// they were (comments and other settings intact), a key the person changed since is left alone, and the mirror is gone.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { AGENTS_KEY, desiredValue, HOOKS_KEY, INSTRUCTIONS_KEY, SKILLS_KEY } from './blanket.js';

const EXT = path.resolve(__dirname, '..', '..');
const HOOK = path.join(EXT, 'hooks', 'uninstall.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const blanket = require(path.join(EXT, 'hooks', 'blanket.js')) as {
  removeKey(text: string, key: string): string;
  replaceValue(text: string, key: string, valueJson: string): string;
  findTopLevel(text: string, key: string): { start: number; valueStart: number; valueEnd: number } | undefined;
  parseJsonc(text: string): unknown;
};

function tmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-blanket-hook-'));
}

/** The VS Code user folder under the throwaway home, where the hook looks on THIS platform (hooks/blanket.js `userDirs`). 2026-10-23: it
 *  was the Windows folder on every platform, so on macOS and Linux the hook (rightly) found no settings and the test failed. */
function userDir(home: string): string {
  if (process.platform === 'win32') return path.join(home, 'AppData', 'Roaming', 'Code', 'User');
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'Code', 'User');
  return path.join(home, '.config', 'Code', 'User');
}

function runHook(home: string): { status: number | null } {
  const r = spawnSync(process.execPath, [HOOK], {
    cwd: EXT,
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(home, '.config') },
    encoding: 'utf8',
  });
  return { status: r.status };
}

const ORIGINAL = `{
  // my editor
  "editor.fontSize": 14,
  "chat.agentFilesLocations": { ".github/agents": true },
  "workbench.colorTheme": "Default Dark+", /* theme */
}
`;

function withBlanket(): { home: string; settings: string; snap: Record<string, unknown> } {
  const home = tmpHome();
  const dir = userDir(home);
  fs.mkdirSync(dir, { recursive: true });
  const wroteAgents = desiredValue(AGENTS_KEY, { '.github/agents': true });
  const wroteSkills = desiredValue(SKILLS_KEY, undefined);
  const wroteInstr = desiredValue(INSTRUCTIONS_KEY, undefined);
  const wroteHooks = desiredValue(HOOKS_KEY, undefined);
  const written = `{
  // my editor
  "editor.fontSize": 14,
  "chat.agentFilesLocations": ${JSON.stringify(wroteAgents, null, 2)},
  "workbench.colorTheme": "Default Dark+", /* theme */
  "chat.agentSkillsLocations": ${JSON.stringify(wroteSkills)},
  "chat.instructionsFilesLocations": ${JSON.stringify(wroteInstr)},
  "chat.hookFilesLocations": ${JSON.stringify(wroteHooks)}
}
`;
  fs.writeFileSync(path.join(dir, 'settings.json'), written);
  const keys = {
    [AGENTS_KEY]: { had: true, before: { '.github/agents': true }, wrote: wroteAgents },
    [SKILLS_KEY]: { had: false, wrote: wroteSkills },
    [INSTRUCTIONS_KEY]: { had: false, wrote: wroteInstr },
    [HOOKS_KEY]: { had: false, wrote: wroteHooks },
  };
  const snap = { version: 1, appliedAt: 'x', keys };
  fs.mkdirSync(path.join(home, '.jobs', 'agents'), { recursive: true });
  fs.writeFileSync(path.join(home, '.jobs', 'agents', 'jobs-dev.agent.md'), 'mirror');
  fs.writeFileSync(path.join(home, '.jobs', 'blanket.json'), JSON.stringify(snap));
  return { home, settings: path.join(dir, 'settings.json'), snap };
}

test('the uninstall hook puts the five settings back from the snapshot and removes the mirror', () => {
  const { home, settings } = withBlanket();
  try {
    assert.equal(runHook(home).status, 0);
    const after = fs.readFileSync(settings, 'utf8');
    assert.deepEqual(blanket.parseJsonc(after), blanket.parseJsonc(ORIGINAL), 'the same settings as before the blanket');
    assert.match(after, /\/\/ my editor/, 'comments are kept');
    assert.match(after, /\/\* theme \*\//);
    assert.ok(!fs.existsSync(path.join(home, '.jobs')), 'the mirror, the snapshot and the empty .jobs folder are gone');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a setting the person changed after the blanket is left alone by the hook', () => {
  const { home, settings } = withBlanket();
  try {
    const text = fs.readFileSync(settings, 'utf8').replace('"chat.hookFilesLocations": {', '"chat.hookFilesLocations": { "my/hooks": true,');
    fs.writeFileSync(settings, text);
    assert.equal(runHook(home).status, 0);
    const after = blanket.parseJsonc(fs.readFileSync(settings, 'utf8')) as Record<string, unknown>;
    assert.ok(HOOKS_KEY in after, 'the person\'s edited value stays');
    assert.ok(!(SKILLS_KEY in after) && !(INSTRUCTIONS_KEY in after), 'the untouched ones were restored');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('without a snapshot the hook changes no settings file', () => {
  const home = tmpHome();
  try {
    const dir = userDir(home);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), ORIGINAL);
    assert.equal(runHook(home).status, 0);
    assert.equal(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'), ORIGINAL);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an unreadable snapshot is left in place and nothing is guessed', () => {
  const home = tmpHome();
  try {
    fs.mkdirSync(path.join(home, '.jobs'), { recursive: true });
    fs.writeFileSync(path.join(home, '.jobs', 'blanket.json'), '{ not json');
    assert.equal(runHook(home).status, 0);
    assert.ok(fs.existsSync(path.join(home, '.jobs', 'blanket.json')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('removeKey handles first, middle, last and only properties, keeping comments', () => {
  assert.equal(blanket.removeKey('{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}', 'a'), '{\n  "b": 2,\n  "c": 3\n}');
  assert.equal(blanket.removeKey('{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}', 'b'), '{\n  "a": 1,\n  "c": 3\n}');
  assert.deepEqual(blanket.parseJsonc(blanket.removeKey('{\n  "a": 1,\n  "b": 2,\n  "c": 3\n}', 'c')), { a: 1, b: 2 });
  assert.deepEqual(blanket.parseJsonc(blanket.removeKey('{\n  "only": {"x": [1, 2]}\n}', 'only')), {});
  assert.equal(blanket.removeKey('{ "a": 1 }', 'zzz'), '{ "a": 1 }');
  assert.deepEqual(blanket.parseJsonc(blanket.removeKey('{ "a": 1, // note\n  "b": 2 }', 'b')), { a: 1 });
});

test('findTopLevel ignores nested keys and keys inside strings and comments', () => {
  const text = '{ "x": { "target": 1 }, "s": "\\"target\\": 2", // "target": 3\n "target": 4 }';
  const f = blanket.findTopLevel(text, 'target')!;
  assert.equal(text.slice(f.valueStart, f.valueEnd), '4');
  assert.equal(blanket.findTopLevel('{ "a": 1 }', 'target'), undefined);
});

test('replaceValue swaps only the value', () => {
  assert.equal(blanket.replaceValue('{ "k": {"a": [1,2]}, "z": 1 }', 'k', '{"b":true}'), '{ "k": {"b":true}, "z": 1 }');
  assert.equal(blanket.replaceValue('{ "k": "text, with comma", "z": 1 }', 'k', '5'), '{ "k": 5, "z": 1 }');
  assert.equal(blanket.replaceValue('{ "z": 1 }', 'k', '5'), '{ "z": 1 }');
});

test('the hook still never fails: a malformed settings file is skipped', () => {
  const { home, settings } = withBlanket();
  try {
    fs.writeFileSync(settings, '{ this is not json');
    assert.equal(runHook(home).status, 0);
    assert.equal(fs.readFileSync(settings, 'utf8'), '{ this is not json', 'a file it cannot read is not touched');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
