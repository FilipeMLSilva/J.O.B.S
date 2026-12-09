#!/usr/bin/env node
// The gate: ONE command that replaces 2-4 agent turns (typecheck, targeted tests, lock handling, reading output).
//   node scripts/gate.mjs            typecheck, then the test:changed selection (inner loop)
//   node scripts/gate.mjs --full     reuse a matching green stamp, else typecheck + the whole suite (writes the stamp on green)
//   node scripts/gate.mjs --dry      print what would run, take no lock, run nothing
// Run from the JOBS root. The children's full output goes to a log file; the console gets one line per step, the failures
// (name, file, <= 15 lines) and a last machine-readable line, printed on every exit path:
//   GATE: result=<green|red|error|dry> mode=<changed|full> tsc=<ok|fail|skipped> tests=<passed>/<total> failed=<n> skipped=<n> stamp=<written|reused|none> secs=<n> log=<path>
// Exit codes: 0 green (and dry), 1 red, 2 infrastructure error (lock timeout, a tool missing, a child that died without results).
// This PC cannot run two suites at once: the gate takes D:\Example Data\test-lock in both modes and waits inside the process.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dataTmpEnv } from './with-data-tmp.mjs';

export const MAX_FAILURES = 40;
export const MAX_MESSAGE_LINES = 15;
export const LOCK_POLL_MS = 15_000;
export const LOCK_TIMEOUT_MS = 45 * 60_000;
export const DEFAULT_LOCK_DIR = 'D:\\Example Data\\test-lock';

// ---------------------------------------------------------------- pure: parsing

/** Sum every node:test summary in the text (a run can print several: extension + headless) and collect the failure blocks. */
export function parseNodeTest(text) {
  const sum = { tests: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0 };
  let summaries = 0;
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = /^(?:ℹ|#) (tests|pass|fail|cancelled|skipped) (\d+)\s*$/.exec(line);
    if (!m) continue;
    sum[m[1]] += Number(m[2]);
    if (m[1] === 'tests') summaries++;
  }
  const failures = [];
  let cur;
  const close = () => {
    if (cur && cur.name !== undefined) {
      while (cur.message.length && cur.message[cur.message.length - 1] === '') cur.message.pop();
      failures.push(cur);
    }
    cur = undefined;
  };
  for (const line of lines) {
    const at = /^test at (.+?)\s*$/.exec(line);
    if (at) {
      close();
      cur = { file: at[1], name: undefined, message: [] };
      continue;
    }
    if (!cur) continue;
    if (cur.name === undefined) {
      const n = /^✖ (.*?) \([\d.]+ms\)\s*$/.exec(line);
      if (n) cur.name = n[1];
      else if (line.trim() !== '') cur = undefined;
      continue;
    }
    if (line === '' || /^\s/.test(line)) {
      if (/^\s+at /.test(line)) continue; // stack frames stay in the log
      cur.message.push(line.replace(/^ {2}/, '').replace(/\s+$/, ''));
    } else close();
  }
  close();
  return { ...sum, summaries, failures };
}

/** `file(line,col): error TSxxxx: ...` lines (and option-level `error TSxxxx: ...` lines). */
export function parseTsc(text) {
  const errors = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^.+\(\d+,\d+\): error TS\d+: /.test(line) || /^error TS\d+: /.test(line)) errors.push(line.trim());
  }
  return { count: errors.length, errors };
}

// ---------------------------------------------------------------- pure: rendering

const cap = (list, n) => (list.length > n ? [...list.slice(0, n), `+${list.length - n} more in the log`] : list);

/** The console lines for one failed test: header, then at most MAX_MESSAGE_LINES of its message. */
export function renderFailure(f) {
  const out = [`FAIL ${f.name}  (${f.file})`];
  const msg = f.message.slice(0, MAX_MESSAGE_LINES);
  for (const l of msg) out.push(`  ${l}`);
  if (f.message.length > MAX_MESSAGE_LINES) out.push(`  ... +${f.message.length - MAX_MESSAGE_LINES} more lines in the log`);
  return out;
}

/** steps: [{ name, status:'PASS'|'FAIL'|'ERROR', detail, secs }]; failures: test failures; tscErrors: tsc lines. */
export function renderSummary({ steps, failures = [], tscErrors = [], notes = [] }) {
  const out = [];
  for (const n of notes) out.push(n);
  for (const s of steps) out.push(`${s.name.padEnd(18)} ${s.status.padEnd(5)} ${s.detail ?? ''}  ${s.secs}s`.replace(/\s+$/, ''));
  for (const l of cap(tscErrors, MAX_FAILURES)) out.push(l);
  const shown = failures.slice(0, MAX_FAILURES);
  for (const f of shown) out.push(...renderFailure(f));
  if (failures.length > MAX_FAILURES) out.push(`+${failures.length - MAX_FAILURES} more in the log`);
  return out;
}

export function gateLine(o) {
  return `GATE: result=${o.result} mode=${o.mode} tsc=${o.tsc} tests=${o.passed}/${o.total} failed=${o.failed} skipped=${o.skipped ?? 0} stamp=${o.stamp} secs=${o.secs} log=${o.log}`;
}

// ---------------------------------------------------------------- lock

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** True unless the process is certainly gone: only ESRCH means dead. EPERM (alive, not ours) and anything else count as alive. */
export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code !== 'ESRCH';
  }
}

/**
 * A lock whose owner is a `gate <pid> ...` that is not alive is stale (a gate killed without releasing it): the waiter logs it and takes it over. Atomic:
 * the stale directory is renamed aside (one waiter wins the rename), then removed; the next mkdir takes the lock. Returns true when it was reclaimed.
 */
export function reclaimStale(dir, { alive = pidAlive, log = () => {} } = {}) {
  let owner;
  try {
    owner = fs.readFileSync(path.join(dir, 'owner.txt'), 'utf8').trim();
  } catch {
    return false;
  }
  const m = /^gate (\d+) /.exec(owner);
  if (!m || alive(Number(m[1]))) return false;
  const aside = `${dir}.stale-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(dir, aside);
  } catch {
    return false; // another waiter took it first, or it was released
  }
  log(`gate: the test-lock was held by a dead process (${owner}); reclaimed`);
  try {
    fs.rmSync(aside, { recursive: true, force: true });
  } catch {}
  return true;
}

/** Take the lock directory, waiting in-process. Returns { waitedMs } or throws an Error with code 'LOCK_TIMEOUT'. */
export async function acquireLock({ dir, mode, pid = process.pid, now = () => new Date(), pollMs = LOCK_POLL_MS, timeoutMs = LOCK_TIMEOUT_MS, log = () => {}, sleep = sleepMs, alive = pidAlive }) {
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const started = Date.now();
  let waiting = false;
  for (;;) {
    try {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'owner.txt'), `gate ${pid} ${mode} ${now().toISOString()}\n`);
      if (waiting) log(`gate: got the test-lock after ${Math.round((Date.now() - started) / 1000)}s`);
      return { waitedMs: Date.now() - started };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    if (reclaimStale(dir, { alive, log })) continue;
    if (!waiting) {
      waiting = true;
      let who = 'unknown owner';
      try {
        who = fs.readFileSync(path.join(dir, 'owner.txt'), 'utf8').trim() || who;
      } catch {}
      log(`gate: waiting for the test-lock (held by: ${who}); checking every ${Math.round(pollMs / 1000)}s`);
    }
    if (Date.now() - started >= timeoutMs) {
      const err = new Error(`gave up waiting for the test-lock after ${Math.round((Date.now() - started) / 1000)}s`);
      err.code = 'LOCK_TIMEOUT';
      throw err;
    }
    await sleep(pollMs);
  }
}

/** Remove the lock only when owner.txt is ours (`gate <pid> ...`). Returns true when removed. */
export function releaseLock({ dir, pid = process.pid }) {
  let owner;
  try {
    owner = fs.readFileSync(path.join(dir, 'owner.txt'), 'utf8');
  } catch {
    return false;
  }
  if (!owner.startsWith(`gate ${pid} `)) return false;
  try {
    fs.rmSync(path.join(dir, 'owner.txt'), { force: true });
    fs.rmdirSync(dir);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- plan + child runner

export const jobsRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The real plan for this tree. Each step: { name, kind:'tsc'|'tests', runs:[{ cmd, args, cwd }] }. */
export function buildPlan(mode, root = jobsRoot()) {
  const node = process.execPath;
  const tscJs = (proj) => path.join(root, proj, 'node_modules', 'typescript', 'lib', 'tsc.js');
  const tsc = { name: 'typecheck', kind: 'tsc', runs: [] };
  for (const proj of ['extension', 'headless']) {
    for (const extra of [[], ['-p', 'test']]) {
      if (proj === 'headless' && !fs.existsSync(path.join(root, 'headless', 'package.json'))) continue;
      tsc.runs.push({ cmd: node, args: [tscJs(proj), '--noEmit', '--pretty', 'false', ...extra], cwd: path.join(root, proj) });
    }
  }
  if (mode === 'full') {
    return [tsc, { name: 'tests (full)', kind: 'tests', runs: [{ cmd: node, args: [path.join(root, 'scripts', 'test-run.mjs')], cwd: path.join(root, 'extension') }] }];
  }
  return [tsc, { name: 'tests (changed)', kind: 'tests', runs: [{ cmd: node, args: [path.join(root, 'extension', 'scripts', 'test-changed.mjs')], cwd: path.join(root, 'extension') }] }];
}

/** Run one child, appending its full output to logStream. Never throws: { code, out, error }. */
export function runChild({ cmd, args, cwd }, logStream, track = () => {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: dataTmpEnv() });
    } catch (e) {
      resolve({ code: null, out, error: e.message });
      return;
    }
    track(child);
    const take = (d) => {
      const s = d.toString('utf8');
      out += s;
      logStream.write(s);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', (e) => resolve({ code: null, out, error: e.message }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 1 : 0), out, error: undefined }));
  });
}

// ---------------------------------------------------------------- orchestration

export function logPath(mode, env = process.env, now = new Date()) {
  const dir = path.join(path.resolve(dataTmpEnv(env).TMP ?? os.tmpdir()), 'gate-logs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `gate-${mode}-${now.toISOString().replace(/[:.]/g, '-')}.log`);
}

/**
 * Run the gate. opts: { mode, plan, lockDir, log (file path), say (line printer), pid, pollMs, timeoutMs, runner, stampCheck, track }.
 * Returns { code, line }. Always releases the lock it took, also when a step throws.
 */
export async function runGate(opts) {
  const { mode, plan, lockDir, log, say = console.log, pid = process.pid, pollMs, timeoutMs, runner = runChild, stampCheck, track } = opts;
  const started = Date.now();
  const secs = () => Math.round((Date.now() - started) / 1000);
  const st = { result: 'error', mode, tsc: 'skipped', passed: 0, total: 0, failed: 0, skipped: 0, stamp: 'none', log };
  const finish = (code) => {
    const line = gateLine({ ...st, secs: secs() });
    say(line);
    return { code, line };
  };
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const logStream = fs.createWriteStream(log, { flags: 'a' });
  const closeLog = () => new Promise((r) => logStream.end(r));
  let locked = false;
  try {
    try {
      await acquireLock({ dir: lockDir, mode, pid, pollMs, timeoutMs, log: say });
      locked = true;
    } catch (e) {
      say(`gate: ${e.message}`);
      return finish(2);
    }
    if (stampCheck) {
      const r = await stampCheck();
      if (r.reuse) {
        st.result = 'green';
        st.stamp = 'reused';
        st.passed = r.passed ?? 0;
        st.total = r.total ?? 0;
        say(r.message);
        return finish(0);
      }
      say(`gate: no stamp to reuse (${r.reason}); running`);
    }
    const steps = [];
    const failures = [];
    let tscErrors = [];
    let verdict = 0; // 0 green, 1 red, 2 error
    for (const step of plan) {
      const t0 = Date.now();
      let out = '';
      let infra;
      for (const run of step.runs) {
        const r = await runner(run, logStream, track);
        out += r.out;
        if (r.error) {
          infra = `${path.basename(run.cmd)}: ${r.error}`;
          break;
        }
        step.lastCode = r.code;
        if (step.kind === 'tests') step.code = r.code;
        if (step.kind === 'tsc' && r.code !== 0) step.code = r.code;
      }
      const s = Math.round((Date.now() - t0) / 1000);
      if (step.kind === 'tsc') {
        const p = parseTsc(out);
        tscErrors = p.errors;
        if (infra) {
          steps.push({ name: step.name, status: 'ERROR', detail: infra, secs: s });
          st.tsc = 'fail';
          verdict = 2;
        } else if (step.code && p.count === 0) {
          steps.push({ name: step.name, status: 'ERROR', detail: `exit ${step.code}, no TS errors parsed (see log)`, secs: s });
          st.tsc = 'fail';
          verdict = 2;
        } else if (step.code || p.count > 0) {
          steps.push({ name: step.name, status: 'FAIL', detail: `${p.count} error(s)`, secs: s });
          st.tsc = 'fail';
          verdict = 1;
        } else {
          steps.push({ name: step.name, status: 'PASS', detail: `${step.runs.length} project(s)`, secs: s });
          st.tsc = 'ok';
        }
        if (verdict) break; // never run tests on a tree that does not compile
      } else {
        const p = parseNodeTest(out);
        st.passed += p.pass;
        st.total += p.tests;
        st.failed += p.fail;
        st.skipped += p.skipped + p.cancelled; // skipped or cancelled: counted, so passed+failed+skipped = total
        failures.push(...p.failures);
        if (/test-run: stamp written/.test(out) && step.code === 0) st.stamp = 'written';
        const detail = `${p.pass}/${p.tests} passed, ${p.fail} failed`;
        if (infra) {
          steps.push({ name: step.name, status: 'ERROR', detail: infra, secs: s });
          verdict = 2;
        } else if (p.fail > 0 || (step.code !== 0 && p.failures.length > 0)) {
          steps.push({ name: step.name, status: 'FAIL', detail, secs: s });
          verdict = Math.max(verdict, 1);
        } else if (step.code !== 0) {
          steps.push({ name: step.name, status: 'ERROR', detail: `exit ${step.code} with no test failures parsed (see log)`, secs: s });
          verdict = 2;
        } else {
          steps.push({ name: step.name, status: 'PASS', detail, secs: s });
        }
      }
    }
    for (const l of renderSummary({ steps, failures, tscErrors })) say(l);
    st.result = verdict === 0 ? 'green' : verdict === 1 ? 'red' : 'error';
    if (verdict !== 0) st.stamp = st.stamp === 'written' ? 'none' : st.stamp;
    return finish(verdict);
  } catch (e) {
    say(`gate: infrastructure error: ${e && e.message ? e.message : e}`);
    st.result = 'error';
    return finish(2);
  } finally {
    if (locked) releaseLock({ dir: lockDir, pid });
    await closeLog();
  }
}

// ---------------------------------------------------------------- CLI

function capture(cmd, args, cwd) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: dataTmpEnv() });
    } catch (e) {
      resolve({ code: null, out: e.message });
      return;
    }
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => resolve({ code: null, out: e.message }));
    child.on('close', (code) => resolve({ code, out }));
  });
}

async function main(argv) {
  const mode = argv.includes('--full') ? 'full' : 'changed';
  const dry = argv.includes('--dry');
  const root = jobsRoot();
  const plan = buildPlan(mode, root);
  if (dry) {
    const lines = [`gate --dry (mode=${mode}): would take ${DEFAULT_LOCK_DIR}, then run:`];
    for (const s of plan) for (const r of s.runs) lines.push(`  ${s.name}: ${path.basename(r.cmd)} ${r.args.map((a) => path.relative(root, a) || a).join(' ')}   (in ${path.relative(root, r.cwd) || '.'})`);
    if (mode === 'full') {
      const c = await capture(process.execPath, [path.join(root, 'scripts', 'test-stamp.mjs'), 'check'], root);
      lines.push(`  stamp check first: ${c.out.trim().split(/\r?\n/)[0]}`);
    } else {
      const c = await capture(process.execPath, [path.join(root, 'extension', 'scripts', 'test-changed.mjs'), '--dry'], path.join(root, 'extension'));
      const sel = c.out.trim().split(/\r?\n/);
      lines.push('  test:changed --dry says:');
      for (const l of cap(sel, 30)) lines.push(`    ${l}`);
    }
    lines.push(gateLine({ result: 'dry', mode, tsc: 'skipped', passed: 0, total: 0, failed: 0, stamp: 'none', secs: 0, log: 'none' }));
    console.log(lines.join('\n'));
    return 0;
  }
  const log = logPath(mode);
  const lockDir = process.env.JOBS_TEST_LOCK_DIR || DEFAULT_LOCK_DIR;
  let current;
  const onSignal = (sig) => {
    try {
      current?.kill();
    } catch {}
    releaseLock({ dir: lockDir });
    console.log(gateLine({ result: 'error', mode, tsc: 'skipped', passed: 0, total: 0, failed: 0, stamp: 'none', secs: 0, log }));
    console.log(`gate: stopped by ${sig}`);
    process.exit(2);
  };
  process.once('SIGINT', () => onSignal('SIGINT'));
  process.once('SIGTERM', () => onSignal('SIGTERM'));
  const stampCheck =
    mode === 'full'
      ? async () => {
          const c = await capture(process.execPath, [path.join(root, 'scripts', 'test-stamp.mjs'), 'check'], root);
          const first = c.out.trim().split(/\r?\n/)[0] ?? '';
          if (c.code === 0) {
            const nums = /extension (\d+) pass \/ (\d+) fail, headless (\d+) pass \/ (\d+) fail/.exec(c.out);
            return { reuse: true, message: `gate: reused the green stamp, nothing run. ${first}`, passed: nums ? Number(nums[1]) + Number(nums[3]) : 0, total: nums ? Number(nums[1]) + Number(nums[2]) + Number(nums[3]) + Number(nums[4]) : 0 };
          }
          return { reuse: false, reason: first.replace(/^no reuse: /, '') };
        }
      : undefined;
  const { code } = await runGate({ mode, plan, lockDir, log, stampCheck, track: (c) => (current = c) });
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.log(`gate: ${e && e.message ? e.message : e}`);
      console.log(gateLine({ result: 'error', mode: 'changed', tsc: 'skipped', passed: 0, total: 0, failed: 0, stamp: 'none', secs: 0, log: 'none' }));
      process.exit(2);
    },
  );
}
