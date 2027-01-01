// UI-conformance screenshots (J.O.B.S 2.0.0): the cockpit against the approved design, in the real window. Invented data only.
import fs from 'node:fs';
import path from 'node:path';
import * as W from './worlds.mjs';
import { sleep, waitFor } from './rig.mjs';
import { COCKPIT_BOARD } from './features-cockpit.mjs';
import { TICKET_MODEL } from './features-m3.mjs';
import { openCockpit, cockpitSid, selectRowDom, setWindowBox, rowsOf, settleLayout, unreadableText } from './cockpit-ui.mjs';

/** A run at the Validation question (the design's ABC-101): 2 repos with +/- files, real worktree paths, the 9 steps in 2.5.6's order (Validation is the end of Checks, not a step of its own). */
export function seedLedger(w) {
  const dir = path.join(w.data, 'User', 'globalStorage', 'filipemlsilva.jobs');
  fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const hm = (ago) => { const d = new Date(now - ago); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const STEPS = [['research', 'Research'], ['planning', 'Planning'], ['development', 'Development'], ['tests', 'Tests'], ['self-review', 'Self-Review'], ['checks', 'Checks'], ['docs', 'Documentation'], ['commit-push', 'Commit & Push'], ['pr', 'PR']];
  const rec = {
    id: 'ABC-101', kind: 'run', title: 'Remove the deprecated request dependency', key: 'ABC-101', repo: 'acme/widget-api', stage: 'Checks', status: 'waiting', gate: 'validation',
    gateText: 'Validate the change to 2 files?', assignee: 'alice-dev', startedAt: now - 3_600_000, updatedAt: now - 120_000, branch: 'feature/ABC-101-remove-the-deprecated-request-dependency',
    gateFiles: [{ repo: 'widget-api', path: 'src/upstream/client.ts', added: 12, removed: 30 }, { repo: 'widget-ui', path: 'package.json', added: 0, removed: 1 }],
    worktrees: [{ repo: 'widget-api', path: 'widget-api-worktrees/feature-ABC-101' }, { repo: 'widget-ui', path: 'widget-ui-worktrees/feature-ABC-101' }],
    steps: STEPS.map(([id, label]) => ({ id, label })),
    progress: [
      { step: 'planning', phases: [{ id: 'p1', label: 'Files: client.ts and package.json', status: 'done' }, { id: 'p2', label: 'Approach: drop the request package, use fetch', status: 'done' }, { id: 'p3', label: 'Risks: status codes stay the same', status: 'done' }] },
      { step: 'development', phases: [
        { id: 'd1', label: 'Replace request with fetch in the client', status: 'done', repo: 'widget-api', writer: 'Sonnet', detail: 'src/upstream/client.ts' },
        { id: 'd2', label: 'Map upstream errors to the same codes', status: 'sent-back', repo: 'widget-api', writer: 'Sonnet', round: 1, detail: 'Opus: a 404 lost its message' },
        { id: 'd3', label: 'Drop the dependency from the manifest', status: 'done', repo: 'widget-ui', writer: 'Sonnet', detail: 'package.json' },
        { id: 'd4', label: 'Update the lockfile', status: 'done', repo: 'widget-ui', writer: 'Sonnet' } ] },
      { step: 'checks', phases: [{ id: 'c1', label: 'Lint (eslint)', status: 'done' }, { id: 'c2', label: 'Unit tests (vitest)', status: 'done' }, { id: 'c3', label: 'Criteria checker', status: 'done' }, { id: 'v1', label: 'A runs: the client starts without the request package', status: 'done', repo: 'widget-api', detail: '14:07' }, { id: 'v2', label: 'B states: every upstream call returns the same status codes', status: 'done', repo: 'widget-api', detail: '14:08' }, { id: 'v3', label: 'C displays: the error banner still shows on a failed call', status: 'running', detail: 'waiting for you' }] },
    ],
    log: `${hm(3_000_000)} worktree made from the fresh main
${hm(2_700_000)} install passed
${hm(1_200_000)} Writer proposed edits to 2 files
${hm(300_000)} Checker: no secrets, no forbidden paths
${hm(120_000)} Waiting for your validation
`,
  };
  fs.writeFileSync(path.join(dir, 'cockpit-work.json'), JSON.stringify({ version: 1, records: [rec] }));
}

export async function runUi({ rig, w, report, outDir, theme, tag }) {
  const shot = async (name) => {
    await rig.bridge('notifications.clearAll').catch(() => {});
    await sleep(400);
    const f = path.join(outDir, `ui-${tag}-${theme}-${name}.png`);
    await rig.shot(f);
    console.log(`[ui] ${f}`);
    for (const x of await cockpitSid(rig).then((s) => unreadableText(rig, s)).catch(() => [])) hidden.push(`${name}: ${x}`);
  };
  const hidden = [];
  // Autonomy 2 of 5: the person ticks two gates and confirms the accountability warning (the scripted approver clicks it).
  rig.addRule(/autonomous/i, /accountable/i);
  for (const g of ['planning', 'pr']) {
    await rig.bridge('__setConfig', [], { section: '', key: `jobs.autonomous.skip.${g}`, value: true }).catch(() => {});
    await sleep(3000);
  }
  W.setBoard(w, COCKPIT_BOARD);
  W.setModel(w, [...TICKET_MODEL, ...W.MODEL_BASE, { match: '.', answer: 'ok, noted.', label: 'any' }]);
  await sleep(500);
  setWindowBox(rig, { x: 10, y: 10, w: 1800, h: 1060 });
  await sleep(2500);
  await settleLayout(rig);
  let sid = await openCockpit(rig);
  await rig.eval(sid, "document.querySelector('[data-act=\"refresh\"]') && document.querySelector('[data-act=\"refresh\"]').click()").catch(() => {});
  await waitFor(async () => (await rowsOf(rig, sid)).some((r) => /ABC-201/.test(r.key ?? '')), 'backlog rows', 60000, 800).catch(() => {});
  await sleep(1500);
  for (const c of ['workbench.action.closeQuickOpen', 'workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
  await sleep(1500);
  sid = await cockpitSid(rig);
  console.log('[ui] chip', await rig.eval(sid, "document.querySelector('[data-act=autonomous]')?.textContent").catch((e) => String(e)));
  console.log(JSON.stringify(await rowsOf(rig, sid)));
  // ABC-101 has a run and a pull request, so its row is a group: the run is its own row under it.
  const openRun = async () => {
    const press = async (sel) => rig.eval(await cockpitSid(rig), `(() => { const r = document.querySelector(${JSON.stringify(sel)}); r?.click(); return !!r; })()`);
    const own = '.list .kids .row[data-id="ABC-101"]';
    let run = await press(own);
    if (!run) { // a click on a group that was open folds it
      await press('.list .row[data-id="group:ABC-101"]');
      await sleep(1200);
      run = await press(own);
    }
    if (!run) throw new Error('the run of ABC-101 has no row under its ticket');
    await sleep(1800);
    return cockpitSid(rig);
  };
  // Wide: the in-progress ticket at its decision.
  await selectRowDom(rig, /^ABC-101/);
  sid = await openRun();
  await rig.eval(sid, "document.getElementById('cmd').blur(); true");
  await sleep(1500);
  await shot('wide-inprogress');
  // Wide: the Progress tab (Checks by default: the Validation question is the end of Checks, then Development with two repos and a sent-back item, then Checks again).
  // There is no Validation chip any more; the bar is Research, Planning, Development, Tests, Self-Review, Checks, Documentation, Commit & Push, PR.
  await rig.eval(sid, "document.querySelector('.tab[data-data=\"progress\"]')?.click(); true");
  await sleep(1200);
  const chips = await rig.eval(sid, "[...document.querySelectorAll('.pchip')].map((c) => c.dataset.data)").catch(() => []);
  console.log('[ui] progress chips', JSON.stringify(chips));
  if (chips.includes('validation') || !['research', 'planning', 'development', 'tests', 'self-review', 'checks'].every((c) => chips.includes(c))) throw new Error(`the Progress chips are not the 2.5.6 pipeline order: ${JSON.stringify(chips)}`);
  await rig.eval(sid, "document.querySelector('#focus').scrollTop = 99999; true").catch(() => {});
  await sleep(600);
  await shot('wide-progress');
  await rig.eval(sid, "document.querySelector('.pchip[data-data=\"development\"]')?.click(); true");
  await sleep(1200);
  await rig.eval(sid, "document.querySelector('#focus').scrollTop = 99999; true").catch(() => {});
  await sleep(600);
  await shot('wide-progress-development');
  await rig.eval(sid, "document.querySelector('.pchip[data-data=\"checks\"]')?.click(); true");
  await sleep(1200);
  await shot('wide-progress-checks');
  await rig.eval(sid, "document.querySelector('.tab[data-data=\"activity\"]')?.click(); document.querySelector('#focus').scrollTop = 0; true");
  await sleep(800);
  // Wide: a backlog ticket (story first).
  sid = await selectRowDom(rig, /^ABC-301/);
  await sleep(1500);
  await shot('wide-backlog');
  // The double-check (the fake model answers; the card shows whatever the product makes of it).
  await rig.eval(sid, "document.querySelector('[data-act=\"double-check\"]')?.click(); true").catch(() => {});
  await waitFor(() => rig.eval(sid, "!!document.querySelector('.dcard')"), 'the double-check card', 60000, 1000).catch(() => {});
  await sleep(1000);
  await rig.eval(sid, "document.querySelector('#focus').scrollTop = 99999; true").catch(() => {});
  await sleep(600);
  await shot('wide-backlog-checked');
  // Narrow.
  setWindowBox(rig, { x: 20, y: 20, w: 700, h: 1000 });
  await sleep(2500);
  for (const c of ['workbench.action.closeSidebar', 'workbench.action.closeAuxiliaryBar', 'workbench.action.closePanel']) await rig.bridge(c).catch(() => {});
  await sleep(1500);
  sid = await openCockpit(rig, { clean: false });
  await rig.eval(sid, "document.querySelector('.back') && getComputedStyle(document.querySelector('.back')).display !== 'none' && document.querySelector('.back').click(); true").catch(() => {});
  await sleep(1200);
  await shot('narrow-queue');
  sid = await selectRowDom(rig, /^ABC-101/).catch(async () => { await rig.eval(await cockpitSid(rig), "[...document.querySelectorAll('.list .row')].find((x) => /^ABC-101/.test(x.textContent))?.click(); true"); return cockpitSid(rig); });
  sid = await openRun();
  await sleep(1500);
  await shot('narrow-inprogress');
  await rig.eval(sid, "document.querySelector('.tab[data-data=\"progress\"]')?.click(); true");
  await sleep(1200);
  await rig.eval(sid, "document.querySelector('#focus').scrollTop = 99999; true").catch(() => {});
  await sleep(600);
  await shot('narrow-progress');
  await rig.eval(sid, "document.querySelector('.tab[data-data=\"activity\"]')?.click(); true");
  await rig.eval(sid, "document.querySelector('.back')?.click(); true").catch(() => {});
  await sleep(800);
  sid = await cockpitSid(rig);
  await rig.eval(sid, "[...document.querySelectorAll('.list .row')].find((x) => /^ABC-301/.test(x.textContent))?.click(); true").catch(() => {});
  await sleep(1500);
  await shot('narrow-backlog');
  setWindowBox(rig, { x: 10, y: 10, w: 1800, h: 1060 });
  await report.feature('U01', 'Every page this run took a picture of can be read: no text or button cut, nothing outside the window (2.6.0)', async (f) => {
    f.check(hidden.length === 0, 'nothing is cut in any of them', hidden.slice(0, 20).join(' | '));
  });
}
