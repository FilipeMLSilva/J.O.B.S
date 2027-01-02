#!/usr/bin/env node
// The 2.0.0 real-window E2E (cockpit flows, worktree + repo pick, Expose). NOT part of `verify`; needs a desktop.
// Usage: node scripts/e2e-v2.mjs --part all|cockpit|flow|worktree|expose|v201|v210|v210h|v210k|v220|v230|v240 [--only X01,X03] [--out <dir>] [--screen primary|secondary]
// Output: extension/e2e-output/v2-<part>-<UTC>/ (E2E-REPORT.md, screenshots, logs).
import '../../scripts/use-data-tmp.mjs';
import { guardFullRun } from './e2e/fullGuard.mjs';
guardFullRun(process.argv.includes('--part') ? process.argv.slice(2) : [...process.argv.slice(2), '--part', 'cockpit']); // no --part means the single cockpit part
import fs from 'node:fs';
import path from 'node:path';
import { extRoot, labRoot, here } from './e2e/rig.mjs';
import { Report } from './e2e/report.mjs';
import { boot } from './e2e/boot.mjs';
import { findVsix } from './e2e/vsixPick.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const part = opt('--part', 'cockpit');
if (part === 'all') {
  // The whole rolling portfolio: scripts/e2e-all.mjs runs every part in sequence and writes one summary.
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [path.resolve(here, '..', 'e2e-all.mjs'), ...args.filter((a, i) => !(a === '--part' || args[i - 1] === '--part'))], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
// the exact universal name when present, else any plain or target-suffixed VSIX in dist/ (CI builds win32-x64); fails in words when none
const exactVsix = path.join(labRoot, 'dist', `jobs-${pkg.version}.vsix`);
const vsix = fs.existsSync(exactVsix) ? exactVsix : findVsix(path.join(labRoot, 'dist'));
const utc = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
const outDir = path.resolve(opt('--out', path.join(extRoot, 'e2e-output', `v2-${part}-${utc}`)));
fs.mkdirSync(outDir, { recursive: true });
const report = new Report(outDir);
const only = opt('--only', '') ? opt('--only', '').split(',') : [];
report.only = only;
const PCS = path.join(here, 'e2e', 'probes', 'chat-switch-ext');
const meta = { utc, vsix: path.relative(labRoot, vsix), overlay: true, modelPath: 'vscode.lm provider (fake, vendor copilot) in the test-only companion', placement: '', vscode: '' };

// The portfolio world: worlds-portfolio.mjs, laid down before the window opens.
const portfolio = async (w) => {
  const P = await import('./e2e/worlds-portfolio.mjs');
  const W = await import('./e2e/worlds.mjs');
  P.setPortfolioJira(w);
  P.portfolioViewerWorld(w);
  W.setModel(w, P.PORTFOLIO_MODEL);
  P.seedLedger(w, P.portfolioLedger());
};
// The part runs the po suite (P01 to P10 of scripts/e2e/features-po.mjs, the same checks `e2e-ui.mjs --suite po` runs, dark theme) against the invented PO Jira
// (scripts/e2e/po-world.mjs, read-only except the PO writes it accepts), on the secondary screen like every other part.
let poWorld;
if (part === 'v230') poWorld = await (await import('./e2e/po-world.mjs')).startPoJira({ log: console.log });
// The part runs I01 to I05 of scripts/e2e/features-v240.mjs against the portfolio world plus an invented ServiceNow over loopback HTTP (scripts/e2e/itsm-world.mjs).
let itsmWorld;
if (part === 'v240') itsmWorld = await (await import('./e2e/itsm-world.mjs')).startItsmWorld({ log: console.log });
const bootOpts = {
  v230: poWorld
    ? {
        settings: { 'workbench.colorTheme': 'Default Dark Modern', 'jobs.jira.url': poWorld.url, 'jobs.jira.user': 'powner', 'jobs.po.projects': ['SHOP', 'BILL', 'MOB', 'OPS', 'DATA', 'WEB'], 'jobs.jira.boardOnly': false, 'jobs.cockpit.openIn': 'editor' },
        beforeLaunch: async (w) => (await import('./e2e/features-po.mjs')).seedPo(w),
      }
    : undefined,
  cockpit: { env: { JOBS_SANDBOX_ALLOW_MERGE: '1' }, settings: { 'jobs.github.mergeMethod': 'squash' } },
  // Flow mode (X11): the merge card is pressed for real against the stand-in GitHub
  flow: { env: { JOBS_SANDBOX_ALLOW_MERGE: '1' }, settings: { 'jobs.github.mergeMethod': 'squash' } },
  worktree: { workspace: 'parent', settings: { 'jobs.repo': '', 'jobs.routing.repos': [] } },
  expose: { settings: { 'jobs.expose.live': false } },
  v201: { beforeLaunch: portfolio },
  v210: { beforeLaunch: portfolio },
  // The portfolio world, a seeded bell history, and a cockpit last in front three hours ago (so "Since you were away" has something to say).
  // The portfolio world, the invented ServiceNow (client-credentials sign-in from the environment), a monthly credit cap for the bar, and INC0000001 waiting at the routing card.
  v240: itsmWorld
    ? {
        settings: { 'jobs.servicenow.url': itsmWorld.url, 'jobs.servicenow.clientId': 'client-1', 'jobs.budget.creditsPerMonth': 20000 },
        env: { JOBS_SERVICENOW_CLIENT_SECRET: 'secret-1', JOBS_SERVICENOW_USER: 'alice' },
        beforeLaunch: async (w) => {
          await portfolio(w);
          (await import('./e2e/features-v240.mjs')).seedItsm(w);
        },
      }
    : undefined,
  v220: {
    beforeLaunch: async (w) => {
      await portfolio(w);
      const P = await import('./e2e/worlds-portfolio.mjs');
      P.seedNotifyHistory(w);
      await P.seedGlobalState(w, 'filipemlsilva.jobs', { 'jobs.cockpit.lastActiveAt': Date.now() - 3 * 3_600_000, 'jobs.firstRun.wizardAutoOpened': true });
    },
  },
  v210h: { beforeLaunch: async (w) => (await import('./e2e/features-v210h.mjs')).stageHandover(w), extraVsix: [path.join(here, 'fixtures', 'old-install-stub-2.0.1.vsix')] },
  v210k: { beforeLaunch: async (w) => (await import('./e2e/features-v210h.mjs')).stageHandover(w, { own: true }), extraVsix: [path.join(here, 'fixtures', 'old-install-stub-2.0.1.vsix')] },
}[part];
if (!bootOpts) throw new Error(`unknown --part ${part}`);
// the cockpit is driven as an editor tab (the parts close the Secondary Side Bar); the product default since 2026-10-27 is that bar, so every part asks for the editor (found at the 2.3.0 close-out: the cockpit part waited for a cockpit it had just closed)
bootOpts.settings = { 'jobs.cockpit.openIn': 'editor', ...(bootOpts.settings ?? {}) };

let session;
let code = 0;
try {
  session = await boot({ vsix, overlay: process.env.JOBS_E2E_NO_OVERLAY !== "1",  screen: opt('--screen', 'primary'), report, launchArgs: [`--extensionDevelopmentPath=${PCS}`], ...bootOpts });
  const { rig, w } = session;
  meta.placement = rig.placement.note;
  const ctx = { rig, w, report, outDir, args, pkg, only, theme: 'dark', screensDir: 'screens' };
  await new Promise((r) => setTimeout(r, 5000));
  if (part === 'cockpit') {
    await (await import('./e2e/features-cockpit.mjs')).runCockpit(ctx);
    await (await import('./e2e/features-cockpit2.mjs')).runCockpit2(ctx);
    await (await import('./e2e/features-cockpit4.mjs')).runCockpit4(ctx);
    await (await import('./e2e/features-topbar.mjs')).runTopbar(ctx);
  }
  if (part === 'flow') await (await import('./e2e/features-flow.mjs')).runFlow(ctx);
  if (part === 'v201') await (await import('./e2e/features-v201.mjs')).runV201(ctx);
  if (part === 'v210') await (await import('./e2e/features-v210.mjs')).runV210(ctx);
  if (part === 'v210h' || part === 'v210k') await (await import('./e2e/features-v210h.mjs')).runV210h(ctx, { kept: part === 'v210k' });
  if (part === 'v220') await (await import('./e2e/features-v220.mjs')).runV220(ctx);
  if (part === 'v230') await (await import('./e2e/features-po.mjs')).runPo({ rig, w, report, outDir, theme: 'dark', tag: 'v230', world: poWorld });
  if (part === 'v240') await (await import('./e2e/features-v240.mjs')).runV240(ctx, { itsm: itsmWorld });
  if (part === 'worktree') await (await import('./e2e/features-worktree.mjs')).runWorktree(ctx);
  if (part === 'expose') await (await import('./e2e/features-expose.mjs')).runExpose(ctx);
} catch (e) {
  code = 2;
  report.bug(`harness error: ${e.stack || e.message}`);
  console.error(e);
} finally {
  await session?.shutdown(outDir);
  await poWorld?.close();
  await itsmWorld?.close();
}
const file = report.write(meta);
const c = report.counts();
console.log(`\n[e2e-v2] ${part}: ${c.PASS} PASS, ${c.FAIL} FAIL, ${c.SKIP} SKIP. Report: ${file}`);
process.exit(code || (c.FAIL ? 1 : 0));
