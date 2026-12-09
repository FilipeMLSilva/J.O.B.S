import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { MemoryTunables, TUNABLES_FILE, TUNABLES_STUB, TunablesLoader } from './tunables.js';

const positiveInt = (v: unknown): true | string => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? true : 'must be a whole number above 0');

function setup(file?: string) {
  const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'jobs-tunables-'));
  const reg = new MemoryTunables({ 'retry.max': positiveInt, 'toast.windowSeconds': positiveInt });
  const warns: string[] = [];
  const loader = new TunablesLoader(reg, (m) => warns.push(m));
  const write = (text: string) => fs.writeFileSync(nodePath.join(root, TUNABLES_FILE), text);
  if (file !== undefined) write(file);
  return { root, reg, warns, loader, write };
}

test('a changed value applies at once, with no restart, and removing it restores the built-in', () => {
  const t = setup(JSON.stringify({ ...TUNABLES_STUB, 'retry.max': 7 }));
  assert.equal(t.reg.get('retry.max', 3), 3, 'before the first read the built-in applies');
  assert.deepEqual(t.loader.load(t.root).applied, ['retry.max']);
  assert.equal(t.reg.get('retry.max', 3), 7);
  t.write(JSON.stringify({ 'retry.max': 9 }));
  t.loader.load(t.root);
  assert.equal(t.reg.get('retry.max', 3), 9, 'the next read sees the new value');
  t.write(JSON.stringify({ _about: 'nothing set' }));
  t.loader.load(t.root);
  assert.equal(t.reg.get('retry.max', 3), 3, 'the key left the file: back to the built-in');
  assert.deepEqual(t.warns, []);
});

test('an invalid value falls back for that key only, and the warning names the key', () => {
  const t = setup(JSON.stringify({ 'retry.max': 'lots', 'toast.windowSeconds': 30 }));
  const r = t.loader.load(t.root);
  assert.equal(t.reg.get('retry.max', 3), 3, 'the invalid key keeps the built-in');
  assert.equal(t.reg.get('toast.windowSeconds', 10), 30, 'the valid key beside it still applies');
  assert.deepEqual(r.applied, ['toast.windowSeconds']);
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0]!.key, 'retry.max');
  assert.match(t.warns[0]!, /retry\.max: must be a whole number above 0; the built-in value applies for this key/);
  // The same problem is told once, not on every save.
  t.loader.load(t.root);
  assert.equal(t.warns.length, 1);
});

test('a value that turns invalid after being valid goes back to the built-in; an unknown key is named and ignored', () => {
  const t = setup(JSON.stringify({ 'retry.max': 5 }));
  t.loader.load(t.root);
  t.write(JSON.stringify({ 'retry.max': -1, 'no.such.key': 1 }));
  const r = t.loader.load(t.root);
  assert.equal(t.reg.get('retry.max', 3), 3);
  assert.deepEqual(r.warnings.map((w) => w.key).sort(), ['no.such.key', 'retry.max']);
  assert.match(t.warns.at(-1)!, /unknown tunable 'no\.such\.key'/);
});

test('a file that is not JSON, or no file at all, leaves every built-in in force', () => {
  const t = setup('{ "retry.max": ');
  t.loader.load(t.root);
  assert.match(t.warns[0]!, new RegExp(`${TUNABLES_FILE}:`));
  assert.equal(t.reg.get('retry.max', 3), 3);
  fs.rmSync(nodePath.join(t.root, TUNABLES_FILE));
  assert.deepEqual(t.loader.load(t.root), { applied: [], warnings: [] });
  t.write('[1,2]');
  t.loader.load(t.root);
  assert.match(t.warns.at(-1)!, /must hold one JSON object/);
});

test('reset returns every overridden key to its built-in', () => {
  const t = setup(JSON.stringify({ 'retry.max': 5, 'toast.windowSeconds': 20 }));
  t.loader.load(t.root);
  t.loader.reset();
  assert.equal(t.reg.get('retry.max', 3), 3);
  assert.equal(t.reg.get('toast.windowSeconds', 10), 10);
});
