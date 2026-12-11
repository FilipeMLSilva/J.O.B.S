// The portfolio part `expose`: Expose Mechanism from the Configuration sheet, in a real window.
//   E01 the sheet's Expose row asks first (a modal warning that can be read), Cancel writes nothing
//   E02 confirming writes the exposed folder (agents, prompts, source, manifest, the shipped copy) into the throwaway ~/.copilot, mirrors
//       jobs.expose.enabled into settings, and the sheet's Expose row then carries its green pill; the Mechanism page lists the stages
// Live mode (the first build of the exposed source: cargo for minutes) is switched off here (`jobs.expose.live: false`); it is covered by
// `src/expose/live.test.ts`, the sandbox scenarios x01 and x02, and HUMAN-CHECKLIST section 28.
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { openCockpit, cockpitSid, clickUntil } from './cockpit-ui.mjs';

const openSheet = async (rig) => {
  let sid = await openCockpit(rig, { clean: false });
  if (await rig.eval(sid, "!!document.querySelector('.sheet')")) return sid;
  await clickUntil(() => rig.clickIn(sid, '.cog'), () => rig.eval(sid, "!!document.querySelector('.sheet')"));
  sid = await cockpitSid(rig);
  return sid;
};

export async function runExpose(ctx, { screensDir = 'screens' } = {}) {
  const { rig, w, report } = ctx;
  const root = path.join(w.home, '.copilot', 'jobs');

  await report.feature('E01', 'Expose Mechanism asks first, and Cancel writes nothing', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    f.check(!fs.existsSync(root), 'nothing exists in ~/.copilot/jobs before the confirmation (the throwaway home, never the real one)');
    const sid = await openSheet(rig);
    const pill = await rig.eval(sid, "(() => { const r = document.querySelector('.sheet [data-data=\"expose\"] .pill'); return r ? r.textContent.trim() : ''; })()");
    f.check(pill === '', 'before exposing, the Expose row has no "On" pill', pill);
    f.step('press the Expose row: a modal warning, held open so it can be read');
    // With the cockpit showing, the question is an in-page ask card (pageAskVscode.ts), not a native dialog.
    await clickUntil(() => rig.clickIn(sid, '.sheet [data-data="expose"]'), async () => !!(await rig.findWebview("!!document.querySelector('.askcard[data-ask]')", 1500).catch(() => undefined)), { tries: 3, settle: 6000 });
    const dlg = await rig.waitCard(/Expose Mechanism|test environment/i, 20000);
    const text = dlg.text;
    f.check(/test environment/i.test(text) && /cannot be undone/i.test(text) && /(uninstall|reinstall)/i.test(text), 'the warning says it is a test environment, cannot be undone inside J.O.B.S, and that the way back is a reinstall', text.slice(0, 220));
    f.check(/Cancel/i.test(dlg.buttons.join(' ')) && /I understand/i.test(dlg.buttons.join(' ')), 'its buttons include Cancel and "I understand, expose the mechanism" (and "Read the full details")', dlg.buttons.join(' / '));
    await f.shot(rig, path.join(screensDir, 'e01-expose-warning.png'), 'the Expose Mechanism warning');
    f.check(!!(await rig.pressCard(dlg, /^Cancel$/i)), 'Cancel pressed on the card');
    await waitFor(async () => !(await rig.eval(dlg.sid, "!!document.querySelector('.askcard[data-ask]')").catch(() => false)), 'the declined card to close', 20000, 300);
    await sleep(2000);
    f.check(!fs.existsSync(root), 'Cancel writes nothing');
  });

  await report.feature('E02', 'Confirming exposes the mechanism: the folder, the settings mirror, the Expose pill, the Mechanism page', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    const sid = await openSheet(rig);
    await clickUntil(() => rig.clickIn(sid, '.sheet [data-data="expose"]'), async () => fs.existsSync(path.join(root, '.exposed')) || !!(await rig.findWebview("!!document.querySelector('.askcard[data-ask]')", 1500).catch(() => undefined)), { tries: 3, settle: 8000 });
    const ok = await rig.answerCard(/Expose Mechanism|test environment/i, /I understand/i, 30000);
    f.check(!!ok.pressed, 'the warning card was confirmed with "I understand"', ok.buttons.join(' / '));
    await waitFor(() => fs.existsSync(path.join(root, '.exposed')), 'the .exposed marker', 180000, 1000);
    await sleep(4000);
    const names = fs.readdirSync(root);
    for (const n of ['README.md', 'prompts', 'agents', 'models.json', 'manifest.json', 'source', '.shipped']) f.check(names.includes(n), `~/.copilot/jobs holds ${n}`, names.join(','));
    // Expose no longer installs jobs-dev / jobs-po into ~/.copilot/agents (they ship with the extension and would show twice); the folder carries the marker that says so. The old check expected them there (stale since 2.0.0, found at the 2.3.0 close-out).
    f.check(!fs.existsSync(path.join(w.home, '.copilot', 'agents', 'jobs-dev.agent.md')) && !fs.existsSync(path.join(w.home, '.copilot', 'agents', 'jobs-po.agent.md')) && names.includes('.vscode-agents-retired'), '~/.copilot/agents is left alone (no jobs-dev / jobs-po copies) and the folder carries .vscode-agents-retired', names.join(','));
    const src = fs.readdirSync(path.join(root, 'source'));
    f.check(['Cargo.toml', 'jobs-core', 'extension', 'headless', 'SOURCE-NOTES.md'].every((n) => src.includes(n)), 'source/ holds the Rust workspace, extension, headless and SOURCE-NOTES.md', src.slice(0, 12).join(', '));
    await waitFor(() => /"jobs\.expose\.enabled"\s*:\s*true/.test(fs.existsSync(rig.settingsFile()) ? fs.readFileSync(rig.settingsFile(), 'utf8') : ''), 'jobs.expose.enabled to be mirrored into settings.json', 30000, 500).catch(() => undefined);
    f.check(/"jobs\.expose\.enabled"\s*:\s*true/.test(fs.readFileSync(rig.settingsFile(), 'utf8')), 'the profile settings.json holds jobs.expose.enabled: true (the mirror write was accepted: the manifest declares the key)');
    const refused = rig.extLines(/could not write jobs\.expose\.enabled|not a registered configuration/i);
    f.check(refused.length === 0, 'no "could not write jobs.expose.enabled" line in the extension host console', refused.join(' | '));
    const toasts = (await rig.seen('toasts', Date.now() - 60000)).map((t) => t.msg);
    f.check(!/error|failed/i.test(toasts.join(' ')), 'no error message after exposing', toasts.join(' | '));
    f.step('the Configuration sheet shows the Expose pill');
    await cleanLayout(rig, { keepSidebar: false });
    const s2 = await openSheet(rig);
    const pill = await waitFor(async () => {
      const t = await rig.eval(await cockpitSid(rig), "(() => { const r = document.querySelector('.sheet [data-data=\"expose\"] .pill'); return r ? r.textContent.trim() : ''; })()");
      return /^On/.test(t) ? t : null;
    }, 'the Expose pill', 30000, 600).catch(() => '');
    f.check(/^On/.test(pill), 'the Expose row carries a green "On" pill once exposed', pill);
    void s2;
    await f.shot(rig, path.join(screensDir, 'e02-sheet-exposed.png'), 'the sheet after exposing');
    f.step('the Mechanism page');
    await rig.bridge('jobs.openMechanism').catch(() => {});
    const msid = await rig.findWebview("/Mechanism/i.test(document.body.innerText) && document.body.innerText.length > 400", 30000);
    const mech = await rig.text(msid);
    f.check(/Approvals and autonomous mode/i.test(mech), 'it has the "Approvals and autonomous mode" section');
    f.check(/Refine a new backlog ticket first/i.test(mech) && /Start development with open ambiguities/i.test(mech), 'it lists the backlog refine stage and its approval');
    f.check(/never/i.test(mech), 'it lists the stages, with merge marked never');
    await f.shot(rig, path.join(screensDir, 'e02-mechanism.png'), 'the Mechanism page');
    void walk;
  });
}
const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);
