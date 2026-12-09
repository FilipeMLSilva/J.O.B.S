// M3, second part: autonomous mode, the kill switch (also mid-run), a breakage report on a forced failure, @jobs chat, Expose.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { pressCard, showHome } from './cards.mjs';
import * as W from './worlds.mjs';
import { POS } from './features-m2b.mjs';
import { storageDir, walk, TICKET_MODEL } from './features-m3.mjs';
import { openCockpit, cockpitSid } from './cockpit-ui.mjs';

const gitOut = (cwd, args, env) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
const submission = (w) => walk(storageDir(w)).find((p) => /submission\.md$/.test(p));
const stripOf = async (ctx) => {
  const sid = await showHome(ctx);
  return ctx.rig.eval(sid, "document.querySelector('#home .strip').innerText.replace(/\\s+/g, ' ')");
};
const statusBar = (rig) => rig.wbEval("(document.querySelector('.statusbar') || {}).innerText || ''");
const autonomousSetting = async (rig) => (await rig.bridge('__config', [], { section: 'jobs', key: 'autonomous' })).value;

/**
 * Presses the Autonomous card and confirms the warning with the scripted approver. Home re-draws itself when the autonomous state
 * changes, and a real click that lands in that moment hits nothing (the F13 re-enable step timed out once on the packaged 1.4.2 for
 * this reason: no dialog was ever raised). So the press is repeated ONCE if no warning came; if the product ignored the card the
 * second press would fail the same way, and the caller still has to see AUTONOMOUS appear.
 */
async function turnAutonomousOn(ctx) {
  const { rig } = ctx;
  await sleep(1500);
  const rule = rig.addRule(/autonomous mode/i, /accountable/i, { once: true });
  for (let attempt = 1; attempt <= 2; attempt++) {
    await pressCard(ctx, 'jobs.autonomous.toggle', { settleMs: 5000 });
    if (rule.used > 0) return attempt;
    ctx.report.note(`autonomous toggle: no warning after press ${attempt}${attempt < 2 ? ', pressing once more' : ''}`);
  }
  return 2;
}

/** The person goes back to a clean main before the next ticket (the Setup stage refuses a dirty tree and starts from main). */
function backToMain(w) {
  gitOut(w.api.repo, ['checkout', '-q', 'main'], w.gitEnv);
  gitOut(w.api.repo, ['reset', '-q', '--hard', 'origin/main'], w.gitEnv);
}

async function runTicket(ctx, key) {
  await showHome(ctx);
  await pressCard(ctx, 'jobs.runTicket', { settleMs: 2000, keepOpen: true, onQuick: async (q, r) => void (await r.answerInput(key)) });
}

export async function runM3b(ctx) {
  const { rig, w, report } = ctx;
  const api = w.api;
  W.setBoard(w, [...W.BOARD_BASE, ...W.EXTRA_TICKETS]);

  // ------------------------------------------------------------------------------------------ F13 autonomous mode
  await report.feature('F13', 'Autonomous mode: the warning card, the chip, the seven switches, the kill switch turns it off (a run with no prompts and the secret stop need a signed-in agent: retired, see the note)', async (f) => {
    // (one way to ask) + the warning is an in-page ask card in the cockpit, autonomous mode is the seven skip switches (all seven = "Autonomous on"), and the cockpit's chip says "Autonomous n of 7"
    await cleanLayout(rig, { keepSidebar: true });
    const settingsNow = () => JSON.parse(fs.readFileSync(rig.settingsFile(), 'utf8').replace(/^\uFEFF/, '') || '{}');
    const skips = () => Object.entries(settingsNow()).filter(([k, v]) => /^jobs\.autonomous\.skip\./.test(k) && v === true).map(([k]) => k);
    const chip = async () => await rig.eval(await cockpitSid(rig), String.raw`((document.querySelector('[data-act=autonomous]') || {}).innerText || '').replace(/\s+/g, ' ').trim()`);
    let sid = await openCockpit(rig, { clean: false });
    f.check(skips().length === 0 && /Autonomous off/.test(await chip()), 'nothing is skipped by default and the chip says Autonomous off', `${skips().length} on, chip "${await chip()}"`);
    f.step('turn it on and cancel the warning');
    await pressCard(ctx, 'jobs.autonomous.toggle', { settleMs: 1500, keepOpen: true });
    sid = await rig.findWebview("document.querySelector('.askcard[data-ask]')", 30000);
    const card = await rig.eval(sid, String.raw`(() => { const c = document.querySelector('.askcard[data-ask]'); return { text: c.innerText.replace(/\s+/g, ' '), buttons: [...c.querySelectorAll('[data-act=ask]')].map((b) => b.textContent.trim()) }; })()`);
    f.check(/Turn on autonomous mode/i.test(card.text) && card.buttons.length === 2, 'the warning is a card in the cockpit (not a popup) with two buttons', card.buttons.join(' / '));
    f.check(/accountable/i.test(card.text) && /never merges/i.test(card.text) && /guard/i.test(card.text), 'it says you are accountable, that it never merges and that every guard holds', card.text.slice(0, 260));
    await f.shot(rig, 'm3-02-autonomous-warning-dark.png', 'the autonomous-mode warning card');
    await rig.eval(sid, "document.querySelector('.askcard [data-act=ask][data-data=cancel]').click(); true");
    await sleep(2000);
    f.check(skips().length === 0 && /Autonomous off/.test(await chip()), 'Cancel leaves it off: no switch written, the chip still says Autonomous off', `${skips().length} on, chip "${await chip()}"`);
    f.step('turn it on and confirm: I am accountable');
    await pressCard(ctx, 'jobs.autonomous.toggle', { settleMs: 1500, keepOpen: true });
    sid = await rig.findWebview("document.querySelector('.askcard[data-ask]')", 30000);
    await rig.eval(sid, "document.querySelector('.askcard [data-act=ask][data-data=yes]').click(); true");
    await waitFor(async () => skips().length === 7, 'the seven switches to be written', 30000, 500);
    f.check(skips().length === 7, 'confirming writes all seven skip switches together', skips().join(', '));
    await waitFor(async () => /Autonomous on/.test(await chip()), 'the chip to say Autonomous on', 30000, 500).catch(() => undefined);
    f.check(/Autonomous on/.test(await chip()), 'the cockpit chip says Autonomous on (all seven)', await chip());
    await f.shot(rig, 'm3-03-autonomous-on-dark.png', 'the cockpit with autonomous mode on');
    f.step('the kill switch: Stop everything turns autonomous mode off, Resume does not turn it back on');
    await pressCard(ctx, 'jobs.stopAll', { settleMs: 3000 });
    await waitFor(async () => skips().length === 0, 'the skip switches to be written off by Stop everything', 30000, 500).catch(() => undefined);
    f.check(skips().length === 0, 'Stop everything turned autonomous mode off (no switch is on)', skips().join(', '));
    await pressCard(ctx, 'jobs.resume', { settleMs: 3000 });
    await sleep(1500);
    f.check(skips().length === 0 && /Autonomous off/.test(await chip()), 'Resume clears the kill switch and does not turn autonomous mode back on', `${skips().length} on, chip "${await chip()}"`);
    // retired with a reason (needs a signed-in agent session: the Development step is a Dev agent chat, VS Code 1.149 starts none signed out): "a run with no prompts" and "a secret still stops it"
    // (sandbox scenarios s05/s08 run those with stand-ins; HUMAN-CHECKLIST for the real agent)
  });

  await report.feature('F16', 'Kill switch: the cockpit offers Resume, work refuses in words, safety stays open (a run in flight needs a signed-in agent: retired, see the note)', async (f) => {
    await cleanLayout(rig, { keepSidebar: true });
    const bar = async () => rig.eval(await cockpitSid(rig), "({ stop: !!document.querySelector('[data-act=stop]'), resume: !!document.querySelector('[data-act=resume]') })");
    await openCockpit(rig, { clean: false });
    f.step('press Stop everything');
    await pressCard(ctx, 'jobs.stopAll', { settleMs: 2500, keepOpen: true });
    await waitFor(async () => (await bar()).resume, 'the top bar to offer Resume', 20000, 400);
    const b1 = await bar();
    f.check(b1.resume && !b1.stop, 'the cockpit top bar offers Resume instead of Stop all', JSON.stringify(b1));
    await f.shot(rig, 'm3-05-kill-switch-dark.png', 'the cockpit with the kill switch engaged');
    f.step('work refuses in words: Run ticket says the kill switch is engaged and starts nothing');
    const t0 = Date.now();
    await pressCard(ctx, 'jobs.runTicket', { settleMs: 6000, keepOpen: true });
    const said = [...(await rig.seen('toasts', t0)).map((t) => t.msg), ...(await rig.eval(await cockpitSid(rig), "[...document.querySelectorAll('.msg, .askcard, [role=status]')].map((e) => e.innerText)").catch(() => []))].join(' | ');
    f.check(/kill switch|stopped/i.test(said) && !(await rig.eval(await cockpitSid(rig), "!!document.querySelector('.askcard [data-ask-input]')")), 'it refuses (the kill switch is engaged) and asks for no ticket key', said.slice(0, 200));
    f.check(gitOut(api.repo, ['rev-parse', '--abbrev-ref', 'HEAD'], w.gitEnv) === 'main', 'nothing started: the checkout is untouched');
    f.step('safety stays open: Settings and the Setup wizard still open');
    await rig.runId('jobs.openSettings');
    f.check(!!(await rig.findWebview("document.querySelector('.setting')", 30000).catch(() => undefined)), 'Settings opens while the kill switch is engaged');
    await rig.runId('jobs.openWizard');
    f.check(!!(await rig.findWebview("document.querySelector('[data-control=\"next\"], [data-control=\"manualMode\"]')", 30000).catch(() => undefined)), 'the Setup wizard opens while the kill switch is engaged');
    f.step('the hidden Toggle kill switch command resumes');
    await rig.bridge('jobs.toggleKillSwitch').catch(() => undefined);
    await openCockpit(rig, { clean: false });
    await waitFor(async () => (await bar()).stop, 'the top bar to offer Stop all again', 20000, 400);
    const b2 = await bar();
    f.check(b2.stop && !b2.resume, 'Toggle kill switch clears it: the top bar offers Stop all again', JSON.stringify(b2));
    report.cmd('jobs.toggleKillSwitch', 'PASS', 'by id (a hidden command: the top bar has Stop all and Resume instead)', 'it cleared the engaged switch');
    // retired with a reason (needs a signed-in agent session): "a run in flight: the writer is held 30 s and Stop everything ends it" (the Development step is a Dev agent chat; sandbox scenario s16 covers the kill switch mid-run with stand-ins)
  });

  // ------------------------------------------------------------------------------------------ F17 breakage report
  await report.feature('F17', 'A forced failure writes a sanitised breakage report (the pre-push route needs a signed-in agent: retired)', async (f) => {
    // retired with a reason: the failure was a repo pre-push hook refusing the run's push. Since the Development step became a Dev agent chat (VS Code 1.149 starts none signed out) the lab run never reaches a push,
    // so no breakage report can be forced this way. The sanitiser (no host, no ticket key, no temp path) and the report writer are covered by jobs-core regression tests and the unit suites; sandbox scenarios s21-prepush-hook-rejects and s03-hook-rejects force failures with stand-ins.
    f.skip('retired: the pre-push failure needs the edit-commit-push path, which needs a signed-in Dev agent chat (sandbox scenarios s21-prepush-hook-rejects and s03-hook-rejects and the unit tests cover the breakage report)');
  });
}
