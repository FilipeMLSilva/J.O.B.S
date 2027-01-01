#!/usr/bin/env node
// The rolling real-window E2E portfolio: every part of scripts/e2e-v2.mjs, one after the other, on the chosen screen, with ONE summary report.
// Usage: node scripts/e2e-all.mjs [--screen secondary|primary] [--out <dir>] [--parts cockpit,worktree,...] [--only X01,V08,...]
// (also: node scripts/e2e-v2.mjs --part all [...same flags])
// Each part boots its own throwaway VS Code window (a part is a world), so a failure in one never hides another. NOT part of `verify`; needs a desktop.
// Output: <out>/E2E-PORTFOLIO.md (the summary), <out>/<part>/E2E-REPORT.md (each part's own report with its screenshots and logs).
import '../../scripts/use-data-tmp.mjs';
import { guardFullRun } from './e2e/fullGuard.mjs';
guardFullRun(process.argv.slice(2));
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { exitCode, zeroFeatureFailure } from './e2e/runVerdict.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const extRoot = path.resolve(here, '..');
const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);

/** The parts in the order they run: what each part checks (the versions that introduced the features) is in TESTING.md "E2E portfolio". */
export const PARTS = ['cockpit', 'flow', 'worktree', 'expose', 'v201', 'v210', 'v210h', 'v210k', 'v220', 'v230', 'v240'];

const utc = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
const out = path.resolve(opt('--out', path.join(extRoot, 'e2e-output', `portfolio-${utc}`)));
const screen = opt('--screen', 'secondary');
const parts = opt('--parts', '') ? opt('--parts', '').split(',') : PARTS;
const only = opt('--only', '');
fs.mkdirSync(out, { recursive: true });

const rows = [];
const started = Date.now();
for (const part of parts) {
  const dir = path.join(out, part);
  const t0 = Date.now();
  console.log(`\n[e2e-all] ===== ${part} =====`);
  const r = spawnSync(process.execPath, [path.join(here, 'e2e-v2.mjs'), '--part', part, '--screen', screen, '--out', dir, ...(only ? ['--only', only] : [])], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, cwd: extRoot });
  const text = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.log'), text);
  const m = /\[e2e-v2\] (\S+): (\d+) PASS, (\d+) FAIL, (\d+) SKIP\./.exec(text);
  const fails = [...text.matchAll(/^\s+FAIL\s+(.+)$/gm)].map((x) => x[1].slice(0, 220));
  const features = [...text.matchAll(/^== (\S+) /gm)].map((x) => x[1]);
  rows.push({ part, pass: m ? Number(m[2]) : 0, fail: m ? Number(m[3]) : 0, skip: m ? Number(m[4]) : 0, ran: !!m, code: r.status, secs: Math.round((Date.now() - t0) / 1000), fails, features });
  console.log(m ? `[e2e-all] ${part}: ${m[2]} PASS, ${m[3]} FAIL, ${m[4]} SKIP (${rows.at(-1).secs} s)` : `[e2e-all] ${part}: did not finish (exit ${r.status}); see ${path.join(dir, 'run.log')}`);
}

const total = rows.reduce((a, r) => ({ pass: a.pass + r.pass, fail: a.fail + r.fail, skip: a.skip + r.skip }), { pass: 0, fail: 0, skip: 0 });
const broken = rows.filter((r) => !r.ran).length;
const line = `${total.pass} PASS, ${total.fail} FAIL, ${total.skip} SKIP across ${rows.length} parts (${rows.reduce((n, r) => n + r.features.length, 0)} features)${broken ? `, ${broken} part(s) did not finish` : ''}`;
const md = [
  '# J.O.B.S real-window E2E portfolio',
  '',
  `Run: ${utc} UTC | ${Math.round((Date.now() - started) / 60000)} min | screen: ${screen}${only ? ` | only: ${only}` : ''}`,
  '',
  `**${line}**`,
  ...(zeroFeatureFailure(rows) ? ['', `**${zeroFeatureFailure(rows)}**`] : []),
  '',
  '| Part | PASS | FAIL | SKIP | Features | Time | Report |',
  '|---|---|---|---|---|---|---|',
  ...rows.map((r) => `| ${r.part} | ${r.pass} | ${r.fail} | ${r.skip} | ${r.features.join(', ')} | ${r.secs} s | ${r.part}/E2E-REPORT.md${r.ran ? '' : ' (did not finish: run.log)'} |`),
  '',
  ...(rows.some((r) => r.fails.length) ? ['## Failures', '', ...rows.flatMap((r) => r.fails.map((x) => `- ${r.part}: ${x}`)), ''] : []),
].join('\n');
fs.writeFileSync(path.join(out, 'E2E-PORTFOLIO.md'), md);
console.log(`\n[e2e-all] ${line}. Report: ${path.join(out, 'E2E-PORTFOLIO.md')}`);
const zero = zeroFeatureFailure(rows);
if (zero) console.error(`[e2e-all] ${zero}`);
process.exit(exitCode({ fail: total.fail, broken }, rows));
