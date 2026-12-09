// The opt-in `jobs.dev.allowPushAndPrWithoutAsking`: switching it on needs a confirmed warning, a decline puts it back to
// false, turning it off forgets the confirmation, and the pipeline honours it only while it is confirmed.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveAutoAllow, onAutoAllowChanged, turnOnConfirmedFirst, type AutoAllowPorts } from './autoAllow.js';

function ports(opts: { acked?: boolean; confirm?: boolean }) {
  const state = { acked: opts.acked ?? false, asked: 0, reverted: 0 };
  const p: AutoAllowPorts = {
    acked: () => state.acked,
    setAcked: async (v) => void (state.acked = v),
    confirm: async () => (state.asked++, opts.confirm ?? false),
    revert: async () => void state.reverted++,
  };
  return { p, state };
}

test('turning it on asks first; a confirmation is remembered and the setting stays on', async () => {
  const { p, state } = ports({ confirm: true });
  assert.equal(await onAutoAllowChanged(true, p), 'confirmed');
  assert.deepEqual([state.asked, state.acked, state.reverted], [1, true, 0]);
  assert.equal(await onAutoAllowChanged(true, p), 'unchanged', 'a later reload does not ask again while it is confirmed');
  assert.equal(state.asked, 1);
});

test('a declined warning puts the setting back to false and remembers nothing', async () => {
  const { p, state } = ports({ confirm: false });
  assert.equal(await onAutoAllowChanged(true, p), 'reverted');
  assert.deepEqual([state.asked, state.acked, state.reverted], [1, false, 1]);
});

test('turning it off forgets the confirmation, so turning it on again asks again', async () => {
  const { p, state } = ports({ acked: true, confirm: true });
  assert.equal(await onAutoAllowChanged(false, p), 'cleared');
  assert.equal(state.acked, false);
  assert.equal(await onAutoAllowChanged(true, p), 'confirmed');
  assert.equal(state.asked, 1);
});

test('a value edited into settings.json by hand is not honoured until the warning is confirmed', () => {
  assert.equal(effectiveAutoAllow(true, false), false);
  assert.equal(effectiveAutoAllow(true, true), true);
  assert.equal(effectiveAutoAllow(false, true), false);
  assert.equal(effectiveAutoAllow(false, false), false);
});

// P1 (2026-10-16): the command asks first and saves after. Each fake write is logged in order, with whether the warning was open.
function toggleRig(confirm: boolean) {
  const log: string[] = [];
  const state = { setting: false, acked: false, settingWhileOpen: undefined as boolean | undefined, asked: 0 };
  const watcherPorts: AutoAllowPorts = {
    acked: () => state.acked,
    setAcked: async (v) => void (state.acked = v),
    confirm: async () => (state.asked++, confirm),
    revert: async () => void (state.setting = false),
  };
  const ports = {
    confirm: async () => {
      state.asked++;
      state.settingWhileOpen = state.setting;
      log.push('warning');
      return confirm;
    },
    setAcked: async (v: boolean) => {
      log.push(`ack:${v}`);
      state.acked = v;
    },
    saveSetting: async (on: boolean) => {
      log.push(`save:${on}`);
      state.setting = on;
      // The config watcher fires on this write, exactly like production.
      await onAutoAllowChanged(state.setting, watcherPorts);
    },
  };
  return { ports, state, log };
}

test('the command shows the warning FIRST: while it is open nothing has been saved', async () => {
  const { ports, state, log } = toggleRig(true);
  assert.equal(await turnOnConfirmedFirst(ports), 'confirmed');
  assert.equal(state.settingWhileOpen, false, 'the setting was still false while the warning was open');
  assert.equal(log[0], 'warning', 'the warning is the first thing that happens');
});

test('on "I am accountable" the setting and the acknowledgement are both saved, and the watcher does not ask a second time', async () => {
  const { ports, state, log } = toggleRig(true);
  await turnOnConfirmedFirst(ports);
  assert.deepEqual(log, ['warning', 'ack:true', 'save:true']);
  assert.deepEqual([state.setting, state.acked], [true, true]);
  assert.equal(state.asked, 1, 'one warning in all, not one from the command and one from the watcher');
});

test('Cancel saves nothing: no setting, no acknowledgement, no revert needed', async () => {
  const { ports, state, log } = toggleRig(false);
  assert.equal(await turnOnConfirmedFirst(ports), 'cancelled');
  assert.deepEqual(log, ['warning']);
  assert.deepEqual([state.setting, state.acked], [false, false]);
});

test('ticking the box directly in Settings keeps the old path: the box saves itself, then the warning shows, and Cancel reverts it', async () => {
  const { p, state } = ports({ confirm: false });
  const box = { value: true }; // VS Code saved the tick before J.O.B.S saw it
  assert.equal(await onAutoAllowChanged(box.value, { ...p, revert: async () => { box.value = false; await p.revert(); } }), 'reverted');
  assert.deepEqual([box.value, state.acked, state.asked, state.reverted], [false, false, 1, 1]);
});

test('wiring: the toggle command in autonomy/register.ts goes through turnOnConfirmedFirst and never writes true by itself', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const src = readFileSync(join(__dirname, '..', '..', 'autonomy', 'register.ts'), 'utf8');
  const toggle = src.slice(src.indexOf("registerCommand('jobs.autonomous.toggle'"));
  assert.match(toggle, /turnOnConfirmedFirst\(/);
  assert.doesNotMatch(toggle.slice(0, toggle.indexOf('check();')), /update\('autonomous', true/, 'no direct write of true: it is saved only after the confirmation');
});
