// Builds the whole fake account and the throwaway window; shared by scripts/e2e-vscode.mjs and by exploration scripts.
import fs from 'node:fs';
import path from 'node:path';
import { Rig, buildWorld, loadWorld, removeWorld, ensureStandIns, findCode, extRoot, labRoot, here as rigHere } from './rig.mjs';
import { setBoard, setJiraWorld, setModel, setViewerWorld, setFeed, feedFrame, BOARD_BASE, TICKET } from './worlds.mjs';

export const SETTINGS = (w) => ({
  'workbench.startupEditor': 'none',
  'security.workspace.trust.enabled': false,
  'update.mode': 'none',
  'telemetry.telemetryLevel': 'off',
  'workbench.tips.enabled': false,
  'extensions.autoUpdate': false,
  'extensions.ignoreRecommendations': true,
  'window.dialogStyle': 'custom',
  'window.titleBarStyle': 'custom',
  'window.commandCenter': false,
  'files.simpleDialog.enable': true, // file pickers render inside the workbench, so they can be driven (a native one cannot)
  'workbench.colorTheme': 'Default Dark Modern',
  'editor.minimap.enabled': false,
  'git.autofetch': false,
  'git.openRepositoryInParentFolders': 'never',
  'chat.commandCenter.enabled': false,
  'jobs.repo': 'ghe.example.test/acme/widget-api',
  'jobs.jira.projectKey': 'ABC',
  'jobs.dev.codeWrittenBy': 'local',
  'jobs.routing.repos': [
    { name: 'ghe.example.test/acme/widget-api', path: w.api.repo },
    { name: 'ghe.example.test/acme/widget-web', path: w.web.repo },
  ],
});

/** Installs the VSIX into a throwaway profile, launches the window, starts the approver. Returns { rig, w, shutdown }. */
export async function boot({ vsix, launchArgs = [], overlay = false, screen = 'secondary', keep = false, settings = {}, log = console.log, report, reuse, env = {}, workspace = 'repo', beforeLaunch, extraVsix = [], approverPausedAtStart = false }) {
  const exe = findCode();
  if (!exe) throw new Error('VS Code not found; set JOBS_VSCODE to Code.exe');
  if (!fs.existsSync(vsix)) throw new Error(`VSIX not found: ${vsix}`);
  ensureStandIns();
  const w = reuse ? loadWorld(reuse) : buildWorld({ keep });
  fs.cpSync(path.join(rigHere, 'companion'), w.companion, { recursive: true });
  if (workspace === 'parent') w.repo = w.work; // the window opens the PARENT folder that holds both seeded repos
  const rig = new Rig(w, { screen, env });
  rig.exe = exe;
  if (report) report.rig = rig; // a check that throws takes a picture of the window
  const rest = await rig.startStandIns();
  log(`[e2e] stand-ins: GitHub relay ${rest.githubApi}, Jira REST ${rest.jiraUrl}`);
  // The fake account: invented data only.
  if (!reuse) {
    fs.writeFileSync(path.join(w.state, 'ticket.json'), JSON.stringify(TICKET, null, 2));
    setBoard(w, BOARD_BASE);
    setJiraWorld(w);
    // The GitHub client is HTTP now: with no world the Inbox/PRs polls get 'Could not resolve to a Repository' and 502s and file incident reports (Health then says broken). A quiet baseline world; features set their own.
    setViewerWorld(w);
    setFeed(w, [feedFrame(0, [])]);
    setModel(w, []);
  }
  rig.writeSettings({ ...SETTINGS(w), ...settings });
  log(`[e2e] VS Code: ${exe}\n[e2e] VSIX: ${vsix}\n[e2e] world: ${w.root}`);
  if (!reuse) {
    const inst = rig.installVsix(vsix);
    report?.note(`VSIX install: ${inst.out}`);
    if (!inst.ok) throw new Error('the VSIX did not install');
    // More installs beside it (the 2.1.0 handover test installs the previous publisher's 2.0.1).
    for (const extra of extraVsix) {
      const e = rig.installVsix(extra);
      report?.note(`extra VSIX install (${path.basename(extra)}): ${e.out}`);
      if (!e.ok) throw new Error(`the extra VSIX ${extra} did not install`);
    }
  }
  if (overlay) {
    const dir = rig.overlayDist(path.join(extRoot, 'dist'));
    const sc = path.join(labRoot, 'target', 'debug', process.platform === 'win32' ? 'jobs-core.exe' : 'jobs-core');
    if (fs.existsSync(sc)) fs.copyFileSync(sc, path.join(w.ext, dir, 'bin', `${process.platform}-${process.arch}`, path.basename(sc)));
    report?.note(`--overlay-dist: freshly built dist/ and target/debug/jobs-core laid over the installed copy (${dir}) in the throwaway profile only`);
  }
  if (beforeLaunch) await beforeLaunch(w);
  await rig.launch({ extraArgs: launchArgs });
  // K01: a question J.O.B.S asks at window start (the blanket) must reach the feature, not the approver's decline.
  if (approverPausedAtStart) rig.approverPaused = true;
  rig.startApprover();
  const shutdown = async (outDir) => {
    try {
      if (outDir) {
        fs.mkdirSync(outDir, { recursive: true });
        fs.writeFileSync(path.join(outDir, 'extension-host-console.log'), rig.extLog.map((l) => `${new Date(l.t).toISOString()} ${l.type ?? ''} ${l.text}`).join('\n'));
        fs.writeFileSync(path.join(outDir, 'standin-journal.jsonl'), fs.readFileSync(w.journal));
        fs.writeFileSync(path.join(outDir, 'model-journal.jsonl'), fs.readFileSync(w.modelJournal));
        if (rig.dialogLog) fs.writeFileSync(path.join(outDir, 'approvals.json'), JSON.stringify(rig.dialogLog, null, 2));
      }
    } catch {}
    rig.stopApprover?.();
    await rig.stop();
    if (!keep) removeWorld(w);
    else log(`[e2e] kept ${w.root}`);
  };
  return { rig, w, shutdown };
}
