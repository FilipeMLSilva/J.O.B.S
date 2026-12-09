#!/usr/bin/env node
// UI-conformance screenshots of the real cockpit (real VS Code window, stand-ins, invented data). NOT part of `verify`; needs a desktop.
// Usage: node scripts/e2e-ui.mjs --theme dark|light [--out <dir>] [--tag m1] [--suite cockpit|po] [--only P09,P10] [--screen primary|secondary]
// --suite po: the 2.3.0 PO cockpit (S1) against a fake PO Jira (scripts/e2e/po-world.mjs); output po-<tag>-<theme>-*.png and report-po-<tag>-<theme>.
// Output: <out>/run-<suite>-<tag>-<theme>.log (the console output), <out>/ui-<tag>-<theme>-*.png (default out: e2e-output\ui-conformance).
import '../../scripts/use-data-tmp.mjs';
import { guardFullRun } from './e2e/fullGuard.mjs';
guardFullRun(process.argv.slice(2));
import fs from 'node:fs';
import path from 'node:path';
import { extRoot, labRoot } from './e2e/rig.mjs';
import { Report } from './e2e/report.mjs';
import { boot } from './e2e/boot.mjs';
import { runUi, seedLedger } from './e2e/features-ui.mjs';
import { runPo, seedPo } from './e2e/features-po.mjs';
import { startPoJira } from './e2e/po-world.mjs';
import { findVsix } from './e2e/vsixPick.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const theme = opt('--theme', 'dark');
const tag = opt('--tag', 'm1');
const suite = opt('--suite', 'cockpit');
const screen = opt('--screen', suite === 'po' ? 'secondary' : 'primary');
const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
// The throwaway profile installs the newest packaged VSIX that exists, then lays the freshly built dist/ over it.
// Plain (`jobs-X.Y.Z.vsix`) or target-suffixed (`jobs-X.Y.Z-win32-x64.vsix`, what CI builds); fails in words when there is none.
const vsix = findVsix(path.join(labRoot, 'dist'));
const outDir = path.resolve(opt('--out', 'e2e-output/ui-conformance'));
fs.mkdirSync(outDir, { recursive: true });
// The run's console output is kept next to its shots (`run-<suite>-<tag>-<theme>.log`), so a run can be read afterwards. Written line by line, so a
// run that dies still leaves what it said. Everything the run prints (console.log/info/warn/error) goes to the file as well as the terminal.
const runLog = path.join(outDir, `run-${suite}-${tag}-${theme}.log`);
fs.writeFileSync(runLog, `# e2e-ui ${args.join(' ')}  started ${new Date().toISOString()}
`);
for (const m of ['log', 'info', 'warn', 'error']) {
  const orig = console[m].bind(console);
  console[m] = (...a) => {
    orig(...a);
    try {
      fs.appendFileSync(runLog, `${a.map((x) => (typeof x === 'string' ? x : x instanceof Error ? (x.stack ?? String(x)) : JSON.stringify(x))).join(' ')}
`);
    } catch {
      // the log must never fail the run
    }
  };
}
const report = new Report(path.join(outDir, suite === 'po' ? `report-po-${tag}-${theme}` : `report-${tag}-${theme}`));
// close-out: `--only P09,P10` runs just those features (a feature of the po suite starts from its own navigation, so it can run alone).
if (opt('--only', '')) report.only = opt('--only', '').split(',');
const PCS = path.join(extRoot, 'scripts', 'e2e', 'probes', 'chat-switch-ext');
let session;
let poWorld;
let code = 0;
try {
  if (suite === 'po') poWorld = await startPoJira({ log: console.log });
  session = await boot({
    vsix, overlay: true, screen, report, launchArgs: [`--extensionDevelopmentPath=${PCS}`],
    settings: {
      'workbench.colorTheme': theme === 'light' ? 'Default Light Modern' : 'Default Dark Modern',
      ...(suite === 'po' ? { 'jobs.jira.url': poWorld.url, 'jobs.jira.user': 'powner', 'jobs.po.projects': ['SHOP', 'BILL', 'MOB', 'OPS', 'DATA', 'WEB'], 'jobs.jira.boardOnly': false, 'jobs.cockpit.openIn': 'editor' } : {}),
      // the Dev cockpit suite drives the cockpit as an editor tab (its steps close the Secondary Side Bar); since 2026-10-27 the default is the Secondary Side Bar, so the suite asks for the editor (found at the 2.3.0 close-out: every step waited for a cockpit that had just been closed)
      ...(suite === 'cockpit' ? { 'jobs.cockpit.openIn': 'editor' } : {}),
    },
    beforeLaunch: (w) => (suite === 'po' ? seedPo(w) : seedLedger(w)),
  });
  const { rig, w } = session;
  await new Promise((r) => setTimeout(r, 5000));
  if (suite === 'po') await runPo({ rig, w, report, outDir, theme, tag, world: poWorld });
  else await runUi({ rig, w, report, outDir, theme, tag });
} catch (e) {
  code = 2;
  console.error(e);
} finally {
  await session?.shutdown(path.join(outDir, suite === 'po' ? `report-po-${tag}-${theme}` : `report-${tag}-${theme}`));
  await poWorld?.close();
}
// a failed check is a finding, so it fails the run (before this only a thrown error did, and a run with FAILs exited 0).
const failed = report.counts().FAIL;
if (failed > 0 && code === 0) code = 1;
console.log(`[e2e-ui] done (${theme}) exit ${code}${failed ? ` (${failed} feature(s) FAIL)` : ''}`);
process.exit(code);
