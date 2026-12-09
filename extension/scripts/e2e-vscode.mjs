#!/usr/bin/env node
// The real-window, whole-product E2E of J.O.B.S: `npm run e2e:vscode` (NOT part of `verify`: it needs a desktop and a local VS Code).
//
// It builds a throwaway real VS Code (own --user-data-dir and --extensions-dir, a throwaway HOME), installs the release VSIX,
// puts the sandbox stand-ins (gh, the Jira Data Center connector as `uvx`, hook-carrying seed repos with bare origins) first on the
// window's PATH, registers a fake Copilot model provider through a test-only companion extension (never shipped), and then drives
// every feature through CDP and the command palette, asserting what is on screen, in the extension host's console, in the
// stand-ins' journal and in git. Output: extension/e2e-output/<UTC>/ (screenshots, E2E-REPORT.md).
//
// Usage: node scripts/e2e-vscode.mjs [--vsix <path>] [--out <dir>] [--keep] [--screen secondary|primary]
//                                    [--overlay-dist] [--only F01,F02] [--stage m1|m2|m3|m4]
//   --overlay-dist  lay extension/dist (and target/debug/jobs-core) over the installed copy, to test source fixes before repackaging
//   --only F13      runs F13 and the features it needs (see scripts/e2e/deps.mjs); --no-prereq runs only what is named
//   --screen        secondary (the default when a second monitor exists; with one monitor the window is minimised) or primary
//
// Safety (same rules as smoke-vscode.mjs): it only deletes the one mkdtemp folder it made under the OS temp dir, only stops the
// process tree it spawned (by pid), and never touches another VS Code window. The window is moved to a secondary monitor without
// being activated.
import '../../scripts/use-data-tmp.mjs'; // JOBS_DATA_DIR (opt-in): the temp root moves to $JOBS_DATA_DIR/tmp before anything reads os.tmpdir()
import { guardFullRun } from './e2e/fullGuard.mjs';
guardFullRun(process.argv.slice(2));
import fs from 'node:fs';
import path from 'node:path';
import { extRoot, labRoot } from './e2e/rig.mjs';
import { Report } from './e2e/report.mjs';
import { boot } from './e2e/boot.mjs';
import { runM1 } from './e2e/features-m1.mjs';
import { expandOnly } from './e2e/deps.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const flag = (name) => args.includes(name);

const pkg = JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8'));
const vsix = path.resolve(opt('--vsix', path.join(labRoot, 'dist', `jobs-${pkg.version}.vsix`)));
const utc = new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
const outDir = path.resolve(opt('--out', path.join(extRoot, 'e2e-output', utc)));
const asked = opt('--only', '') ? opt('--only', '').split(',') : [];
// --only F13 also runs what F13 needs (the wizard that configures the account); --no-prereq turns that off.
const { only, why: prereqOf } = expandOnly(asked, { prereq: !flag('--no-prereq') });
const stageNo = Number(/\d/.exec(opt('--stage', 'm4'))?.[0] ?? 4);

const report = new Report(outDir);
report.only = only;
report.prereqOf = prereqOf;
// What this harness found in the shipped 1.4.1 (each is fixed in the source with a regression test; see TESTING.md). The first two
// make J.O.B.S unusable on a clean profile, so the shipped VSIX needs a new release.
const FOUND = [
  'FIXED: every sidecar request failed with "Maximum call stack size exceeded" (Home: Sidecar Down): guardSidecar returns a Proxy with no set trap and learn/usage.ts observeSidecar assigned sidecar.request on it, so the wrapper landed on the raw manager. extension/src/resilience/sidecarGuard.ts; test extension/test/regression/sidecar_guard_wrap.test.ts. Baseline: e2e-output/baseline-1.4.1-vsix-as-shipped/.',
  'FIXED: record/init opened the VS Code global storage folder undefined_publisher.jobs as the record FILE (a dot in a directory name): "record store io error: access denied" on every start. jobs-core/src/record_rpc.rs; test jobs-core/tests/regression/record_dir_with_dot.rs.',
  'FIXED: Dispatch Review always ended with the toast "did not finish: draft_ready." (success statuses draft_ready and posted were treated as failures). extension/src/notify/service.ts; test extension/test/regression/notify_followup.test.ts.',
  'FIXED: Show Status always said "sidecar not yet connected" and never named the version. extension/src/status.ts; test extension/test/regression/status_message.test.ts.',
  'FIXED: the Health report line read "J.O.B.S is needs attention". jobs-health/src/lib.rs; test jobs-health/tests/regression/summary_line.rs.',
  'FIXED: Stop everything did not stop a ticket already running in the editor: the Apply and Commit questions were still asked and, approved, went through. extension/src/devagent/killGate.ts wired into the approval port; test extension/test/regression/kill_gate.test.ts.',
];
for (const b of FOUND) report.bug(b);
report.note('By design (Stage 37), the card of a ticket someone else owns still offers Refine in PO mode (it only drafts; the comment it would post asks first). HUMAN-CHECKLIST section 36 says "no write button" for such a ticket: that sentence predates the refine buttons.');
report.note('Windows: the stand-ins are .exe launchers and the window is moved with SetWindowPos. On macOS the launchers are shebang scripts, the window placement step is skipped (the OS places the window), taskkill becomes SIGTERM, and the Code path is /Applications/Visual Studio Code.app.');
report.note('The scan step warns "Copilot Chat: not found": the throwaway profile has no Copilot Chat extension. Copilot itself is the fake provider; the chat panel needs a model named through workbench.action.chat.open (modelSelector) because the real picker lists nothing while signed out.');
report.note('The window first appears where Windows puts it and is moved to the secondary monitor a moment later, never activated. With one monitor it would be minimised.');
const meta = { utc, vsix: path.relative(labRoot, vsix), overlay: flag('--overlay-dist'), modelPath: 'vscode.lm language-model provider API (registerLanguageModelChatProvider, vendor copilot) in a test-only companion extension; no CLI fallback needed', placement: '', vscode: '' };

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  let code = 0;
  let session;
  let sessionOut = outDir;
  try {
    // K01 alone: its throwaway ~/.copilot is seeded BEFORE the window starts, because the blanket is asked once, at start (roster/manager.ts onStart).
    const kAlone = only.length > 0 && only.every((id) => id === 'K01');
    const { seedCopilot, K_SETTINGS } = await import('./e2e/features-k.mjs');
    session = await boot({ vsix, overlay: flag('--overlay-dist'), screen: opt('--screen', 'secondary'), keep: flag('--keep'), report, ...(kAlone ? { beforeLaunch: (w0) => seedCopilot(path.join(w0.home, '.copilot')), approverPausedAtStart: true, settings: K_SETTINGS } : {}) });
    const { rig, w } = session;
    meta.placement = rig.placement.moved ? `moved to the secondary monitor without activation (${rig.placement.note})` : `not moved (${rig.placement.note})`;
    report.note(`window placement: ${meta.placement}`);
    const ctx = { rig, w, report, outDir, args, pkg, only, stageNo, theme: 'dark', commands: Object.fromEntries(pkg.contributes.commands.map((c) => [c.command, c.title])) };
    await runM1(ctx);
    meta.vscode = ctx.vscodeVersion ?? '';
    if (stageNo >= 2) {
      const { runM2 } = await import('./e2e/features-m2.mjs');
      await runM2(ctx);
    }
    if (stageNo >= 2 || only.some((id) => /^J\d\d$/.test(id))) {
      // The credit budget, the master chat and the handoff chats (J01, J02). `--only J02` runs it alone (with the wizard it needs).
      const { runJ } = await import('./e2e/features-j.mjs');
      await runJ(ctx);
    }
    if (stageNo >= 3) {
      const { runM3 } = await import('./e2e/features-m3.mjs');
      await runM3(ctx);
    }
    if (stageNo >= 4) {
      const { runM4 } = await import('./e2e/features-m4.mjs');
      await runM4(ctx);
    }
    if ((stageNo >= 4 && (only.length === 0 || only.includes('K01'))) || only.includes('K01')) {
      // The agent roster and the blanket (K01). `--only K01` runs it alone.
      const { runK } = await import('./e2e/features-k.mjs');
      let kctx = ctx;
      if (stageNo >= 4 && !only.includes('K01')) {
        // F14 exposed the throwaway home (Expose cannot be undone inside J.O.B.S) and K01 needs an untouched ~/.copilot: it gets a fresh world.
        await session.shutdown(outDir);
        session = await boot({ vsix, overlay: flag('--overlay-dist'), screen: opt('--screen', 'secondary'), keep: flag('--keep'), report, beforeLaunch: (w0) => seedCopilot(path.join(w0.home, '.copilot')), approverPausedAtStart: true, settings: K_SETTINGS });
        sessionOut = path.join(outDir, 'k01');
        kctx = { ...ctx, rig: session.rig, w: session.w };
        report.note('K01 runs in a second, fresh throwaway window: F14 already exposed the first one, and Expose cannot be undone inside J.O.B.S.');
      }
      await runK(kctx);
    }
  } catch (e) {
    code = 2;
    report.bug(`harness error: ${e.stack || e.message}`);
    console.error(e);
  } finally {
    await session?.shutdown(sessionOut);
  }
  const file = report.write(meta);
  const c = report.counts();
  console.log(`\n[e2e] ${c.PASS} PASS, ${c.FAIL} FAIL, ${c.SKIP} SKIP. Report: ${file}`);
  return code || (c.FAIL ? 1 : 0);
}

main().then(
  (c) => process.exit(c),
  (e) => {
    console.error(e);
    process.exit(2);
  },
);
