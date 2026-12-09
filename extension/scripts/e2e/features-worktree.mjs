// The portfolio part `worktree`: the window opens the PARENT folder that holds both repositories (no single repo, `jobs.repo` empty, no routing yet).
//   W01 the cockpit works with no repository configured: the board's tickets are there, no pull request row, no error report, the sidecar is up
//   W02 the repositories are adopted from settings while the window runs (jobs.repo + jobs.routing.repos): after a refresh the pull requests of
//       BOTH repositories are rows, and a ticket whose branches live in the two repositories is one collapsed item (the branch scan reads both)
// The git worktree a Join/Takeover run makes is checked by the unit tests (devagent/pipeline, jobs-pipeline) and HUMAN-CHECKLIST sections 34 and 35
// (it needs the Dev chat's agent to run).
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import * as W from './worlds.mjs';
import * as P from './worlds-portfolio.mjs';
import { openCockpit, cockpitSid, rowsOf, waitRowKeys } from './cockpit-ui.mjs';
import { walk, storageDir } from './features-m3.mjs';

export async function runWorktree(ctx, { screensDir = 'screens' } = {}) {
  const { rig, w, report } = ctx;

  await report.feature('W01', 'A window on the parent folder, with no repository configured: the cockpit still works', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    await openCockpit(rig, { clean: false });
    const sid = await waitRowKeys(rig, ['ABC-101', 'ABC-110']);
    await sleep(3000);
    const rows = await rowsOf(rig, await cockpitSid(rig));
    f.ev(`rows: ${rows.map((r) => `${r.group}:${r.key}=${r.pill}`).join(' | ')}`);
    f.check(rows.some((r) => r.key === 'ABC-110') && rows.some((r) => r.key === 'ABC-103'), 'the board\'s tickets are rows (Jira needs no repository)', rows.map((r) => r.key).join(','));
    f.check(!rows.some((r) => /^PR #/.test(r.key ?? '')), 'no pull request row: there is no repository to list them from', rows.filter((r) => /^PR/.test(r.key ?? '')).map((r) => r.key).join(','));
    f.check(await rig.eval(sid, "!!document.querySelector('.lamp.up')"), 'the sidecar is up');
    const reports = fs.existsSync(path.join(storageDir(w), 'incident-reports')) ? walk(path.join(storageDir(w), 'incident-reports')).filter((p) => /\.md$/.test(p) && !/_copilot_model-fallback/.test(p)) : [];
    f.check(reports.length === 0, 'no breakage report was written for the missing repository (a model-fallback report is about the stand-in having no Opus, not about the repository)', reports.map((p) => path.basename(p)).join(', '));
    await f.shot(rig, path.join(screensDir, 'w01-no-repo.png'), 'the cockpit with no repository configured');
  });

  await report.feature('W02', 'Adopting the repositories from settings while the window runs: both repositories\' pull requests and branches appear', async (f) => {
    P.setPortfolioJira(w);
    P.portfolioViewerWorld(w);
    rig.writeSettings({
      'jobs.repo': 'ghe.example.test/acme/widget-api',
      'jobs.routing.repos': [
        { name: 'ghe.example.test/acme/widget-api', path: w.api.repo },
        { name: 'ghe.example.test/acme/widget-web', path: w.web.repo },
      ],
    });
    await sleep(2500);
    const sid0 = await cockpitSid(rig);
    await rig.eval(sid0, "document.querySelector('[data-act=\"refresh\"]') && document.querySelector('[data-act=\"refresh\"]').click()").catch(() => {});
    const sid = await waitRowKeys(rig, ['ABC-401', '#43'], 180000);
    const rows = await rowsOf(rig, sid);
    f.ev(`rows: ${rows.map((r) => `${r.group}:${r.key}=${r.pill}`).join(' | ')}`);
    f.check(rows.some((r) => r.key === 'PR #43'), 'a pull request of the first repository is a row (acme/widget-api)', rows.map((r) => r.key).join(','));
    const g = await rig.eval(sid, "(() => { const e = [...document.querySelectorAll('.prgroup')].find((x) => /ABC-401/.test(x.textContent)); return e ? e.textContent.replace(/\\s+/g, ' ') : null; })()");
    f.check(!!g && /2 pull requests/.test(g) && /2 repos/.test(g), 'ABC-401 is ONE item over BOTH repositories (acme/widget-api #31 and acme/widget-web #32, plus a branch)', String(g));
    await f.shot(rig, path.join(screensDir, 'w02-two-repos.png'), 'both repositories adopted');
    f.check(fs.existsSync(path.join(w.api.repo, '.git')) && fs.existsSync(path.join(w.web.repo, '.git')), 'both seeded repositories are real git repositories under the parent folder', `${w.api.repo} ${w.web.repo}`);
    void W;
  });
}
