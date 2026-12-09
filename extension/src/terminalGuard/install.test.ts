// The setup installs the terminal guard hook into the USER hook folder VS Code 1.147 reads (~/.copilot/hooks), probes it, and never claims protection
// that is not loaded: no node, no source file, `chat.useHooks` off or a script that does not answer = not protected + a Needs you note.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GUARD_FILE, GUARD_HOOK_FILE, installTerminalGuard, probeTerminalGuard, type RunPort } from './install.js';

const SOURCE = join(__dirname, '..', '..', 'hooks', 'terminal-guard.js');

function home(): string {
  return mkdtempSync(join(tmpdir(), 'jobs-tg-'));
}

test('install: writes the hook file in ~/.copilot/hooks in the shape VS Code 1.147 parses, copies the script next to a stable folder, and the probe passes', { timeout: 60_000 }, () => {
  const h = home();
  try {
    const r = installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'enforce', chatUseHooks: undefined });
    assert.equal(r.protectedNow, true, r.lines.join(' | '));
    assert.equal(r.needsYou, undefined);
    const file = join(h, '.copilot', 'hooks', GUARD_HOOK_FILE);
    const cfg = JSON.parse(readFileSync(file, 'utf8')) as { version: number; hooks: { preToolUse: Array<{ type: string; command: string; cwd: string; env: Record<string, string> }> } };
    assert.equal(cfg.version, 1);
    assert.equal(cfg.hooks.preToolUse.length, 1);
    const e = cfg.hooks.preToolUse[0]!;
    assert.equal(e.type, 'command');
    assert.equal(e.command, `node ${GUARD_FILE}`, 'no quotes or spaces in the command: it runs under cmd, PowerShell and sh');
    assert.equal(e.cwd, join(h, '.jobs', 'terminal-guard'));
    assert.equal(e.env.JOBS_TERMINAL_GUARD_MODE, 'enforce');
    assert.ok(existsSync(join(e.cwd, GUARD_FILE)));
    // idempotent: a second install changes nothing
    const again = installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'enforce', chatUseHooks: undefined });
    assert.equal(again.protectedNow, true);
    assert.equal(again.changed, false);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('install: Warn mode is written into the hook entry, and a change of mode rewrites it', { timeout: 60_000 }, () => {
  const h = home();
  try {
    installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'enforce', chatUseHooks: undefined });
    const r = installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'warn', chatUseHooks: undefined });
    assert.equal(r.changed, true);
    const cfg = JSON.parse(readFileSync(join(h, '.copilot', 'hooks', GUARD_HOOK_FILE), 'utf8')) as { hooks: { preToolUse: Array<{ env: Record<string, string> }> } };
    assert.equal(cfg.hooks.preToolUse[0]!.env.JOBS_TERMINAL_GUARD_MODE, 'warn');
    assert.ok(r.lines.some((l) => /Warn/.test(l)), r.lines.join(' | '));
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('install: NOTHING is claimed when node is missing: no files are written and a Needs you note is returned', { timeout: 60_000 }, () => {
  const h = home();
  try {
    const noNode: RunPort = () => ({ status: null, stdout: '' });
    const r = installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'enforce', chatUseHooks: undefined, run: noNode });
    assert.equal(r.protectedNow, false);
    assert.match(r.needsYou ?? '', /node/i);
    assert.equal(existsSync(join(h, '.copilot')), false, 'a hook that cannot run would deny every tool call: not installed');
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('install: chat.useHooks switched off = installed but NOT protected, said plainly with a Needs you note', { timeout: 60_000 }, () => {
  const h = home();
  try {
    const r = installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'enforce', chatUseHooks: false });
    assert.equal(r.protectedNow, false);
    assert.match(r.needsYou ?? '', /chat\.useHooks/);
    assert.ok(r.lines.some((l) => /not protected/i.test(l)));
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('install: a missing script source is reported, not claimed', { timeout: 60_000 }, () => {
  const h = home();
  try {
    const r = installTerminalGuard({ home: h, hookSource: join(h, 'nope.js'), mode: 'enforce', chatUseHooks: undefined });
    assert.equal(r.protectedNow, false);
    assert.ok(r.needsYou);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('probe: a hook file that was removed, or a script that does not deny a push, is reported as not protected', { timeout: 60_000 }, () => {
  const h = home();
  try {
    installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'enforce', chatUseHooks: undefined });
    assert.equal(probeTerminalGuard({ home: h, mode: 'enforce', chatUseHooks: undefined }).protectedNow, true);
    // a script that answers nothing to everything (a broken or replaced file)
    writeFileSync(join(h, '.jobs', 'terminal-guard', GUARD_FILE), '// replaced\n');
    const broken = probeTerminalGuard({ home: h, mode: 'enforce', chatUseHooks: undefined });
    assert.equal(broken.protectedNow, false);
    assert.match(broken.needsYou ?? '', /did not|does not/i);
    rmSync(join(h, '.copilot', 'hooks', GUARD_HOOK_FILE));
    const gone = probeTerminalGuard({ home: h, mode: 'enforce', chatUseHooks: undefined });
    assert.equal(gone.protectedNow, false);
    assert.match(gone.lines.join(' '), /not registered|no hook file/i);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('probe: says whether the hook has ever been seen firing in a real chat (fired.json), and never counts the probe itself', { timeout: 60_000 }, () => {
  const h = home();
  try {
    installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'enforce', chatUseHooks: undefined });
    const first = probeTerminalGuard({ home: h, mode: 'enforce', chatUseHooks: undefined });
    assert.equal(first.firedCount, 0);
    assert.ok(first.lines.some((l) => /not yet seen/i.test(l)), first.lines.join(' | '));
    mkdirSync(join(h, '.jobs', 'terminal-guard'), { recursive: true });
    writeFileSync(join(h, '.jobs', 'terminal-guard', 'fired.json'), JSON.stringify({ count: 3, lastAt: '2026-11-20T10:00:00.000Z', lastDecision: 'deny' }));
    const seen = probeTerminalGuard({ home: h, mode: 'enforce', chatUseHooks: undefined });
    assert.equal(seen.firedCount, 3);
    assert.ok(seen.lines.some((l) => /seen firing/i.test(l)));
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('uninstall: the vscode:uninstall hook removes J.O.B.S\'s own hook file and leaves the person\'s other hook files alone', { timeout: 60_000 }, () => {
  const h = home();
  try {
    installTerminalGuard({ home: h, hookSource: SOURCE, mode: 'enforce', chatUseHooks: undefined });
    const mine = join(h, '.copilot', 'hooks', GUARD_HOOK_FILE);
    const theirs = join(h, '.copilot', 'hooks', 'their-own.json');
    writeFileSync(theirs, '{"version":1,"hooks":{}}');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    (require(join(__dirname, '..', '..', 'hooks', 'uninstall.js')) as { run: (home?: string) => unknown }).run(h);
    assert.equal(existsSync(mine), false);
    assert.equal(existsSync(theirs), true);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});
