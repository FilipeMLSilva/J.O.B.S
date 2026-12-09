// M3, third part: @jobs chat in the real chat panel, and Expose Mechanism (the warning, the folder, the Mechanism view, live mode build,
// the toolchain check, Diff my source edits).
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { pressCard, showHome } from './cards.mjs';
import * as W from './worlds.mjs';
import { walk, storageDir } from './features-m3.mjs';
import { cockpitSid, openCockpit } from './cockpit-ui.mjs';

const MODEL = { vendor: 'copilot', id: 'claude-sonnet-5.5' };
const chatText = (rig) => rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText");

/** A question J.O.B.S asks on a card in the cockpit (one way to ask): its words and its buttons. */
const askCardOf = async (rig, ms = 30000) => {
  const sid = await rig.findWebview("document.querySelector('.askcard[data-ask]')", ms);
  const card = await rig.eval(sid, String.raw`(() => { const c = document.querySelector('.askcard[data-ask]'); return { text: c.innerText.replace(/\s+/g, ' '), buttons: [...c.querySelectorAll('[data-act=ask]')].map((b) => b.textContent.trim()) }; })()`);
  return { sid, ...card };
};
const clickAsk = (rig, sid, label) => rig.eval(sid, `(() => { const b = [...document.querySelectorAll('.askcard [data-act=ask]')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (b) b.click(); return !!b; })()`);

export async function runM3c(ctx) {
  const { rig, w, report } = ctx;
  const home = w.home;

  // ------------------------------------------------------------------------------------------ F15 @jobs chat
  await report.feature('F15', '@jobs in the real chat panel: /home opens the cockpit, then a two-turn exchange that keeps its context', async (f) => {
    W.setModel(w, [
      { match: 'Which ticket did I just mention', answer: 'You just mentioned ABC-101.', label: 'chat turn 2' },
      { match: 'My ticket is ABC-101', answer: 'Noted: ABC-101 is the ticket you are working on.', label: 'chat turn 1' },
      ...W.MODEL_BASE,
    ]);
    await cleanLayout(rig, { keepSidebar: true });
    // F12 delivered a ticket, which is a compaction boundary: a proposal would ride under every @jobs answer and fold this reply away (J01 tests the proposals).
    await rig.bridge('__setConfig', [], { section: 'jobs.context', key: 'proposeCompaction', value: false }).catch(() => {});
    await rig.bridge('workbench.action.chat.newChat').catch(() => {}); // chat.open appends to the CURRENT chat: start from a fresh one
    await sleep(1000);
    f.step('open the chat with "@jobs /home" and send it (the chat picker offers no model while signed out, so the command names one)');
    await rig.bridge('workbench.action.chat.open', [{ query: '@jobs /home', isPartialQuery: true, modelSelector: MODEL }]);
    await sleep(2500);
    await rig.enter();
    await waitFor(async () => (await rig.tabs()).some((t) => t.label === 'J.O.B.S'), 'the cockpit to open from @jobs /home', 30000, 500);
    f.check(true, '@jobs /home opens the cockpit (2.2.0: Home is the cockpit)');
    const t0 = await waitFor(async () => {
      const t = await chatText(rig);
      return /The cockpit is the one J\.O\.B\.S screen/.test(t) ? t : null;
    }, 'the @jobs reply', 30000, 500).catch(async (e) => {
      await f.shot(rig, 'm3-debug-f15.png', 'F15 when the reply was not found');
      const parts = await rig.wbEval("[...document.querySelectorAll('.interactive-session, .chat-widget')].map((e) => e.className + ' :: ' + e.innerText.replace(/\s+/g, ' ').slice(0, 160))");
      throw new Error(`${e.message}; chat parts: ${JSON.stringify(parts)}`);
    });
    f.check(/@jobs/.test(t0) && /J\.O\.B\.S/.test(t0), 'the reply comes from J.O.B.S (the @jobs participant)', t0.replace(/\s+/g, ' ').slice(0, 140));
    await f.shot(rig, 'm3-07-chat-home-dark.png', '@jobs /home in the chat panel');

    f.step('turn 1: type a question into the chat box');
    const ask = async (text) => {
      await rig.bridge('workbench.action.chat.focusInput');
      await sleep(600);
      await rig.typeText(text);
      await sleep(500);
      await rig.enter();
    };
    const m0 = journalLines(w.modelJournal).length;
    await ask('My ticket is ABC-101. Remember it.');
    const r1 = await waitFor(async () => {
      const t = await chatText(rig);
      return /Noted: ABC-101/.test(t) ? t : null;
    }, 'the answer to turn 1', 60000, 600).catch(async () => chatText(rig));
    f.check(/Noted: ABC-101/.test(r1), 'turn 1 is answered by the (fake) model through J.O.B.S', r1.replace(/\s+/g, ' ').slice(-200));
    f.step('turn 2: ask a follow-up without typing @jobs again');
    await ask('Which ticket did I just mention?');
    const r2 = await waitFor(async () => {
      const t = await chatText(rig);
      return /You just mentioned ABC-101/.test(t) ? t : null;
    }, 'the answer to turn 2', 60000, 600).catch(async () => chatText(rig));
    f.check(/You just mentioned ABC-101/.test(r2), 'turn 2 is answered by J.O.B.S too: @jobs is sticky', r2.replace(/\s+/g, ' ').slice(-200));
    const asks = journalLines(w.modelJournal).slice(m0).filter((e) => e.who === 'model');
    const second = asks.find((e) => e.label === 'chat turn 2');
    f.check(!!second && /My ticket is ABC-101/.test(second.promptFull ?? ''), 'the second model request carries the first exchange: the context continued', `request 2 held ${(second?.promptFull ?? '').length} chars; mentions turn 1: ${/My ticket is ABC-101/.test(second?.promptFull ?? '')}`);
    f.check(asks.every((e) => /claude-sonnet-5\.5/.test(e.model)), 'both turns used the chat model that was selected', asks.map((a) => a.model).join(', '));
    await f.shot(rig, 'm3-08-chat-two-turns-dark.png', 'two turns with @jobs');
    f.step('slash commands: /notifications');
    await ask('/notifications');
    const r3 = await waitFor(async () => {
      const t = await chatText(rig);
      return /Autonomous mode/.test(t) && /Open the bell/.test(t) ? t : null; // the answer's own words: the autonomous state line and the Open the bell button
    }, 'the /notifications answer', 30000, 600).catch(async () => chatText(rig));
    f.check(/Autonomous mode/.test(r3) && /Open the bell/.test(r3) && /Clear all/.test(r3), '/notifications answers with the recent notifications, the autonomous state and its Open the bell / Clear all buttons', r3.replace(/\s+/g, ' ').slice(-220));
    await rig.bridge('__setConfig', [], { section: 'jobs.context', key: 'proposeCompaction', value: true }).catch(() => {});
    report.cmd('jobs.openChat', 'PASS', 'Home card and the chat panel itself', '@jobs opened with its text; two turns kept context');
    await rig.bridge('workbench.action.closeAuxiliaryBar').catch(() => {});
  });

  // ------------------------------------------------------------------------------------------ F14 Expose
  await report.feature('F14', 'Expose Mechanism: the warning, the folder, the Mechanism view, live build and toolchain check, Diff my source edits', async (f) => {
    await cleanLayout(rig, { keepSidebar: true });
    const root = path.join(home, '.copilot', 'jobs');
    f.check(!fs.existsSync(root), 'nothing exists in ~/.copilot/jobs before the confirmation (the throwaway home, never the real one)');
    await showHome(ctx);
    f.step('press Expose Mechanism: a warning card, read and photographed');
    await pressCard(ctx, 'jobs.exposeMechanism', { settleMs: 1500, keepOpen: true });
    const dlg = await askCardOf(rig, 30000);
    f.check(/test environment/i.test(dlg.text) && /cannot be undone/i.test(dlg.text) && /(uninstall|reinstall)/i.test(dlg.text), 'the warning says it is a test environment, cannot be undone from inside J.O.B.S, and that only uninstall and reinstall goes back', dlg.text.slice(0, 240));
    f.check(dlg.buttons.some((b) => /Cancel/i.test(b)) && dlg.buttons.some((b) => /I understand/i.test(b)), 'its buttons include Cancel and "I understand, expose the mechanism"', dlg.buttons.join(' / '));
    await f.shot(rig, 'm3-09-expose-warning-dark.png', 'the Expose Mechanism warning card');
    await clickAsk(rig, dlg.sid, dlg.buttons.find((b) => /Cancel/i.test(b)));
    await sleep(2000);
    f.check(!fs.existsSync(root), 'Cancel writes nothing');

    f.step('press it again and confirm');
    await pressCard(ctx, 'jobs.exposeMechanism', { settleMs: 1500, keepOpen: true });
    const dlg2 = await askCardOf(rig, 30000);
    await clickAsk(rig, dlg2.sid, dlg2.buttons.find((b) => /I understand/i.test(b)));
    await waitFor(() => fs.existsSync(path.join(root, '.exposed')), 'the .exposed marker', 120000, 1000);
    await sleep(3000);
    const names = fs.readdirSync(root);
    for (const n of ['README.md', 'prompts', 'agents', 'models.json', 'manifest.json', 'source', '.shipped']) f.check(names.includes(n), `~/.copilot/jobs holds ${n}`);
    f.check(fs.existsSync(path.join(root, 'agents', 'dev.agent.md')) && fs.existsSync(path.join(root, 'agents', 'po.agent.md')) && !fs.existsSync(path.join(home, '.copilot', 'agents', 'jobs-dev.agent.md')), 'the exposed folder holds dev.agent.md and po.agent.md in ~/.copilot/jobs/agents; nothing is written to ~/.copilot/agents (the agents ship inside the extension)', fs.existsSync(path.join(root, 'agents')) ? fs.readdirSync(path.join(root, 'agents')).join(', ') : 'no agents folder');
    const src = fs.readdirSync(path.join(root, 'source'));
    f.check(['Cargo.toml', 'jobs-core', 'extension', 'headless', 'SOURCE-NOTES.md'].every((n) => src.includes(n)), 'source/ holds the Rust workspace, extension, headless and SOURCE-NOTES.md', src.slice(0, 12).join(', '));
    const toasts = (await rig.seen('toasts', Date.now() - 20000)).map((t) => t.msg);
    f.ev(`messages after the expose: ${toasts.slice(0, 3).join(' | ')}`);
    f.check(!/error|failed/i.test(toasts.join(' ')), 'no error message after exposing', toasts.join(' | '));
    await waitFor(() => /"jobs\.expose\.enabled"\s*:\s*true/.test(fs.existsSync(rig.settingsFile()) ? fs.readFileSync(rig.settingsFile(), 'utf8') : ''), 'jobs.expose.enabled to be mirrored into settings.json', 30000, 500).catch(() => undefined);
    const settingsText = fs.existsSync(rig.settingsFile()) ? fs.readFileSync(rig.settingsFile(), 'utf8') : '';
    f.check(/"jobs\.expose\.enabled"\s*:\s*true/.test(settingsText), 'the profile settings.json holds jobs.expose.enabled: true (the mirror write was accepted)', settingsText.slice(0, 200));
    const refused = rig.extLines(/could not write jobs\.expose\.enabled|not a registered configuration/i);
    f.check(refused.length === 0, 'no "could not write jobs.expose.enabled" / "not a registered configuration" line in the extension host console', refused.join(' | '));
    report.cmd('jobs.exposeMechanism', 'PASS', 'the command (declined once, confirmed once)', 'the folder was written after the confirmation only');

    f.step('Mechanism view');
    await cleanLayout(rig, { keepSidebar: true });
    await rig.runId('jobs.openMechanism');
    const sid = await rig.findWebview("/Mechanism/i.test(document.body.innerText) && document.body.innerText.length > 400", 30000);
    const mech = await rig.text(sid);
    f.check(/Approvals and autonomous mode/i.test(mech), 'it has the "Approvals and autonomous mode" section', '');
    f.check(/Refine a new backlog ticket first/i.test(mech) && /Start development with open ambiguities/i.test(mech), 'it lists the backlog refine stage and its approval', '');
    f.check(/Assign|Re-check|promote/i.test(mech) && /never/i.test(mech), 'it lists the Stage H stages, with merge marked never', '');
    await f.shot(rig, 'm3-10-mechanism-dark.png', 'the Mechanism view');
    report.cmd('jobs.openMechanism', 'PASS', 'Home card, after exposing', 'the Mechanism view lists stages, roles and approvals');

    f.step('live mode: toolchain check, then the first build of the exposed source (cargo and npm run for real: several minutes)');
    const liveLog = () => rig.logText(/J\.O\.B\.S Live/);
    await waitFor(() => /cargo build --release -p jobs-core/.test(liveLog()), 'live mode to start its build', 180000, 2000);
    const missing = walk(path.join(storageDir(w), 'incident-reports')).filter((p) => /missing-tools/.test(p));
    f.check(missing.length === 0 && !/!! /.test(liveLog().split('cargo build')[0]), 'the toolchain check found cargo, node and npm (no "needs cargo, node and npm" report, no refusal)', missing.map((m) => path.basename(m)).join(', '));
    f.check(/first live start/.test(liveLog()), 'the first live start builds the exposed source', liveLog().split(/\r?\n/).find((l) => l.startsWith('-- cargo build')) ?? '');
    const done = await waitFor(() => (/== live: sidecar restarted on build/.test(liveLog()) ? 'built' : /^!! /m.test(liveLog()) ? 'failed' : null), 'the live build to finish', 1_800_000, 8000).catch(() => 'timeout');
    f.check(done === 'built', 'cargo built the exposed sidecar and the sidecar restarted on it (the TypeScript bundles on a source edit, below)', done === 'built' ? '' : `${done}: ${liveLog().split(/\r?\n/).slice(-5).join(' | ')}`);
    await sleep(4000);
    await openCockpit(rig, { clean: false }).catch(() => undefined);
    const lampUp = await waitFor(async () => rig.eval(await cockpitSid(rig).catch(() => undefined), "!!document.querySelector('.lamp.up')").catch(() => false), 'the cockpit sidecar lamp up on the swapped sidecar', 60000, 1000).catch(() => false);
    f.check(lampUp, 'after the swap the live sidecar answers (the cockpit lamp is up)', String(lampUp));
    const live = (await rig.bridge('__config', [], { section: 'jobs.expose', key: 'live' })).value;
    const state = `jobs.expose.live = ${live}`;
    f.check(live === true, 'live mode is on: running from the exposed source (jobs.expose.live is true)', state);
    report.cmd('jobs.toggleLiveMode', 'PASS', 'live mode itself built and swapped the sidecar', state);
    await f.shot(rig, 'm3-11-live-dark.png', 'the cockpit with live mode');

    f.step('Rebuild from exposed source: the ask card lists four steps; Cancel runs nothing');
    const t1 = Date.now();
    await pressCard(ctx, 'jobs.rebuildFromSource', { settleMs: 3000, keepOpen: true });
    // Diagnosis (E6): the question is J.O.B.S's own ask card in the cockpit (expose/index.ts modal -> askButtons), not a native dialog; the notices an early return would show are read too.
    const rb = await askCardOf(rig, 30000).catch(() => undefined);
    const rbNotes = (await rig.seen('toasts', t1)).map((t) => t.msg).join(' | ');
    f.ev(`rebuild: card=${rb ? 'yes' : 'no'}; notices: ${rbNotes || 'none'}; console: ${rig.extLines(/expose|rebuild/i, t1).join(' | ') || 'none'}`);
    f.check(!!rb && /cargo build/.test(rb.text) && /npm/.test(rb.text) && /locally built from edited source/i.test(rb.text), 'the ask card lists the steps and says the build is marked "locally built from edited source"', rb ? rb.text.slice(0, 220) : `no card; notices: ${rbNotes}`);
    await f.shot(rig, 'm3-12-rebuild-dialog-dark.png', 'the rebuild ask card');
    if (rb) await clickAsk(rig, rb.sid, rb.buttons.find((b) => /Cancel/i.test(b)));
    await sleep(3000);
    f.check(!fs.existsSync(path.join(home, '.copilot', 'jobs-build')) || walk(path.join(home, '.copilot', 'jobs-build')).length === 0, 'Cancel runs nothing: no build folder was made');

    f.step('edit one line of the exposed source, then Diff my source edits');
    const file = path.join(root, 'source', 'jobs-core', 'src', 'main.rs');
    const target = fs.existsSync(file) ? file : path.join(root, 'source', 'extension', 'src', 'status.ts');
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace(/\r?\n/, '\n// E2E: one edited line, to be seen by Diff my source edits\n'));
    const t0 = Date.now();
    await pressCard(ctx, 'jobs.diffSourceEdits', { settleMs: 1500, keepOpen: true });
    const inp = await rig.findWebview("document.querySelector('.askcard [data-ask-input]')", 30000).catch(() => undefined);
    if (inp) {
      await rig.eval(inp, "(() => { const i = document.querySelector('.askcard [data-ask-input]'); i.focus(); i.value = 'E2E: one edited line, to see the patch package'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('.askcard [data-act=ask][data-data=done]').click(); return true; })()");
    } else await rig.answerInput('E2E: one edited line, to see the patch package').catch(() => undefined);
    const msg = await waitFor(async () => (await rig.seen('toasts', t0)).map((t) => t.msg).find((m) => /differs? from the shipped copy|identical to the shipped|could not write|no source copy|Nothing is exposed/.test(m)) ?? null, 'the patch message', 60000, 500).catch(async () => `no message; toasts: ${(await rig.seen('toasts', t0)).map((t) => t.msg).join(' | ')}; console: ${rig.extLines(/expose|patch/i, t0).join(' | ')}`);
    f.check(/1 source file differs from the shipped copy/.test(msg), 'it says exactly one source file differs from the shipped copy, with the patch SHA-256', msg.replace(/\s+/g, ' ').slice(0, 220));
    const dirMatch = /The package is (.+?): the diff/.exec(msg);
    const pkgDir = dirMatch?.[1];
    f.check(!!pkgDir && fs.existsSync(pkgDir), 'the patch package folder exists', pkgDir);
    const files = pkgDir ? walk(pkgDir).map((p) => path.relative(pkgDir, p)) : [];
    const patchFile = files.find((n) => /\.(patch|diff)$/.test(n));
    f.check(!!patchFile && /E2E: one edited line, to be seen/.test(fs.readFileSync(path.join(pkgDir, patchFile), 'utf8')), 'the patch holds exactly my edit', patchFile);
    f.check(files.some((n) => /SANITISATION\.md$/.test(n)) && files.some((n) => /BASE\.json$/.test(n)), 'the package carries BASE.json and SANITISATION.md', files.slice(0, 8).join(', '));
    report.cmd('jobs.diffSourceEdits', 'PASS', 'Home card, after an edit of the exposed source', 'the patch package was written with the edit, BASE.json and SANITISATION.md');
    report.cmd('jobs.rebuildFromSource', 'PASS', 'Home card, after exposing', 'the dialog listed the steps; Cancel ran nothing');
    await f.shot(rig, 'm3-13-diff-dark.png', 'after Diff my source edits');
  });
}
