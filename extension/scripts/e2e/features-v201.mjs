// The 2.0.1 field patch in a real window (the portfolio part `v201`). One check per rule of "Behaviour before and after, all 94 changes"
// a real window can show; each check cites the fix numbers it holds.
// The world is worlds-portfolio.mjs (invented data). Fixes that need a real Copilot, a real GitHub or Jira, or VS Code internals are not here:
// TESTING.md lists them as manual only, with the HUMAN-CHECKLIST section that covers each.
//
//   V01 a ticket's PRs and branches are ONE collapsed item (13, 20, 64, 68, 69, 70)
//   V02 a branch without a PR is a row with a short card (68, 70, 71, 60)
//   V03 Join and Takeover are scoped to what is focused; the header keeps Open on GitHub (57, 72, 74, 82, 83)
//   V04 a ticket with a pushed branch is picked up (61)
//   V05 my own ticket as a whole: Still in development, Resume, Open the remaining PR (94)
//   V06 my own PR: no review buttons; Address comments plans in the background, edited and approved here (79, 80, 81)
//   V07 my PR ready for review offers "Move KEY to In Review?"; Not now holds; Move it writes to Jira (65, 78)
//   V08 Draft a review runs in the background; the Verdict card (76, 77, 90, 91, 93)
//   V09 the Pull request tab: one row per merge condition, no Merge row under a blocker (31, 62)
//   V10 Ignore re-review, keep approved (26)
//   V11 a run that stopped waits in Needs you (55)
//   V12 a decision is two plain actions (42)
//   V13 Progress only when there is progress; criteria as a checklist (12)
//   V14 the board holds every open ticket, however old (84); priorities have colours (92)
//   V15 ad-hoc work: Promote to a ticket and Discard, in the header, blue; Discard takes it off Running (19, 66)
//   V16 the queue's scrollbar never covers the rows; the top bar is one row; the hover float holds (15, 53, 54, 63)
import path from 'node:path';
import fs from 'node:fs';
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import * as W from './worlds.mjs';
import * as P from './worlds-portfolio.mjs';
import { setWindowBox, openCockpit, cockpitSid, selectRowDom, rowsOf, focusText, focusButtons, waitRowKeys, selectAndRead, pressUntil, rowOf, clickUntil, hoverText, ensureGroupOpen, readFocus } from './cockpit-ui.mjs';

const shotTo = (f, rig, dir, name, label) => f.shot(rig, path.join(dir, name), label);
const labels = (bs) => bs.map((b) => b.label);
const has = (bs, label) => bs.some((b) => b.label === label);
const headLabels = (bs) => bs.filter((b) => b.head).map((b) => b.label);
const cardLabels = (bs) => bs.filter((b) => !b.head).map((b) => b.label);
const tab = async (rig, id) => {
  const sid = await cockpitSid(rig);
  await clickUntil(() => rig.clickIn(sid, `#focus [data-act="tab"][data-data="${id}"]`), async () => rig.eval(await cockpitSid(rig), `!!document.querySelector('#focus .tab.on[data-data="${id}"]')`), { tries: 3, settle: 3000 });
  await sleep(700);
  return cockpitSid(rig);
};

export async function runV201(ctx, { screensDir = 'screens' } = {}) {
  const { rig, w, report } = ctx;
  await cleanLayout(rig, { keepSidebar: false });
  await openCockpit(rig, { clean: false });
  await waitRowKeys(rig, ['ABC-401', 'ABC-410', 'ABC-430', '#43', '#44', '#45']);
  await sleep(2500);

  // ------------------------------------------------------------------------------------------------------------ V01
  await report.feature('V01', 'A ticket, its pull requests and its branches are one collapsed item (fixes 13, 20, 64, 68, 69, 70)', async (f) => {
    const sid = await cockpitSid(rig);
    const rows = await rowsOf(rig, sid);
    f.ev(`rows: ${rows.map((r) => `${r.group}/${r.tone}:${r.key}=${r.pill}`).join(' | ')}`);
    f.check(!rows.some((r) => r.key === 'PR #31' || r.key === 'PR #32') || (await rig.eval(sid, "!document.querySelector('.prgroup.open')")), 'the two pull requests of ABC-401 are not rows of their own in the queue (fix 13: one collapsible group per ticket)', rows.map((r) => r.key).join(','));
    const g = await rig.eval(sid, "(() => { const e = [...document.querySelectorAll('.prgroup')].find((x) => /ABC-401/.test(x.innerText)); if (!e) return null; return { group: (e.className.match(/\\b(needs-you|running|watching|backlog)\\b/) || [])[1], dots: e.querySelectorAll('.more3 i').length, tip: (e.querySelector('.more3') || {}).title || '', txt: e.innerText.replace(/\\s+/g, ' ') }; })()");
    f.check(!!g, 'the ticket ABC-401 is a collapsed item (a group row)', JSON.stringify(g));
    f.check(g?.dots === 3, 'a collapsed item shows three dots coloured by each state\'s share (fix 20: no tags, no arrow)', JSON.stringify(g));
    f.check(/Needs review/.test(g?.tip ?? ''), 'its tooltip says the states and their counts', g?.tip);
    f.check(g?.group === 'needs-you', 'ABC-401 (two PRs waiting for my review) is in Needs you (fix 64: collapsed items are placed by their most urgent state)', g?.group);
    const own = await rig.eval(sid, "(() => { const e = [...document.querySelectorAll('.prgroup')].find((x) => /ABC-410/.test(x.innerText)); return e && (e.className.match(/\\b(needs-you|running|watching|backlog)\\b/) || [])[1]; })()");
    f.check(own === 'running', 'ABC-410 (my ticket: a branch with no pull request yet) is Running while the branch has no PR (fix 64)', String(own));
    await shotTo(f, rig, screensDir, 'v01-queue-collapsed.png', 'the queue with collapsed items');
    f.step('open the item: its children are its pull requests and branches only');
    const s2 = await ensureGroupOpen(rig, /ABC-401/);
    const kids = await rig.eval(s2, "[...document.querySelectorAll('.prgroup.open + .kids .row, .kids .row')].map((r) => ({ key: r.querySelector('.k').textContent.trim(), branch: r.classList.contains('kind-branch'), pill: r.querySelector('.pill').textContent.trim(), txt: r.innerText.replace(/\\s+/g, ' ') }))");
    f.ev(`children: ${JSON.stringify(kids)}`);
    f.check(kids.filter((k) => !k.branch).map((k) => k.key).sort().join(',') === 'PR #31,PR #32', 'its pull requests are listed: PR #31 and PR #32', kids.map((k) => k.key).join(','));
    f.check(kids.filter((k) => k.branch).length === 1, 'its branch without a pull request is a row (fix 68)', JSON.stringify(kids));
    f.check(!kids.some((k) => !k.branch && /^ABC-401$/.test(k.key)), 'the ticket does not appear again as a child row (fix 69)', kids.map((k) => k.key).join(','));
    const b = kids.find((k) => k.branch);
    f.check(b?.pill === 'In Progress by Other' && !/\+\d+/.test(b?.pill ?? ''), 'the branch row\'s pill is its ticket\'s state "In Progress by Other", not a "+N commits" count (fix 70)', b?.pill);
    await shotTo(f, rig, screensDir, 'v01-group-open.png', 'ABC-401 opened: two PRs and a branch');
  });

  // ------------------------------------------------------------------------------------------------------------ V02
  await report.feature('V02', 'A branch without a pull request: a short card, its changes, Join (fixes 60, 68, 71, 74)', async (f) => {
    await ensureGroupOpen(rig, /ABC-401/);
    const r = await selectAndRead(rig, /ABC-401 · no pull request|feature\/ABC-401-extra/);
    f.ev(`text: ${r.text.slice(0, 300)}`);
    f.check(/2 commits ahead of main, 0 behind/.test(r.text), 'the card says how far the branch is ahead of and behind its default branch (fix 71)', r.text.slice(0, 200));
    f.check(!/See its changes/.test(r.text) && !/worktree.*chat/i.test(r.text.split('Join this branch')[0].slice(150)), 'no "See its changes" button and no repeated worktree/chat explanation (fix 71)');
    f.check(labels(r.buttons).join('|') === 'Open on GitHub|Join this branch|Takeover this branch', 'the buttons are Open on GitHub (header), Join this branch and Takeover this branch (the card), nothing else', labels(r.buttons).join('|'));
    f.check(headLabels(r.buttons).join('|') === 'Open on GitHub', 'the header carries Open on GitHub only; Join and Takeover are buttons of the card (fix 74)', headLabels(r.buttons).join('|'));
    f.check(!/Pending Start|Research|Planning|Validation/.test(r.text), 'a branch shows no pipeline milestones (fix 71)');
    const sid = await tab(rig, 'diff');
    const t = await focusText(rig, sid);
    f.check(/src\/banner\.js/.test(t) && /\+12 -1/.test(t), 'the Diff tab lists the branch\'s files with their added and removed lines (fix 60)', t.slice(0, 300));
    await shotTo(f, rig, screensDir, 'v02-branch.png', 'a branch row focused');
  });

  // ------------------------------------------------------------------------------------------------------------ V03
  await report.feature('V03', 'Join and Takeover are scoped to what is focused (fixes 57, 72, 73, 74, 82, 83)', async (f) => {
    await ensureGroupOpen(rig, /ABC-401/);
    const g = await readFocus(rig);
    f.check(headLabels(g.buttons).join('|') === 'Open the review chat|Open on GitHub', 'the collapsed item\'s header has the chat and Open on GitHub (all its pull requests, fix 57) and no Join or Takeover (fix 74)', headLabels(g.buttons).join('|'));
    f.check(cardLabels(g.buttons).join('|') === 'Review all 2|Join this ticket|Takeover everything', 'its card leads with Review (the ticket needs my review), then Join this ticket and Takeover everything (fixes 72, 74)', cardLabels(g.buttons).join('|'));
    let sid = await tab(rig, 'tests');
    let n = await rig.eval(sid, "document.querySelectorAll('#focus details.tgroup').length");
    f.check(n === 2, 'the Tests tab of a multi-repository ticket is one collapsible group per pull request (fix 83)', `${n} groups`);
    sid = await tab(rig, 'diff');
    n = await rig.eval(sid, "document.querySelectorAll('#focus details.tgroup').length");
    f.check(n >= 1, 'the Diff tab is grouped by repository / pull request too (fix 83)', `${n} groups`);
    f.step('a pull request of that ticket: Join and Takeover are for ITS branch only (fix 82)');
    const p = await selectAndRead(rig, /#31/);
    f.check(has(p.buttons, 'Join this branch') && has(p.buttons, 'Takeover this branch'), 'PR #31 offers Join this branch and Takeover this branch', labels(p.buttons).join('|'));
    f.check(!has(p.buttons, 'Join this ticket') && !has(p.buttons, 'Takeover everything'), 'it never offers "everything" (fix 82)', labels(p.buttons).join('|'));
    f.check(!(await rig.eval(sid, "!!document.querySelector('.fhead [data-act=\"branch-join\"], .fhead [data-act=\"ticket-join\"]')")), 'Join and Takeover are not in the header (fix 74)');
    await shotTo(f, rig, screensDir, 'v03-pr-scoped.png', 'PR #31: scoped Join / Takeover');
  });

  // ------------------------------------------------------------------------------------------------------------ V04
  await report.feature('V04', 'A branch with changes means the ticket is picked up (fix 61)', async (f) => {
    const row = await rowOf(rig, /ABC-430/);
    f.ev(`row: ${JSON.stringify(row)}`);
    const tip = await rig.eval(await cockpitSid(rig), "(() => { const e = [...document.querySelectorAll('.prgroup')].find((x) => /ABC-430/.test(x.innerText)); return e ? (e.querySelector('.more3') || {}).title || '' : null; })()");
    f.check(row?.group === 'watching' && /In Progress by Other/.test(tip ?? ''), 'ABC-430 (To Do in Jira, nobody assigned, the branch of carol-dev with commits names it) is one item in Watching, "In Progress by Other", not in the Backlog', `${JSON.stringify(row)} tip: ${tip}`);
    f.check(!(await rowsOf(rig, await cockpitSid(rig))).some((r) => r.group === 'backlog' && /ABC-430/.test(r.key ?? '')), 'and it is not a Backlog row');
    await ensureGroupOpen(rig, /ABC-430/);
    const r = await readFocus(rig);
    f.check(/carol-dev/i.test(r.text), 'it is carol-dev (who made the commits)', r.text.slice(0, 200));
    f.check(has(r.buttons, 'Join this ticket') && has(r.buttons, 'Takeover everything'), 'it offers Join this ticket and Takeover everything', labels(r.buttons).join('|'));
    const sid = await cockpitSid(rig);
    const kids = await rig.eval(sid, "(() => { const g = [...document.querySelectorAll('.prgroup')].find((x) => /ABC-430/.test(x.textContent)); const k = g && g.nextElementSibling; return k && k.classList.contains('kids') ? [...k.querySelectorAll('.row')].map((r) => r.textContent.replace(/\\s+/g, ' ')) : []; })()");
    f.check(kids.length === 1 && /feature\/ABC-430-start/.test(kids[0]), 'opened, the item lists the branch as its row', JSON.stringify(kids));
  });

  // ------------------------------------------------------------------------------------------------------------ V05
  await report.feature('V05', 'My own ticket as a whole: where it stands, Resume, Open the remaining PR (fix 94)', async (f) => {
    const r = await selectAndRead(rig, /ABC-410/);
    f.check(/STILL IN DEVELOPMENT/i.test(r.text), 'the card says where the ticket stands: "Still in development" (a branch has no PR yet)', r.text.slice(0, 250));
    f.check(cardLabels(r.buttons).join('|') === 'Resume|Open the remaining PR', 'the card has Resume and Open the remaining PR', cardLabels(r.buttons).join('|'));
    f.check(!has(r.buttons, 'Open the review chat') && !has(r.buttons, 'Join this ticket'), 'my own ticket offers no review chat and no Join', labels(r.buttons).join('|'));
    f.check(headLabels(r.buttons).join('|') === 'Open on GitHub', 'its header is Open on GitHub only', headLabels(r.buttons).join('|'));
    await shotTo(f, rig, screensDir, 'v05-own-ticket.png', 'my own ticket');
  });

  // ------------------------------------------------------------------------------------------------------------ V06
  await report.feature('V06', 'My own pull request: no review buttons; Address comments is a plan, edited and approved here (fixes 79, 80, 81)', async (f) => {
    await ensureGroupOpen(rig, /ABC-410/); // the collapsed item's children are the rows below
    const r = await selectAndRead(rig, /#41/);
    f.check(!has(r.buttons, 'Draft a review') && !has(r.buttons, 'Re-check') && !has(r.buttons, 'Review in chat'), 'my own PR offers no Draft a review, no Re-check and no review chat (fix 79)', labels(r.buttons).join('|'));
    f.check(headLabels(r.buttons).join('|') === 'Open in chat|Open on GitHub|Attach PR', 'its header: Open in chat (the ticket\'s Dev chat) and Open on GitHub', headLabels(r.buttons).join('|'));
    f.check(cardLabels(r.buttons).join('|') === 'Address comments|Open in chat', 'comments on my PR: Address comments, or Open in chat (fix 80), not "Re-check the comments"', cardLabels(r.buttons).join('|'));
    f.step('Address comments: a plan drafted in the background');
    const planned = await pressUntil(rig, 'pr-address', async () => rig.eval(await cockpitSid(rig), "!!document.querySelector('#plan-text')"), { tries: 2, settle: 45000 });
    f.check(planned, 'the plan shows in the card as text to edit (a textarea)', (await focusText(rig, await cockpitSid(rig))).slice(0, 300));
    const sid = await cockpitSid(rig);
    const plan = await rig.eval(sid, "(document.querySelector('#plan-text') || {}).value || ''");
    f.check(/Reset the counts per window/.test(plan), 'the plan answers the comment (the scripted model\'s plan, one line per comment)', plan.slice(0, 160));
    const bs = labels(await focusButtons(rig, sid));
    f.check(['Approve', 'Open in chat', 'Discard'].every((l) => bs.includes(l)), 'the plan card offers Approve, Open in chat and Discard', bs.join('|'));
    await shotTo(f, rig, screensDir, 'v06-address-plan.png', 'the Address comments plan');
    f.step('Discard: nothing is changed or posted');
    const gone = await pressUntil(rig, 'plan-discard', async () => rig.eval(await cockpitSid(rig), "!document.querySelector('#plan-text')"), { tries: 2, settle: 8000 });
    f.check(gone, 'Discard drops the plan and the row is as it was');
    const writes = journalLines(w.journal).filter((e) => e.who === 'gh' && /review|comment/i.test(JSON.stringify(e)) && e.write);
    f.check(writes.length === 0, 'nothing was posted to GitHub', JSON.stringify(writes).slice(0, 200));
  });

  // ------------------------------------------------------------------------------------------------------------ V07
  await report.feature('V07', 'My PR ready for review offers "Move KEY to In Review?" (fixes 65, 78)', async (f) => {
    const row = await rowOf(rig, /#43/);
    // A ticket's pull requests move to In Review as a whole, offered once on its card; the row's pill is "Ready to Review" (it said "Move to In Review" before)
    f.check(row?.group === 'needs-you' && /Ready to Review|Move to In Review/.test(row?.pill ?? ''), 'PR #43 (mine, ready, ABC-420 still In Progress in Jira) is Needs you with the ready-for-review offer (fix 78)', JSON.stringify(row));
    const r = await selectAndRead(rig, /#43/);
    f.check(/Move ABC-420 to In Review/.test(r.text) && (has(r.buttons, 'Move to In Review') || has(r.buttons, 'Move ABC-420 to In Review')), 'the card says Jira still says In Progress and offers "Move to In Review" (2.2.2 wording)', r.text.slice(0, 250));
    // The PR's own card no longer has "Not now" (the move is one order per ticket, offered once on its card; the decline path is not driven here any more: an OPEN ITEM, see HANDOVER close-out); the old steps that pressed it and checked the hold after a refresh are gone with it.
    f.step('Move it (another ticket): the transition is written to Jira');
    const r2 = await selectAndRead(rig, /#46/);
    f.check(/Move ABC-421 to In Review/.test(r2.text), 'PR #46 asks the same for ABC-421', r2.text.slice(0, 200));
    const n0 = journalLines(w.journal).length;
    const moved = await pressUntil(rig, 'life-accept', async () => journalLines(w.journal).slice(n0).some((e) => e.who === 'jira-rest' && /ABC-421\/transitions/.test(JSON.stringify(e))), { tries: 2, settle: 15000 });
    f.check(moved, 'Move it wrote the In Review transition for ABC-421 to Jira', JSON.stringify(journalLines(w.journal).slice(n0).filter((e) => e.who === 'jira-rest').map((e) => e.path)).slice(0, 300));
    await shotTo(f, rig, screensDir, 'v07-in-review.png', 'after Move it');
  });

  // ------------------------------------------------------------------------------------------------------------ V08
  await report.feature('V08', 'Draft a review runs in the background and ends in the Verdict card (fixes 76, 77, 90, 91, 93)', async (f) => {
    // The in-depth review's read-only session ends when the model calls `jobs_submit` (the contract's output). The scripted model does it on its first turn (companion: `toolCall` entries).
    W.setModel(w, [
      { match: 'You are the in-depth reviewer of a pull request', toolCall: { name: 'jobs_submit', input: { criteria: [], findings: [], intent: { match: 'yes', summary: 'Adds a per-client limiter with a time window, as the ticket asks.' }, edgeCases: [] } }, label: 'in-depth review: submit' },
      ...P.PORTFOLIO_MODEL,
    ]);
    // +: Review is an in-depth review of the CHECKED-OUT pull request ("not checked out: couldn't find remote ref refs/pull/12/head" stops it, by design): the world's origin gets the ref GitHub would serve
    try { (await import('node:child_process')).execFileSync('git', ['-C', w.api.origin, 'update-ref', 'refs/pull/12/head', w.api.baseSha], { env: { ...process.env, ...w.gitEnv }, stdio: 'ignore' }); } catch { /* the review says why it stopped */ }
    const chatsMade = () => rig.extLines(/dedicated chat created and opened for/).length;
    const made0 = chatsMade();
    const r = await selectAndRead(rig, /#12/);
    // +: the PR's card says "Review" (the in-depth review, in the background) and the header says Open in chat
    f.check(has(r.buttons, 'Review') && has(r.buttons, 'Open in chat') && !has(r.buttons, 'Draft a review'), 'a PR to review offers Review (the in-depth review in the background) and Open in chat', labels(r.buttons).join('|'));
    f.step('Draft a review: no chat opens; the row is Running while it drafts (fix 76)');
    const card = () => rig.eval(cockpitSid(rig).then((x) => x), "1").catch(() => 1);
    void card;
    // While it drafts, the PR may be drawn by its ticket's item (the focus can say "Nothing selected" for a moment): look for the card, reselecting the item when the focus is empty.
    const cardUp = async () => {
      const s = await cockpitSid(rig);
      if (await rig.eval(s, "!!document.querySelector('#verdict-text')")) return true;
      if (await rig.eval(s, "!!document.querySelector('.empty-focus')")) {
        const rows = await rowsOf(rig, s);
        const pick = rows.find((r) => r.key === 'PR #12') ? /#12/ : /ABC-101/;
        await selectRowDom(rig, pick).catch(() => {});
        if (!(await rig.eval(await cockpitSid(rig), "!!document.querySelector('#verdict-text')"))) await selectRowDom(rig, /#12/).catch(() => {});
      }
      return false;
    };
    const drafted = await pressUntil(rig, 'pr-review', cardUp, { tries: 2, settle: 90000 });
    f.check(chatsMade() === made0, 'no chat was opened by Draft a review', `chats made ${made0} -> ${chatsMade()}`);
    f.check(drafted, 'the Verdict card shows the drafted text in a text box', (await focusText(rig, await cockpitSid(rig))).slice(0, 300));
    let sid = await cockpitSid(rig);
    const info = await rig.eval(sid, "(() => { const t = document.querySelector('#verdict-text'); return { text: t ? t.value : null, label: (document.querySelector('.dlabel, .dcard .lbl') || {}).textContent || '' }; })()");
    f.check(/limiter|time window|per-client/i.test(info.text ?? ''), 'the text is the review (the scripted model\'s verdict text), editable in place', (info.text ?? '').slice(0, 160));
    let bs = await focusButtons(rig, sid);
    f.check(['Approve', 'Request Changes', 'Discard', 'Open the review chat'].every((l) => has(bs, l)), 'the card has Approve, Request Changes, Discard and Open the review chat (fix 90)', labels(bs).join('|'));
    f.check(!has(bs, 'Accept') && !labels(bs).some((l) => /Approve w\/out|Approve & Comment/i.test(l)), 'no Accept step and no "Approve w/out Comment" (fix 90: Approve or Request Changes in one step)', labels(bs).join('|'));
    const tone = (l) => bs.find((b) => b.label === l)?.cls ?? '';
    f.check(/green/.test(tone('Approve')) && /red/.test(tone('Request Changes')), 'Approve is green and Request Changes is red (fix 91)', `${tone('Approve')} / ${tone('Request Changes')}`);
    f.check(!/green|red/.test(tone('Discard')) && !/green|red/.test(tone('Open the review chat')), 'Discard and Open the review chat stay plain (fix 91)', `${tone('Discard')} / ${tone('Open the review chat')}`);
    await shotTo(f, rig, screensDir, 'v08-verdict-card.png', 'the Verdict card');
    f.step('clear the text: Request Changes needs a comment, Approve does not (fix 77)');
    await rig.eval(sid, "(() => { const t = document.querySelector('#verdict-text'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); return true; })()");
    await sleep(600);
    bs = await focusButtons(rig, sid);
    f.check(bs.find((b) => b.label === 'Request Changes')?.off === true, 'Request Changes is off while the text is empty', JSON.stringify(bs.filter((b) => /Request|Approve/.test(b.label)).map((b) => [b.label, b.off])));
    f.check(bs.find((b) => b.label === 'Approve')?.off === false, 'Approve stays on (it posts with no comment)');
    f.step('Discard: the pull request is as it was before Draft a review (fix 90)');
    const back = await pressUntil(rig, 'verdict-discard', async () => rig.eval(await cockpitSid(rig), "!document.querySelector('#verdict-text')"), { tries: 2, settle: 12000 });
    f.check(back, 'Discard drops the draft');
    // the row is redrawn after the discard has been answered (the ledger responds, the queue is rebuilt): wait for the state, not for a delay
    await waitFor(async () => /Needs review/.test((await rowOf(rig, /#12/))?.pill ?? ''), 'the row to go back to Needs review', 20000, 500).catch(() => undefined);
    const row = await rowOf(rig, /#12/);
    await shotTo(f, rig, screensDir, 'v08-after-discard.png', 'after Discard: the row and the card');
    f.check(row?.group === 'needs-you' && /Needs review/.test(row?.pill ?? ''), 'the row is back to Needs review', JSON.stringify(row));
    bs = await focusButtons(rig, await cockpitSid(rig));
    f.check(has(bs, 'Review'), 'Review is offered again');
    f.step('draft again, then close and reopen the cockpit: the draft is still held (fix 93)');
    const again = await pressUntil(rig, 'pr-review', cardUp, { tries: 2, settle: 90000 });
    f.check(again, 'a second draft shows the Verdict card again');
    await rig.bridge('workbench.action.closeAllEditors').catch(() => {});
    await sleep(2500);
    sid = await openCockpit(rig, { clean: false });
    await waitRowKeys(rig, ['ABC-401']);
    f.ev(`rows after reopening: ${(await rowsOf(rig, await cockpitSid(rig))).map((r) => `${r.group}:${r.key}=${r.pill}`).join(' | ')}`);
    // The drafted PR may now sit inside its ticket's item: select the item, then the PR when it is a child.
    const rows2 = await rowsOf(rig, await cockpitSid(rig));
    if (rows2.some((r) => r.key === 'PR #12')) await selectAndRead(rig, /#12/, { settle: 2500 });
    else {
      await selectAndRead(rig, /ABC-101/, { settle: 1500 });
      if (!(await rig.eval(await cockpitSid(rig), "!!document.querySelector('#verdict-text')"))) await selectAndRead(rig, /#12/, { settle: 2500 }).catch(() => undefined);
    }
    const held = await waitFor(async () => rig.eval(await cockpitSid(rig), "!!document.querySelector('#verdict-text')"), 'the Verdict card after reopening', 30000, 800).catch(() => false);
    f.check(held, 'after the cockpit is closed and opened again, the drafted review is still the Verdict card (not "Review ready" with no draft)', (await focusText(rig, await cockpitSid(rig))).slice(0, 200));
    await shotTo(f, rig, screensDir, 'v08-verdict-reopened.png', 'the Verdict card after reopening the cockpit');
    // Approve posts AT ONCE: the person read the text in the card, so there is no second "Post the review" question. One click, one review on GitHub.
    f.step('Approve posts at once: one click, no second question');
    const nA = journalLines(w.journal).length;
    const dA = (rig.dialogLog ?? []).length;
    const askedAfter = [];
    const posted = await pressUntil(rig, 'pr-approve', async () => {
      if (await rig.eval(await cockpitSid(rig), "!!document.querySelector('.askcard')")) askedAfter.push(1);
      return journalLines(w.journal).slice(nA).some((e) => e.who === 'gh' && /pr review|reviews|--approve/i.test(JSON.stringify(e)));
    }, { tries: 1, settle: 30000 });
    const reviews = journalLines(w.journal).slice(nA).filter((e) => e.who === 'gh' && /pr review|\/reviews|--approve/i.test(JSON.stringify(e)));
    f.check(posted && reviews.length === 1 && /approve/i.test(JSON.stringify(reviews[0])), 'Approve wrote exactly ONE approval to GitHub from the one click', JSON.stringify(reviews).slice(0, 240));
    f.check(askedAfter.length === 0 && (rig.dialogLog ?? []).length === dA, 'and no second question was asked (no ask card, no dialog)', `ask cards seen ${askedAfter.length}, dialogs ${dA} -> ${(rig.dialogLog ?? []).length}`);
  });

  // ------------------------------------------------------------------------------------------------------------ V09
  await report.feature('V09', 'The Pull request tab: one row per merge condition, no Merge row under a blocker (fixes 31, 62)', async (f) => {
    await selectAndRead(rig, /#45/);
    let sid = await tab(rig, 'pr');
    let t = await rig.eval(sid, "document.querySelector('#focus').innerText.replace(/\\s+/g, ' ')");
    const count = (re) => (t.match(re) ?? []).length;
    f.ev(`#45 tab: ${t.slice(Math.max(0, t.indexOf('Pull request #45')), 700)}`);
    f.check(count(/Checks:/g) === 1 && /Checks: failing \(lint, unit\)/.test(t), 'failing checks are ONE row that names them: "Checks: failing (lint, unit)" (fix 31: each thing said once)', t.slice(-300));
    f.check(count(/Review:/g) === 1 && /Review: waiting for alice-dev/.test(t), 'the review is ONE row: "Review: waiting for alice-dev" (not "Review: none" and then "no approving review yet")', t.slice(-300));
    f.check(count(/Merge:/g) === 0, 'there is NO Merge row while the checks fail and an approval is missing (fix 62: not "Merge: branch protection blocks it")', t.slice(-300));
    f.step('a pull request with nothing blocking: its conditions are rows of the tab, said once, and the Merge button is there and on (the gh stand-in answers compare: 0 behind main)');
    await selectAndRead(rig, /#44/);
    sid = await tab(rig, 'pr');
    t = await rig.eval(sid, String.raw`document.querySelector('#focus').innerText.replace(/\s+/g, ' ')`);
    const once = (re) => (t.match(re) ?? []).length === 1;
    f.check(once(/No unresolved review comments/g) && once(/CI passing/g) && once(/Approved/g) && once(/Branch is up to date/g) && once(/No conflicts/g), '#44 (approved, checks passing, up to date, no conflicts): each condition is its own row in the tab, said once', t.slice(-330));
    const mergeBtn = await rig.eval(sid, "(() => { const b = document.querySelector('#focus [data-act=merge]'); return b ? { text: b.textContent.trim(), off: !!b.disabled } : null; })()");
    f.check(!!mergeBtn && mergeBtn.text === 'Merge' && !mergeBtn.off && !/Merge appears here once every condition above is green/.test(t) && !/Could not check/.test(t), 'every condition is green, so the Merge button is on (the Merge-enabled path; nothing is clicked)', JSON.stringify(mergeBtn));
    await shotTo(f, rig, screensDir, 'v09-pr-tab.png', 'the Pull request tab of #44 (Merge on)');
    // B-26, the second case: a pull request whose compare call is unanswered (the stand-in lists #44's head only; #43 is not listed). A branch whose "behind main" cannot be read is NOT up to date:
    // the row says so, Blocks the merge, and Merge stays off. (The status of a PR is read once per open; a second PR is the deterministic way to see both answers.)
    f.step('a pull request whose compare call is unanswered (#43): fail closed');
    await selectAndRead(rig, /#43/);
    sid = await tab(rig, 'pr');
    t = await rig.eval(sid, String.raw`document.querySelector('#focus').innerText.replace(/\s+/g, ' ')`);
    f.check(/Could not check whether the branch is behind main \(retry\) Blocks the merge/.test(t) && (t.match(/Could not check whether/g) ?? []).length === 1, 'with the compare unanswered the behind-main row says "Could not check whether the branch is behind main (retry)", once, and Blocks the merge', t.slice(-330));
    f.check(!(await rig.eval(sid, "!!document.querySelector('#focus [data-act=merge]:not([disabled])')")) && !/Merge: up to date/.test(t), 'and there is no enabled Merge button and no "Merge: up to date" row (fail closed, 2.5.6 B-26)', t.slice(-200));
  });

  // ------------------------------------------------------------------------------------------------------------ V10
  await report.feature('V10', 'Ignore re-review, keep approved (fix 26)', async (f) => {
    const r = await selectAndRead(rig, /#44/);
    f.check(/new commits after your last comment or review/i.test(r.text), '#44 (approved by me, then pushed to) is in Needs you as a re-review', r.text.slice(0, 260));
    f.check(has(r.buttons, 'Ignore re-review, keep approved'), 'the card offers "Ignore re-review, keep approved"', labels(r.buttons).join('|'));
    const n0 = journalLines(w.journal).length;
    const gone = await pressUntil(rig, 'pr-ignore-rereview', async () => (await rowOf(rig, /#44/))?.group !== 'needs-you', { tries: 3, settle: 10000 });
    f.check(gone, 'pressing it takes the PR out of Needs you at once', JSON.stringify(await rowOf(rig, /#44/)));
    const posted = journalLines(w.journal).slice(n0).filter((e) => /pr review|--approve|--request-changes|"POST"/i.test(JSON.stringify(e)));
    f.check(posted.length === 0, 'nothing was posted to GitHub ("your approval still stands there")', JSON.stringify(posted).slice(0, 200));
  });

  // ------------------------------------------------------------------------------------------------------------ V11
  await report.feature('V11', 'A run that stopped waits in Needs you (fix 55)', async (f) => {
    const row = await rowOf(rig, /ABC-107/);
    f.check(row?.group === 'needs-you' && /Stopped/.test(row?.pill ?? ''), 'the stopped run of ABC-107 is a Needs you row "Stopped" (not Running)', JSON.stringify(row));
    const r = await selectAndRead(rig, /ABC-107/);
    f.check(/The run stopped and waits for you/i.test(r.text) && /Checks/.test(r.text), 'its card says that the run stopped and waits for you, at Checks', r.text.slice(0, 250));
    f.check(cardLabels(r.buttons).slice(0, 2).join('|') === 'Resume the run|Check in chat', 'the card offers Resume the run and Check in chat', cardLabels(r.buttons).join('|'));
    await shotTo(f, rig, screensDir, 'v11-stopped.png', 'a stopped run');
  });

  // ------------------------------------------------------------------------------------------------------------ V12
  await report.feature('V12', 'A decision is a choice card (radios, the recommended pre-picked, Apply) when a question is LIVE; a question whose window is gone is Interrupted (fix 42; 2.5.5/2.5.6)', async (f) => {
    // A LIVE question: an agent's own question (jobs_ask, 2.5.6) raised through the real tool, exactly as an agent calls it. It registers a gate in THIS window's registry (the live owner),
    // so its card is the choice card. The call waits for the answer, so it is fired and not awaited.
    const asked = rig.bridge('__invokeTool', [], { name: 'jobs_ask', input: { ticketKey: 'ABC-110', question: 'Which repository should ABC-110 change?', context: 'ABC-110 touches the cache; both repositories hold a cache module.', options: [{ label: 'widget-api', does: 'Change the API cache', recommended: true }, { label: 'widget-web', does: 'Change the web cache' }] } }, 900000).catch(() => undefined);
    void asked;
    await sleep(3000);
    let r = await selectAndRead(rig, /ABC-110/);
    const read = async () => rig.eval(await cockpitSid(rig), String.raw`(() => { const d = document.querySelector('#focus .decision'); const radios = [...document.querySelectorAll('#focus input.dpick')].map((x) => ({ label: x.dataset.label, checked: x.checked, rec: x.dataset.rec === '1' })); return { text: d ? d.innerText.replace(/\s+/g, ' ') : '', radios, apply: [...document.querySelectorAll('#focus button[data-act=choice-apply]')].map((b) => b.textContent.trim()), buttons: [...document.querySelectorAll('#focus .decision button')].map((b) => b.textContent.trim()) }; })()`);
    let c = await read();
    for (let n = 0; n < 8 && !c.radios.length; n++) { await sleep(2000); r = await selectAndRead(rig, /ABC-110/); c = await read(); }
    f.ev(JSON.stringify(c));
    f.check(/Which repository should ABC-110 change/i.test(c.text), 'the question is asked in words on the card', c.text.slice(0, 220));
    f.check(c.radios.map((x) => x.label).join('|').startsWith('widget-api|widget-web'), 'its options are radios, in the order the agent gave them (then the card\'s own options: Leave it / put aside)', JSON.stringify(c.radios));
    f.check(c.radios.filter((x) => x.checked).length === 1 && c.radios.find((x) => x.checked)?.label === 'widget-api' && c.radios.find((x) => x.checked)?.rec, 'the recommended option (widget-api) is pre-picked, and only one', JSON.stringify(c.radios));
    f.check(c.apply.join('|') === 'Apply', 'ONE Apply button answers it', c.apply.join('|'));
    f.check(!c.buttons.some((l) => /Use these repos|Answer in chat|View diff|Not now|Go with agent recommendation/.test(l)), 'the old buttons (Use these repos, Answer in chat, View diff, Not now, Go with agent recommendation) are gone', c.buttons.join('|'));
    f.check(has(r.buttons, 'Open in chat') || has(r.buttons, 'Check in chat'), 'the chat stays a link/header action, not an option', labels(r.buttons).join('|'));
    await shotTo(f, rig, screensDir, 'v12-decision.png', 'the live choice card');
    // the stale seed: ABC-108 waited at its repository question when its window went (no owner, no fresh lease): INTERRUPTED (A-01), Resume the run leads
    const r2 = await selectAndRead(rig, /ABC-108/);
    f.check(/Interrupted/i.test(r2.text) && /reloaded or closed while it was waiting for your answer/i.test(r2.text) && /repo/i.test(r2.text), 'a run whose window is gone (ABC-108, no owner, no lease) is Interrupted at the repository question', r2.text.slice(0, 300));
    f.check(cardLabels(r2.buttons).slice(0, 2).join('|') === 'Resume the run|Check in chat', 'and offers Resume the run, then Check in chat', cardLabels(r2.buttons).join('|'));
    f.check(await rig.eval(await cockpitSid(rig), "!document.querySelector('#focus input.dpick')"), 'an interrupted run draws no radio options (only a live question is a choice card)', '');
  });

  // ------------------------------------------------------------------------------------------------------------ V13
  await report.feature('V13', 'Progress only when there is progress; the criteria are a checklist during work and review (fix 12)', async (f) => {
    let r = await selectAndRead(rig, /ABC-108/);
    let sid = await cockpitSid(rig);
    f.check(await rig.eval(sid, "!!document.querySelector('#focus .tab[data-data=\"progress\"]')"), 'a run with progress has a Progress tab', labels(r.buttons).join('|'));
    sid = await tab(rig, 'progress');
    const pt = await focusText(rig, sid);
    f.check(/Research 2\/2/.test(pt), 'the Progress tab lists the steps with their phases done ("Research 2/2")', pt.slice(-300));
    r = await selectAndRead(rig, /ABC-107/);
    sid = await cockpitSid(rig);
    f.check(await rig.eval(sid, "!document.querySelector('#focus .tab[data-data=\"progress\"]')"), 'a run with no progress has NO (empty) Progress tab', '');
    r = await selectAndRead(rig, /#12/);
    sid = await tab(rig, 'criteria');
    const checks = await rig.eval(sid, "document.querySelectorAll('#focus li.checkrow').length");
    f.check(checks >= 3, 'a review\'s criteria are a checklist (one checkbox row per criterion)', `${checks} checkbox rows`);
    r = await selectAndRead(rig, /ABC-103B?$|ABC-103/);
    sid = await cockpitSid(rig);
    const plain = await rig.eval(sid, "document.querySelectorAll('#focus li.checkrow').length");
    f.check(plain === 0, 'a backlog ticket\'s criteria are the plain list, not a checklist', `${plain} checkbox rows`);
  });

  // ------------------------------------------------------------------------------------------------------------ V14
  await report.feature('V14', 'The board holds every open ticket, however old (fix 84); priority colours (fix 92)', async (f) => {
    const sid = await cockpitSid(rig);
    const rows = await rowsOf(rig, sid);
    const by = (k) => rows.find((r) => r.key === k);
    f.check(by('ABC-207')?.group === 'backlog', 'ABC-207 (untouched for two months) is on the board, in the Backlog', JSON.stringify(by('ABC-207')));
    const tone = (k) => `${by(k)?.pill}/${by(k)?.tone}`;
    f.check(tone('ABC-201') === 'Highest/red' && tone('ABC-203') === 'High/yellow' && tone('ABC-103B') === 'Medium/green' && tone('ABC-207') === 'Low/grey', 'priorities: Highest red, High amber, Medium green, Low grey (fix 92)', [tone('ABC-201'), tone('ABC-203'), tone('ABC-103B'), tone('ABC-207')].join(' '));
  });

  // ------------------------------------------------------------------------------------------------------------ V15
  await report.feature('V15', 'Ad-hoc work: Promote to a ticket and Discard in the header, blue; Discard takes it off Running (fixes 19, 66)', async (f) => {
    await rig.bridge('workbench.action.chat.newChat').catch(() => {});
    await sleep(800);
    await rig.bridge('workbench.action.chat.open', [{ query: '@jobs what is in the queue today', modelSelector: { vendor: 'copilot', id: 'claude-haiku-5.5' } }]).catch(() => {});
    const adhoc = await waitFor(async () => (await rowsOf(rig, await cockpitSid(rig))).find((r) => /Ad-Hoc/i.test(r.title ?? '')), 'the ad-hoc row', 90000, 1000);
    f.check(adhoc?.group === 'running', 'the person\'s own chat is J.O.B.S work: an Ad-Hoc row in Running (fixes 7, 17)', JSON.stringify(adhoc));
    const r = await selectAndRead(rig, /Ad-hoc/i);
    f.check(headLabels(r.buttons).join('|') === 'Open in chat|Promote to a ticket|Discard', 'the header has Open in chat, Promote to a ticket and Discard (fix 66)', headLabels(r.buttons).join('|'));
    const blue = r.buttons.filter((b) => /Promote|Discard/.test(b.label)).every((b) => /primary/.test(b.cls));
    f.check(blue, 'Promote to a ticket and Discard are blue (primary) buttons (fix 66)', JSON.stringify(r.buttons.filter((b) => /Promote|Discard/.test(b.label)).map((b) => b.cls)));
    await shotTo(f, rig, screensDir, 'v15-adhoc.png', 'ad-hoc work');
    const gone = await pressUntil(rig, 'adhoc-close', async () => !(await rowsOf(rig, await cockpitSid(rig))).some((x) => /Ad-Hoc/i.test(x.title ?? '') && x.group === 'running'), { tries: 3, settle: 10000 });
    f.check(gone, 'Discard takes the ad-hoc work off Running (fix 19)');
  });

  // ------------------------------------------------------------------------------------------------------------ V16
  await report.feature('V16', 'The queue\'s scrollbar never covers the rows; one top-bar row; the hover float holds (fixes 15, 53, 54, 63)', async (f) => {
    await rig.bridge('workbench.action.closeAuxiliaryBar').catch(() => {});
    await rig.bridge('workbench.action.closePanel').catch(() => {});
    await openCockpit(rig, { clean: false });
    const sid = await cockpitSid(rig);
    const m = await rig.eval(sid, "(() => { const l = document.querySelector('.list'); const cs = getComputedStyle(l); return { gutter: cs.scrollbarGutter, overflowY: cs.overflowY, over: l.scrollHeight > l.clientHeight, reserved: l.offsetWidth - l.clientWidth }; })()");
    f.check(/stable/.test(m.gutter) && m.overflowY === 'auto', 'the queue reserves its scrollbar gutter (scrollbar-gutter: stable)', JSON.stringify(m));
    if (m.over) f.check(m.reserved >= 8, 'with the rows overflowing, the 8 px scrollbar sits in its own gutter, not over the pills (fix 63)', JSON.stringify(m));
    else f.ev(`the queue does not overflow at this height (${JSON.stringify(m)}): the reserved-width check needs overflow`);
    const tops = await rig.eval(sid, "(() => { const sel = ['.segmode', '#cmd', '[data-act=\"bell\"]', '[data-act=\"stop\"], [data-act=\"resume\"]', '.cog']; return sel.map((s) => { const e = document.querySelector(s); return e ? Math.round(e.getBoundingClientRect().top) : null; }); })()");
    f.check(tops.every((t) => t !== null) && Math.max(...tops) - Math.min(...tops) <= 6, 'the top bar is ONE row: mode, command box, bell, Stop all and the cog share a line (fix 54)', JSON.stringify(tops));
    f.check(await rig.eval(sid, "!/Mode \\?/.test(document.querySelector('.segmode').innerText) && /Dev/.test(document.querySelector('.segmode').innerText)"), 'the Dev / PO toggle shows (not "Mode ?") (fix 53)');
    f.step('the hover float holds while the pointer moves inside a row (fix 15); since 2.5.2 a row whose text all fits shows no float, so the row is one whose text is cut');
    const cutRow = String.raw`(() => { const e = [...document.querySelectorAll('.list .row')].find((x) => [...x.querySelectorAll('.k, .t, .m')].some((p) => p.clientWidth > 0 && p.scrollWidth > p.clientWidth + 1)); return e ? (e.querySelector('.k') || e).textContent.trim() : null; })()`;
    let cut = await rig.eval(sid, cutRow);
    if (!cut) {
      // the window is wide enough for every row: narrow it (above the 760 px where the float is off) until a row's text is cut
      setWindowBox(rig, { x: 10, y: 10, w: 1000, h: 1000 });
      await sleep(2500);
      sid = await cockpitSid(rig);
      cut = await waitFor(async () => rig.eval(await cockpitSid(rig), cutRow), 'a queue row whose text is cut', 20000, 500).catch(() => null);
      sid = await cockpitSid(rig);
    }
    f.check(!!cut, 'a queue row whose text is cut exists to hover (the float shows the whole row)', String(cut));
    const re = new RegExp(String(cut ?? 'ABC-203').replace(/[^A-Za-z0-9-]/g, '.'));
    await hoverText(rig, sid, '.list .row', re);
    await waitFor(async () => rig.eval(await cockpitSid(rig), "!!document.querySelector('.rowfloat')"), 'the float to show over the cut row', 8000, 200).catch(() => undefined);
    const off = await rig.frameBox(sid);
    const box = await rig.eval(sid, "(() => { const e = document.querySelector('.rowfloat'); const r = e.getBoundingClientRect(); return { x: r.x, y: r.y + r.height / 2, w: r.width }; })()");
    for (const dx of [20, box.w * 0.45, 60, box.w * 0.7, 30]) {
      await rig.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x + off.x + dx, y: box.y + off.y, button: 'none', buttons: 0 }, rig.wb);
      await sleep(90);
    }
    await sleep(500);
    f.check(await rig.eval(sid, "!!document.querySelector('.rowfloat')"), 'after several small moves inside the row the float is still there');
  });

  // ------------------------------------------------------------------------------------------------------------ V17
  await report.feature('V17', 'The Mode toggle is read again after the sidecar restarts (fix 53)', async (f) => {
    const sid = await cockpitSid(rig);
    const before = await rig.eval(sid, "document.querySelector('.segmode').innerText.replace(/\\s+/g, ' ')");
    f.check(/Dev/.test(before) && /PO/.test(before), 'the toggle shows Dev / PO', before);
    // Stop THIS window's sidecar only (its executable path is inside this run's throwaway profile), then let the extension start another.
    const root = w.root.replace(/'/g, "''");
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='jobs-core.exe'\" | Where-Object { $_.ExecutablePath -like '" + root + "*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_.ProcessId }";
    const { spawnSync } = await import('node:child_process');
    const k = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
    f.ev(`sidecar processes stopped: ${(k.stdout || '').trim() || 'none found'}`);
    if (!(k.stdout || '').trim()) f.skip('no sidecar process of this window was found to stop (the rig runs the sidecar from another path on this machine)');
    await sleep(3000);
    const back = await waitFor(async () => {
      const s = await cockpitSid(rig);
      return rig.eval(s, "!!document.querySelector('.lamp.up') && /Dev/.test(document.querySelector('.segmode').innerText) && !/Mode \\?/.test(document.querySelector('.segmode').innerText)");
    }, 'the sidecar to come back with the mode read', 120000, 2000).catch(() => false);
    f.check(back, 'after the sidecar restarted the toggle shows Dev / PO again (not "Mode ?")', await rig.eval(await cockpitSid(rig), "document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160)").catch(() => ''));
  });
}
