// Tests for scripts/gate.mjs.  Run:  node --test scripts/gate.test.mjs   (from the JOBS root)
// The parser fixtures in scripts/gate-fixtures/ are REAL captured output (node --test green and red, tsc errors); the expected counts
// below were worked out by hand from those files (see the comments), not copied from the parser.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireLock, pidAlive, reclaimStale, gateLine, parseNodeTest, parseTsc, releaseLock, renderFailure, renderSummary, runGate } from './gate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (n) => path.join(here, 'gate-fixtures', n);
const read = (n) => fs.readFileSync(fx(n), 'utf8');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-test-'));
after(() => {
  if (path.dirname(scratch) === os.tmpdir() && path.basename(scratch).startsWith('gate-test-')) fs.rmSync(scratch, { recursive: true, force: true });
});
let n = 0;
const fresh = () => path.join(scratch, `lock-${n++}`);

// ------------------------------------------------------------ M1: parsers on real captures

test('green capture: 6 tests, 6 pass (six check-mark lines in the file), nothing failed', () => {
  const p = parseNodeTest(read('node-green.txt'));
  assert.deepEqual([p.tests, p.pass, p.fail, p.cancelled, p.skipped], [6, 6, 0, 0, 0]);
  assert.deepEqual(p.failures, []);
});

test('red capture: 9 tests = 7 pass + 2 fail (seven check marks, two crosses), failures named with their file:line', () => {
  const p = parseNodeTest(read('node-red.txt'));
  assert.deepEqual([p.tests, p.pass, p.fail], [9, 7, 2]);
  assert.equal(p.failures.length, 2);
  assert.equal(p.failures[0].name, 'throwaway deep equal fails');
  assert.match(p.failures[0].file, /boom\.test\.mjs:4:1$/);
  assert.equal(p.failures[1].name, 'throwaway throws');
  assert.match(p.failures[1].file, /boom\.test\.mjs:5:1$/);
  assert.ok(p.failures[0].message.some((l) => l.includes('Expected values to be strictly deep-equal')));
  assert.ok(p.failures[1].message.some((l) => l === 'Error: boom from throwaway'));
  for (const f of p.failures) assert.ok(!f.message.some((l) => /^\s*at /.test(l)), 'stack frames stay in the log');
});

test('two summaries in one stream (extension then headless) are summed', () => {
  const p = parseNodeTest(read('node-green.txt') + read('node-red.txt'));
  assert.deepEqual([p.tests, p.pass, p.fail, p.summaries], [15, 13, 2, 2]);
  assert.equal(p.failures.length, 2);
});

test('tsc capture: three error lines, the first is bad.ts(1,7) TS2322', () => {
  const t = parseTsc(read('tsc-red.txt'));
  assert.equal(t.count, 3);
  assert.equal(t.errors[0], "bad.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.");
  assert.match(t.errors[2], /^bad\.ts\(3,3\): error TS2345/);
  assert.equal(parseTsc('Found 3 errors in the same file\n').count, 0);
  assert.equal(parseTsc('error TS5083: Cannot read file tsconfig.json.\n').count, 1);
});

test('rendering: a failure shows at most 15 message lines and says how many it hid', () => {
  const f = { name: 'x', file: 'a.test.ts:1:1', message: Array.from({ length: 20 }, (_, i) => `line ${i}`) };
  const out = renderFailure(f);
  assert.equal(out.length, 1 + 15 + 1);
  assert.equal(out[0], 'FAIL x  (a.test.ts:1:1)');
  assert.equal(out[16], '  ... +5 more lines in the log');
});

test('rendering: 50 failures print 40 and "+10 more in the log"; 45 tsc errors print 40 and "+5 more"', () => {
  const failures = Array.from({ length: 50 }, (_, i) => ({ name: `t${i}`, file: 'f', message: [] }));
  const out = renderSummary({ steps: [], failures });
  assert.equal(out.filter((l) => l.startsWith('FAIL ')).length, 40);
  assert.equal(out[out.length - 1], '+10 more in the log');
  const errs = Array.from({ length: 45 }, (_, i) => `f(${i},1): error TS1: x`);
  const o2 = renderSummary({ steps: [], tscErrors: errs });
  assert.equal(o2.length, 41);
  assert.equal(o2[40], '+5 more in the log');
  const o3 = renderSummary({ steps: [], tscErrors: errs.slice(0, 41) });
  assert.equal(o3[o3.length - 1], '+1 more in the log');
  assert.equal(renderSummary({ steps: [], tscErrors: errs.slice(0, 40) }).length, 40);
});

test('the GATE line is exactly the documented shape', () => {
  assert.equal(
    gateLine({ result: 'red', mode: 'changed', tsc: 'ok', passed: 7, total: 9, failed: 2, stamp: 'none', secs: 12, log: 'L.log' }),
    'GATE: result=red mode=changed tsc=ok tests=7/9 failed=2 skipped=0 stamp=none secs=12 log=L.log',
  );
});

// ------------------------------------------------------------ M2: lock, orchestration, exit codes

const NODE = process.execPath;
/** A child that prints a fixture file and exits with `code`. */
const printer = (file, code) => ({ cmd: NODE, args: ['-e', 'process.stdout.write(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(Number(process.argv[2]))', file, String(code)], cwd: scratch });
const tscStep = (file, code) => ({ name: 'typecheck', kind: 'tsc', runs: [printer(file, code)] });
const testStep = (file, code) => ({ name: 'tests (changed)', kind: 'tests', runs: [printer(file, code)] });
const run = (plan, extra = {}) => {
  const lines = [];
  const lockDir = extra.lockDir ?? fresh();
  return runGate({ mode: 'changed', plan, lockDir, log: path.join(scratch, 'logs', `g${n++}.log`), say: (l) => lines.push(l), pollMs: 20, timeoutMs: 300, ...extra }).then((r) => ({ ...r, lines, lockDir }));
};
const OK_TSC = fx('node-green.txt'); // prints no tsc errors, exit 0: a clean typecheck

test('green: exit 0, GATE green with counts, lock taken then gone, full output in the log', async () => {
  const r = await run([tscStep(OK_TSC, 0), testStep(fx('node-green.txt'), 0)]);
  assert.equal(r.code, 0);
  assert.match(r.line, /^GATE: result=green mode=changed tsc=ok tests=6\/6 failed=0 skipped=0 stamp=none secs=\d+ log=.+\.log$/);
  assert.equal(r.lines[r.lines.length - 1], r.line);
  assert.equal(fs.existsSync(r.lockDir), false);
  assert.match(fs.readFileSync(r.line.split('log=')[1], 'utf8'), /ℹ tests 6/);
});

test('red child: exit 1, the failures are printed, the lock is released', async () => {
  const r = await run([tscStep(OK_TSC, 0), testStep(fx('node-red.txt'), 1)]);
  assert.equal(r.code, 1);
  assert.match(r.line, /result=red .*tests=7\/9 failed=2/);
  assert.ok(r.lines.some((l) => l.startsWith('FAIL throwaway deep equal fails')));
  assert.equal(fs.existsSync(r.lockDir), false);
});

test('a child that prints failures but exits 0 is still red (never exit 0 on FAIL)', async () => {
  const r = await run([testStep(fx('node-red.txt'), 0)]);
  assert.equal(r.code, 1);
  assert.match(r.line, /result=red/);
});

test('red typecheck: exit 1, tsc errors shown, the tests step never starts', async () => {
  const marker = path.join(scratch, 'tests-ran.txt');
  const tests = { name: 'tests (changed)', kind: 'tests', runs: [{ cmd: NODE, args: ['-e', `require("fs").writeFileSync(${JSON.stringify(marker)},"x")`], cwd: scratch }] };
  const r = await run([tscStep(fx('tsc-red.txt'), 2), tests]);
  assert.equal(r.code, 1);
  assert.match(r.line, /result=red .*tsc=fail tests=0\/0/);
  assert.ok(r.lines.some((l) => l.startsWith('bad.ts(1,7): error TS2322')));
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.existsSync(r.lockDir), false);
});

test('a thrown error inside a step: exit 2, GATE error line still printed, lock released', async () => {
  const r = await run([testStep(OK_TSC, 0)], {
    runner: async () => {
      throw new Error('kaboom');
    },
  });
  assert.equal(r.code, 2);
  assert.match(r.line, /^GATE: result=error /);
  assert.equal(fs.existsSync(r.lockDir), false);
});

test('a missing tool: exit 2, not 1 and not 0, lock released', async () => {
  const r = await run([{ name: 'tests (changed)', kind: 'tests', runs: [{ cmd: 'no-such-binary-for-gate-test', args: [], cwd: scratch }] }]);
  assert.equal(r.code, 2);
  assert.match(r.line, /result=error/);
  assert.equal(fs.existsSync(r.lockDir), false);
});

test('a child that dies without results (exit 1, no output): exit 2', async () => {
  const empty = path.join(scratch, 'empty.txt');
  fs.writeFileSync(empty, '');
  const r = await run([testStep(empty, 1)]);
  assert.equal(r.code, 2);
  assert.match(r.line, /result=error/);
});

test('a foreign lock is left alone: the gate waits, gives up with exit 2, owner.txt untouched', async () => {
  const lockDir = fresh();
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'owner.txt'), 'someone-else 4242 2026-11-23T00:00:00Z\n');
  const r = await run([testStep(OK_TSC, 0)], { lockDir });
  assert.equal(r.code, 2);
  assert.match(r.lines.join('\n'), /waiting for the test-lock \(held by: someone-else 4242/);
  assert.match(r.line, /result=error/);
  assert.equal(fs.readFileSync(path.join(lockDir, 'owner.txt'), 'utf8').startsWith('someone-else 4242'), true);
  assert.equal(releaseLock({ dir: lockDir }), false);
  assert.equal(fs.existsSync(lockDir), true);
});

test('waiting for a lock that is released: prints one waiting line and one got-it line, then runs', async () => {
  const lockDir = fresh();
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, 'owner.txt'), 'other 1 x\n');
  setTimeout(() => {
    fs.rmSync(path.join(lockDir, 'owner.txt'));
    fs.rmdirSync(lockDir);
  }, 120);
  const r = await run([testStep(fx('node-green.txt'), 0)], { lockDir, timeoutMs: 5000 });
  assert.equal(r.code, 0);
  assert.equal(r.lines.filter((l) => l.includes('waiting for the test-lock')).length, 1);
  assert.equal(r.lines.filter((l) => l.includes('got the test-lock')).length, 1);
  assert.equal(fs.existsSync(lockDir), false);
});

test('the lock owner file is "gate <pid> <mode> <ISO time>" and only our own pid releases it', async () => {
  const lockDir = fresh();
  await acquireLock({ dir: lockDir, mode: 'full', pid: 777, now: () => new Date('2026-11-23T10:00:00.000Z') });
  assert.equal(fs.readFileSync(path.join(lockDir, 'owner.txt'), 'utf8').trim(), 'gate 777 full 2026-11-23T10:00:00.000Z');
  assert.equal(releaseLock({ dir: lockDir, pid: 778 }), false);
  assert.equal(fs.existsSync(lockDir), true);
  assert.equal(releaseLock({ dir: lockDir, pid: 777 }), true);
  assert.equal(fs.existsSync(lockDir), false);
});

test('full mode with a reusable stamp: exit 0, nothing run, stamp=reused, no child started', async () => {
  let started = 0;
  const r = await run([testStep(OK_TSC, 0)], {
    mode: 'full',
    stampCheck: async () => ({ reuse: true, message: 'reused green npm test', passed: 10, total: 10 }),
    runner: async () => {
      started++;
      return { code: 0, out: '' };
    },
  });
  assert.equal(r.code, 0);
  assert.equal(started, 0);
  assert.match(r.line, /result=green mode=full tsc=skipped tests=10\/10 failed=0 skipped=0 stamp=reused/);
});

test('full mode: a "stamp written" line from test-run is reported as stamp=written', async () => {
  const out = path.join(scratch, 'stampout.txt');
  fs.writeFileSync(out, read('node-green.txt') + 'test-run: stamp written (hash abcd1234, extension 6/0, headless 0/0)\n');
  const r = await run([testStep(out, 0)], { mode: 'full', stampCheck: async () => ({ reuse: false, reason: 'no stamp' }) });
  assert.equal(r.code, 0);
  assert.match(r.line, /stamp=written/);
});

test('real CLI: --dry exits 0, prints a GATE result=dry line last, and takes no lock', () => {
  const lockDir = path.join(scratch, 'cli-lock');
  const r = spawnSync(NODE, [path.join(here, 'gate.mjs'), '--dry'], { encoding: 'utf8', env: { ...process.env, JOBS_TEST_LOCK_DIR: lockDir }, windowsHide: true });
  assert.equal(r.status, 0);
  const lines = r.stdout.trim().split(/\r?\n/);
  assert.match(lines[lines.length - 1], /^GATE: result=dry mode=changed /);
  assert.equal(fs.existsSync(lockDir), false);
});

test('stale lock: an owner that is not alive is reclaimed by the waiter; an owner that is alive is waited for; EPERM counts as alive', async () => {
  const dead = fresh();
  fs.mkdirSync(dead);
  fs.writeFileSync(path.join(dead, 'owner.txt'), 'gate 31337 changed 2026-12-06T18:00:00.000Z
');
  const said = [];
  await acquireLock({ dir: dead, mode: 'changed', pid: 55, log: (l) => said.push(l), alive: () => false, pollMs: 1, timeoutMs: 1000 });
  assert.equal(fs.readFileSync(path.join(dead, 'owner.txt'), 'utf8').startsWith('gate 55 changed'), true, 'taken over');
  assert.ok(said.some((l) => /dead process \(gate 31337/.test(l)));
  const alive = fresh();
  fs.mkdirSync(alive);
  fs.writeFileSync(path.join(alive, 'owner.txt'), 'gate 31337 changed 2026-12-06T18:00:00.000Z
');
  await assert.rejects(acquireLock({ dir: alive, mode: 'changed', pid: 55, alive: () => true, pollMs: 1, timeoutMs: 30 }), /gave up waiting/);
  assert.equal(fs.readFileSync(path.join(alive, 'owner.txt'), 'utf8').startsWith('gate 31337'), true, 'left alone');
  assert.equal(reclaimStale(alive, { alive: () => true }), false);
  assert.equal(pidAlive(process.pid), true);
  const real = process.kill;
  try {
    process.kill = () => { throw Object.assign(new Error('x'), { code: 'EPERM' }); };
    assert.equal(pidAlive(4), true, 'EPERM: alive, not ours');
    process.kill = () => { throw Object.assign(new Error('x'), { code: 'ESRCH' }); };
    assert.equal(pidAlive(4), false);
  } finally {
    process.kill = real;
  }
});
