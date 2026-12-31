#!/usr/bin/env node
// Did this change make J.O.B.S better or worse to work with? `node sandbox/baseline.mjs [<scenario id>...] [--save] [--lanes N]`.
// Runs the scenarios (all of them by default) with the stand-in model and compares what each one took with sandbox/baseline.json:
// questions put to the person, calls to the model, tokens sent (an estimate, 4 characters each) and time. `--save` makes this run the new baseline.
// No real model is called and nothing is spent. Exit code 1 only when a scenario fails: a run that costs more is shown, never refused,
// because a dearer run can be the right change. Time depends on the machine, so it is shown in the total only.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listScenarios } from './run.mjs';

const SANDBOX = path.dirname(fileURLToPath(import.meta.url));
export const BASELINE = path.join(SANDBOX, 'baseline.json');
const COUNTS = ['questions', 'calls', 'tokens'];

/** One line of the figures file per scenario; a scenario that ran twice keeps its last. */
export function readFigures(text) {
  const by = {};
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    const { id, ...rest } = JSON.parse(l);
    by[id] = rest;
  }
  return Object.fromEntries(Object.entries(by).sort(([a], [b]) => a.localeCompare(b)));
}

export function totals(figures) {
  const all = Object.values(figures);
  const sum = (k) => all.reduce((n, f) => n + (f[k] ?? 0), 0);
  return { scenarios: all.length, passed: all.filter((f) => f.pass).length, questions: sum('questions'), calls: sum('calls'), tokens: sum('tokens'), seconds: Math.round(sum('ms') / 1000) };
}

const signed = (n) => (n > 0 ? `+${n}` : String(n));

/** The comparison as Markdown. Only scenarios in both are compared, so a run of three is not measured against all. */
export function compare(now, before) {
  const L = [];
  const t = totals(now);
  const failed = Object.entries(now).filter(([, f]) => !f.pass).map(([id]) => id);
  L.push(`${t.passed} of ${t.scenarios} scenarios passed${failed.length ? `; failed: ${failed.join(', ')}` : ''}.`, '');
  const both = Object.keys(now).filter((id) => before?.[id]);
  const pick = (from) => Object.fromEntries(both.map((id) => [id, from[id]]));
  if (!both.length) {
    L.push('| | now |', '|---|---|', ...COUNTS.map((k) => `| ${k} | ${t[k]} |`), `| seconds | ${t.seconds} |`, '', 'No baseline to compare with. `--save` makes this run the baseline.');
    return L.join('\n');
  }
  const a = totals(pick(before));
  const b = totals(pick(now));
  L.push(`| ${both.length} scenarios in both | baseline | now | change |`, '|---|---|---|---|');
  for (const k of [...COUNTS, 'seconds']) L.push(`| ${k} | ${a[k]} | ${b[k]} | ${signed(b[k] - a[k])}${a[k] ? ` (${signed(Math.round(((b[k] - a[k]) / a[k]) * 100))}%)` : ''} |`);
  const moved = both
    .map((id) => ({ id, d: COUNTS.map((k) => (now[id][k] ?? 0) - (before[id][k] ?? 0)) }))
    .filter((m) => m.d[0] !== 0 || m.d[1] !== 0 || Math.abs(m.d[2]) > Math.max(50, (before[m.id].tokens ?? 0) * 0.02))
    .sort((x, y) => Math.abs(y.d[2]) - Math.abs(x.d[2]));
  L.push('', moved.length ? 'What moved:' : 'No scenario moved.');
  for (const m of moved) L.push(`- ${m.id}: ${COUNTS.map((k, i) => (m.d[i] ? `${signed(m.d[i])} ${k}` : '')).filter(Boolean).join(', ')}`);
  const fresh = Object.keys(now).filter((id) => !before[id]);
  if (fresh.length) L.push('', `Not in the baseline: ${fresh.join(', ')}.`);
  return L.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf('--lanes');
  const lanes = Math.max(1, at >= 0 ? Number(args[at + 1]) || 1 : 3);
  const asked = args.filter((a, i) => !a.startsWith('--') && (at < 0 || i !== at + 1));
  const all = listScenarios();
  const ids = asked.length ? asked.map((x) => all.find((s) => s === x || s.startsWith(`${x}-`)) ?? x) : all;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-figures-'));
  const file = path.join(dir, 'figures.jsonl');
  fs.writeFileSync(file, '');
  const queue = [...ids];
  const lane = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const code = await new Promise((done) => {
        const p = spawn(process.execPath, [path.join(SANDBOX, 'run.mjs'), id], { stdio: 'ignore', windowsHide: true, env: { ...process.env, JOBS_SANDBOX_FIGURES: file } });
        p.on('close', done);
        p.on('error', () => done(1));
      });
      process.stderr.write(`${code === 0 ? 'ok  ' : 'FAIL'} ${id}\n`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(lanes, ids.length) }, lane));
  const now = readFigures(fs.readFileSync(file, 'utf8'));
  for (const id of ids) now[id] ??= { pass: false, questions: 0, calls: 0, tokens: 0, ms: 0 }; // the runner itself broke
  fs.rmSync(dir, { recursive: true, force: true });
  const before = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')).scenarios : undefined;
  console.log(compare(now, before));
  if (args.includes('--save')) {
    const failed = Object.values(now).some((f) => !f.pass);
    if (failed) console.log('\nNot saved: a baseline holds only runs that passed.');
    else {
      const scenarios = Object.fromEntries(Object.entries({ ...before, ...now }).filter(([id]) => all.includes(id)).sort(([a], [b]) => a.localeCompare(b)));
      fs.writeFileSync(BASELINE, `${JSON.stringify({ about: 'Written by `node sandbox/baseline.mjs --save`; see that file.', scenarios }, null, 1)}\n`);
      console.log(`\nSaved as the baseline: ${path.relative(process.cwd(), BASELINE)}`);
    }
  }
  process.exitCode = Object.values(now).every((f) => f.pass) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
