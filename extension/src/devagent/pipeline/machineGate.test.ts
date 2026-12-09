import assert from 'node:assert/strict';
import { test } from 'node:test';
import { heavyKindOf, heavySlots, MachineGate } from './machineGate.js';

test('what a command costs the machine: a simulator or device suite, a browser or e2e suite or app build, else nothing', () => {
  assert.equal(heavyKindOf('npx detox test -c ios.sim.debug'), 'device');
  assert.equal(heavyKindOf('xcodebuild test -scheme App'), 'device');
  assert.equal(heavyKindOf('yarn test:e2e --fast'), 'heavy');
  assert.equal(heavyKindOf('npx cypress run --spec cypress/e2e/login.cy.ts'), 'heavy');
  assert.equal(heavyKindOf('yarn test:ci'), undefined);
  assert.equal(heavyKindOf('npx eslint src/'), undefined);
  assert.equal(heavyKindOf('yarn test:e2e:support'), 'heavy');
  assert.equal(heavySlots(12, 32 * 1024 ** 3), 1);
  assert.equal(heavySlots(32, 64 * 1024 ** 3), 3);
  assert.equal(heavySlots(4, 8 * 1024 ** 3), 1, 'at least one');
});

test('heavy commands take their turn in order; a device command waits for the device and a heavy slot; what waits is said', async () => {
  const g = new MachineGate({ device: 1, heavy: 1 });
  const order: string[] = [];
  let release!: () => void;
  const first = g.run('heavy', 'ABC-1: cypress', () => new Promise<void>((r) => ((release = r), order.push('a'))));
  let saw: string[] = [];
  const second = g.run('device', 'ABC-2: detox', async () => void order.push('b'), (b) => (saw = b));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(order, ['a']);
  assert.deepEqual(saw, ['ABC-1: cypress']);
  assert.deepEqual(g.waiting(), ['ABC-2: detox']);
  release();
  await first;
  await second;
  assert.deepEqual(order, ['a', 'b']);
  assert.deepEqual(g.waiting(), []);
});

test('Review B-14: a stopped run\'s queued heavy command is dropped when its turn comes: it never starts and the next one gets the slot', async () => {
  const g = new MachineGate({ device: 1, heavy: 1 });
  const order: string[] = [];
  let release!: () => void;
  const first = g.run('heavy', 'ABC-1: cypress', () => new Promise<void>((r) => ((release = r), order.push('a'))));
  let stopped = false;
  const second = g.run('heavy', 'ABC-2: cypress', async () => void order.push('b'), undefined, () => stopped);
  const third = g.run('heavy', 'ABC-3: cypress', async () => void order.push('c'));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(g.waiting(), ['ABC-2: cypress', 'ABC-3: cypress']);
  stopped = true; // Stop all, while the command waits
  release();
  await first;
  await assert.rejects(second, /dropped from the machine queue/);
  await third;
  assert.deepEqual(order, ['a', 'c'], 'the stopped run\'s command never started');
  assert.deepEqual(g.state().map((s) => s.running), [[], []], 'no slot is left held');
});
