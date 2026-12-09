// M2, second half: the PRs Viewer, the Ticket Viewer, backlog refine-first, then the matrix of every CATALOGUE command.
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import * as W from './worlds.mjs';
import { execFileSync } from 'node:child_process';
import { openCockpit, cockpitSid, rowsOf, selectAndRead, pressUntil, focusText, clickUntil, waitRowKeys } from './cockpit-ui.mjs';

/** a tab of the focus pane (Activity, Criteria, Diff, Tests, Pull request) */
const clickTab = async (rig, id) => {
  const sid = await cockpitSid(rig);
  await clickUntil(() => rig.clickIn(sid, `#focus [data-act="tab"][data-data="${id}"]`), async () => rig.eval(await cockpitSid(rig), `!!document.querySelector('#focus .tab.on[data-data="${id}"]')`), { tries: 3, settle: 3000 });
  await sleep(700);
  return cockpitSid(rig);
};

const ghCalls = (w, re) => journalLines(w.journal).filter((e) => e.who === 'gh' && re.test((e.argv ?? []).join(' ')));
const mcpTools = (w, name) => journalLines(w.journal).filter((e) => e.who === 'mcp' && e.tool === name);
/** Any dialog button that is not a way out. */
export const POS = /^(?!cancel$|no$|not now$|close$).+/i;

export async function runM2b(ctx) {
  const { rig, w, report } = ctx;

  // ------------------------------------------------------------------------------------------ F09 pull requests, in the cockpit
  await report.feature('F09', 'Pull requests in the cockpit: the rows, the Pull request tab, Review to a Verdict card, Approve posts at once, Re-check', async (f) => {
    await cleanLayout(rig);
    W.setViewerWorld(w, { requested12: true });
    // the in-depth review reads the checked-out head (the origin serves refs/pull/12/head) and ends on jobs_submit (the scripted model calls it on its first turn)
    try { execFileSync('git', ['-C', w.api.origin, 'update-ref', 'refs/pull/12/head', w.api.baseSha], { env: { ...process.env, ...w.gitEnv }, stdio: 'ignore' }); } catch { /* the review says why it stopped */ }
    W.setModel(w, [{ match: 'You are the in-depth reviewer of a pull request', toolCall: { name: 'jobs_submit', input: { criteria: [], findings: [], intent: { match: 'yes', summary: 'Adds a per-client limiter with a time window.' }, edgeCases: [] } }, label: 'in-depth review: submit' }, ...W.MODEL_BASE]);
    await rig.runId('jobs.openPrs');
    await openCockpit(rig, { clean: false });
    await waitFor(async () => (await rowsOf(rig, await cockpitSid(rig))).filter((r) => /^PR #/.test(r.key ?? '')).length >= 4, 'the pull request rows', 90000, 1000);
    const rows = (await rowsOf(rig, await cockpitSid(rig))).filter((r) => /^PR #|^ABC-/.test(r.key ?? ''));
    const prs = rows.filter((r) => /^PR #/.test(r.key ?? ''));
    f.check(prs.length >= 4, 'every open pull request of every configured repo is a row in the cockpit queue', `${prs.length} PR rows: ${prs.map((r) => r.key).join(', ')}`);
    f.check(prs.some((r) => /widget-api/.test(r.meta ?? '')) && prs.some((r) => /widget-web/.test(r.meta ?? '')), 'both repos are there (each row names its repository)', prs.map((r) => r.meta).join(' | ').slice(0, 200));
    f.check(prs.every((r) => !!r.pill), 'each row carries its state pill (Needs review, Reviewed, ...)', prs.map((r) => r.pill).join(', '));
    await f.shot(rig, 'm2-08-prs-in-the-cockpit-dark.png', 'the pull requests in the cockpit');
    f.step('open PR 12, its Pull request tab: the live conditions, read only');
    let r = await selectAndRead(rig, /#12/);
    let sid = await clickTab(rig, 'pr');
    const st = await rig.eval(sid, String.raw`document.querySelector('#focus').innerText.replace(/\s+/g, ' ')`);
    f.check(/Checks: (passing|failing)/.test(st) && /Review: /.test(st), 'the Pull request tab shows the checks and the review state, one row each, read live', st.slice(-260));
    f.check(ghCalls(w, /pr review/).length === 0, 'looking at it writes nothing');
    f.step('Review: the in-depth review runs in the background and ends in the Verdict card; nothing is posted');
    const drafted = await pressUntil(rig, 'pr-review', async () => rig.eval(await cockpitSid(rig), "!!document.querySelector('#verdict-text')"), { tries: 2, settle: 120000 });
    f.check(drafted, 'a Verdict card with the drafted review shows on the pull request', (await focusText(rig, await cockpitSid(rig))).slice(0, 200));
    f.check(ghCalls(w, /pr review/).length === 0, 'nothing is posted until the person presses Approve or Request Changes');
    await f.shot(rig, 'm2-10-prs-verdict-dark.png', 'PR 12, the Verdict card');
    f.step('Approve posts at once: the person read the text, so there is no second question (2.5.6)');
    const d0 = rig.dialogLog.length;
    const n0 = ghCalls(w, /pr review/).length;
    await pressUntil(rig, 'pr-approve', async () => ghCalls(w, /pr review/).length > n0, { tries: 1, settle: 45000 });
    const posted = ghCalls(w, /pr review/)[n0];
    f.check(!!posted && posted.argv.includes('--approve'), 'Approve posts ONE approval review to GitHub', (posted?.argv ?? []).join(' ').slice(0, 140));
    f.check(rig.dialogLog.length === d0, 'and no approval dialog was asked (the click on Approve is the yes)', `dialogs ${d0} -> ${rig.dialogLog.length}`);
    f.check(/Written by J\.O\.B\.S/.test(posted?.review?.body ?? ''), 'the review ends "Written by J.O.B.S"', (posted?.review?.body ?? '').slice(-60));
    f.check(ghCalls(w, /pr review/).length === n0 + 1, 'exactly one review was posted', String(ghCalls(w, /pr review/).length - n0));
    f.step('Re-check on the pull request where an earlier comment was left: one verdict per earlier comment, then Approve posts it once');
    await selectAndRead(rig, /#12/);
    const nR = ghCalls(w, /pr review/).length;
    const reDrafted = await pressUntil(rig, 'pr-recheck', async () => rig.eval(await cockpitSid(rig), "!!document.querySelector('#verdict-text')"), { tries: 2, settle: 120000 });
    const reText = await rig.eval(await cockpitSid(rig), "(document.querySelector('#verdict-text') || {}).value || ''");
    f.check(reDrafted && /(Addressed|Partly addressed|Not addressed)/i.test(reText), 'Re-check gives a Verdict card with one verdict per earlier comment, with a reason', reText.replace(/\s+/g, ' ').slice(0, 220));
    f.check(ghCalls(w, /pr review/).length === nR, 'the re-check draft posts nothing by itself');
    await f.shot(rig, 'm2-11-prs-recheck-dark.png', 'PR 12, Re-check');
    await pressUntil(rig, 'pr-approve', async () => ghCalls(w, /pr review/).length > nR, { tries: 1, settle: 45000 });
    f.check(ghCalls(w, /pr review/).length === nR + 1, 'Approve posts the re-check once, at once', ghCalls(w, /pr review/).at(-1)?.argv.join(' ').slice(0, 100));
    // retired: the PRs page and its Refresh button / live filter box (the page is the cockpit's queue); the cockpit's own filter is the command box (jump by key), asserted by the P and V suites
  });

  // ------------------------------------------------------------------------------------------ F10 tickets, in the cockpit
  await report.feature('F10', 'Tickets in the cockpit: the board is listed, someone else\'s ticket is read-only, Assign & start with exactly one approval', async (f) => {
    await cleanLayout(rig);
    await rig.runId('jobs.openTickets');
    await openCockpit(rig, { clean: false });
    await waitRowKeys(rig, ['ABC-103', 'ABC-105']);
    const tags = (await rowsOf(rig, await cockpitSid(rig))).filter((r) => /^ABC-/.test(r.key ?? ''));
    f.check(['ABC-103', 'ABC-105', 'ABC-110'].every((k) => tags.some((r) => r.key === k)), 'the Jira board is listed in the cockpit queue, each open ticket a row (ABC-101 sits under its run and PR, ABC-106 is Done and not listed)', tags.map((r) => `${r.key}: ${r.pill}`).join(' | '));
    await f.shot(rig, 'm2-12-tickets-dark.png', 'the tickets in the cockpit');
    f.step("select someone else's ticket: read-only");
    const other = await selectAndRead(rig, /ABC-105/);
    f.check(!other.buttons.some((b) => /Assign|^Start/.test(b.label)), 'a ticket someone else owns has no Assign or Start button (the board writes)', other.buttons.map((b) => b.label).join(', '));
    f.step('select the unassigned ticket ABC-103');
    const mine = await selectAndRead(rig, /ABC-103/);
    await f.shot(rig, 'm2-13-ticket-card-dark.png', 'an unassigned ticket card');
    f.check(await rig.eval(await cockpitSid(rig), "!!document.querySelector('#focus [data-act=\"start-click\"]')"), 'the card has ONE start button ("One button, two clicks in the same place": Assign to me, then Start)', mine.text.slice(0, 160));
    f.step('press Assign to me: since 2.5.5 the click is the yes (no approval question), ONE Jira write assigns it; Start is the next click');
    const d0 = rig.dialogLog.length;
    const jiraWrites = () => journalLines(w.journal).filter((e) => e.who === 'jira-rest' && /^(PUT|POST)$/i.test(String(e.method ?? '')) && /ABC-103/.test(JSON.stringify(e)));
    const w0 = jiraWrites().length;
    await rig.clickIn(await cockpitSid(rig), '#focus [data-act="start-click"]');
    await waitFor(() => jiraWrites().length > w0, 'the assign write in the Jira stand-in journal', 60000, 500);
    await sleep(2500);
    const writes = jiraWrites().slice(w0);
    await waitFor(() => jiraWrites().length - w0 >= 2, 'the transition write after the assign', 30000, 500).catch(() => undefined);
    const two = jiraWrites().slice(w0);
    f.check(two.length === 2 && two.some((x) => /assignee$/.test(x.path ?? '')) && two.some((x) => /transitions$/.test(x.path ?? '')), 'Jira got exactly ONE assign and ONE transition (to In Progress), from the one click', JSON.stringify(two.map((x) => [x.method, x.path])).slice(0, 220));
    f.check(rig.dialogLog.length === d0, 'no approval dialog was asked (2.5.5: what the person just asked for is not confirmed again)', `dialogs ${d0} -> ${rig.dialogLog.length}`);
    // the Jira stand-in serves the board from board.json and does not apply the transition to what it serves next, so the card's STATUS word stays the board's; what is asserted is the owner and Start
    const after = await waitFor(async () => { const a = await selectAndRead(rig, /ABC-103/); return /ALICE-DEV/i.test(a.text) ? a : null; }, 'the card to show the owner', 40000, 1500).catch(() => selectAndRead(rig, /ABC-103/));
    f.check(/ALICE-DEV/i.test(after.text) && /\bStart\b/.test(after.text), 'the card now shows you as the owner and offers Start (the second click; the full run is F12). The status word is not asserted: the stand-in does not apply the transition to its board', after.text.replace(/\s+/g, ' ').slice(0, 200));
    await f.shot(rig, 'm2-14-ticket-assigned-dark.png', 'ABC-103 after Assign & start');
    // retired: the Ticket Viewer page, its Refresh button and live filter box (the page is the cockpit's queue)
  });
}
