// X03-X04 of the 2.0.0 cockpit E2E (see features-cockpit.mjs): the Start control and the chat switching.
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { openCockpit, cockpitSid, selectRowDom, clickUntil, allTabs } from './cockpit-ui.mjs';

const shotTo = (f, rig, dir, name, label) => f.shot(rig, path.join(dir, name), label);

export async function runCockpit2(ctx, { screensDir = 'screens' } = {}) {
  const { rig, w, report } = ctx;

  // ---------------------------------------------------------------------------------------------------------- X03
  await report.feature('X03', 'Assign to me, then Start, against jiraRest; the Undo toast', async (f) => {
    await rig.bridge('workbench.action.closeAllEditors').catch(() => {});
    await sleep(800);
    await openCockpit(rig);
    let sid = await selectRowDom(rig, /ABC-301/);
    const phase = () => rig.eval(sid, "(() => { const b = document.querySelector('.start'); return b ? b.getAttribute('data-phase') : null; })()");
    const label = () => rig.eval(sid, String.raw`(() => { const b = document.querySelector('.start'); return b ? b.innerText.replace(/\s+/g, ' ').trim() : ''; })()`);
    await waitFor(async () => ((sid = await cockpitSid(rig)), (await phase()) === 'assign'), 'the Assign to me button', 30000, 500);
    f.check(/Assign to me/i.test(await label()), 'an unassigned To Do ticket offers "Assign to me"', await label());
    await shotTo(f, rig, screensDir, 'x03-assign-to-me.png', 'the Assign to me button on ABC-301');
    const j0 = journalLines(w.journal).length;
    f.step('click Assign to me (the click is the consent: no modal)');
    const dlg0 = rig.dialogLog.length;
    await clickUntil(() => rig.clickIn(sid, '.start'), async () => ['assigning', 'start'].includes(await phase()), { settle: 2500 });
    await waitFor(async () => ((sid = await cockpitSid(rig)), (await phase()) === 'start'), 'the button to become Start', 30000, 400);
    f.check(/^Start/.test(await label()), 'the same button now reads "Start"', await label());
    const rows1 = journalLines(w.journal).slice(j0).filter((e) => e.who === 'jira-rest' && e.write);
    f.ev(`Jira writes so far: ${JSON.stringify(rows1.map((r) => ({ path: r.path, issue_key: r.issue_key, assignee: r.assignee, transition: r.transition })))}`);
    f.check(rows1.some((r) => /ABC-301/.test(JSON.stringify(r)) && r.assignee === 'alice-dev'), 'jiraRest got the assignment to alice-dev for ABC-301', JSON.stringify(rows1.filter((r) => /assignee/.test(r.path ?? '')).map((r) => ({ p: r.path, a: r.assignee }))));
    f.check(rows1.some((r) => /transitions/.test(r.path ?? '')), 'jiraRest got the In Progress transition', rows1.map((r) => r.path).join(', '));
    f.check(rig.dialogLog.length === dlg0, 'no modal dialog was asked for the assignment (the click is the consent)', JSON.stringify(rig.dialogLog.slice(dlg0).map((d) => d.message)));
    const toast = await waitFor(async () => (await rig.toastsNow()).find((t) => /ABC-301 is yours/.test(t.msg)), 'the toast', 15000, 300).catch(() => undefined);
    f.check(!!toast, 'a toast says the ticket is yours', toast ? toast.msg : JSON.stringify(await rig.toastsNow()));
    f.check(!!toast && (toast.buttons ?? []).some((b) => /^Undo$/i.test(b)), 'the toast has an Undo button', JSON.stringify(toast?.buttons));
    await shotTo(f, rig, screensDir, 'x03-start-and-undo-toast.png', 'Start, with the Undo toast');
    f.step('Undo');
    const j1 = journalLines(w.journal).length;
    await rig.clickToastButton(/ABC-301 is yours/, /^Undo$/i);
    await waitFor(async () => ((sid = await cockpitSid(rig)), (await phase()) === 'assign'), 'the button back to Assign to me', 30000, 400);
    f.check(true, 'Undo returns the button to "Assign to me"');
    const rows2 = journalLines(w.journal).slice(j1).filter((e) => e.who === 'jira-rest' && e.write);
    f.ev(`Jira writes after Undo: ${JSON.stringify(rows2.map((r) => ({ path: r.path, assignee: r.assignee })))}`);
    f.check(rows2.some((r) => /assignee/.test(r.path ?? '') && (r.assignee === null || r.assignee === undefined || r.assignee === '')), 'jiraRest got the unassign (the assignee cleared)', JSON.stringify(rows2.filter((r) => /assignee/.test(r.path ?? ''))));
    f.check(rows2.some((r) => /transitions/.test(r.path ?? '')), 'and the move back to To Do', rows2.map((r) => r.path).join(', '));
    const st = JSON.parse(fs.readFileSync(path.join(w.state, 'jira-state.json'), 'utf8'));
    f.check(!st.assignee?.['ABC-301'], 'the stand-in state shows ABC-301 unassigned again', JSON.stringify(st.assignee));
  });
}
