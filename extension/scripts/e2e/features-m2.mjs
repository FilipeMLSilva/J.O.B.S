// M2: Home, every command of the CATALOGUE, Settings, the Inbox board and PR feed, a toast with a quick action, the bell history,
// the PRs Viewer, the Ticket Viewer, backlog refine-first.
import { sleep, waitFor, journalLines } from './rig.mjs';
import { cleanLayout, typeInto } from './ui.mjs';
import { catalogue, homeCards, showHome, HOME_PRED } from './cards.mjs';
import { cockpitSid, rowOf, openCockpit } from './cockpit-ui.mjs';
import * as W from './worlds.mjs';
import { runM2b } from './features-m2b.mjs';
import { runM2c, runCommandMatrix } from './features-m2c.mjs';

const ghCalls = (w, re) => journalLines(w.journal).filter((e) => e.who === 'gh' && re.test((e.argv ?? []).join(' ')));
const mcpTools = (w, name) => journalLines(w.journal).filter((e) => e.who === 'mcp' && e.tool === name);

export async function runM2(ctx) {
  const { rig, w, report } = ctx;
  W.setModel(w, W.MODEL_BASE);
  // J.O.B.S raises no VS Code notification by default (its bell and tray carry them); the toast features (F07, F11) run with the three switches a person would turn on
  // to get toasts back: VS Code notifications on, updates not tray-only, no hold while the cockpit is focused (the defaults are asserted in F08).
  for (const [key, value] of [['jobs.notify.vscodeNotifications', true], ['jobs.notify.updatesTrayOnly', false], ['jobs.notify.holdWhileFocused', false]]) await rig.bridge('__setConfig', [], { section: '', key, value }).catch(() => undefined);

  // ------------------------------------------------------------------------------------------ F03 the commands (Home was removed in 2.2.0)
  await report.feature('F03', 'The commands: every CATALOGUE command a person can run is contributed and registered; Home is gone (2.2.0); the cockpit carries the top bar', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    const sid = await showHome(ctx);
    const cards = await homeCards(ctx);
    const cat = catalogue();
    f.check(cat.length >= 60, 'the CATALOGUE lists every contributed command', `${cat.length} commands`);
    const missing = cat.filter((c) => !cards.some((x) => x.id === c.id && !x.disabled));
    f.check(missing.length === 0, 'every CATALOGUE command is contributed in package.json and registered in the window', missing.map((m) => m.id).join(', '));
    // Home was removed by decision; `jobs.openHome` stays as a way in that opens the cockpit ("Open Home (the cockpit)"), and no Home page exists
    await cleanLayout(rig, { keepSidebar: false });
    await rig.bridge('jobs.openHome').catch(() => {});
    const cockpit = await rig.findWebview("document.querySelector('.segmode') && document.querySelector('.list')", 30000).catch(() => undefined);
    f.check(!!cockpit && (await rig.eval(cockpit, "!document.querySelector('#home')")), 'Open Home opens the cockpit and there is no Home page (no #home)', String(!!cockpit));
    const blank = cards.filter((c) => !c.title.trim());
    f.check(blank.length === 0, 'every contributed command has a title', blank.map((b) => b.id).join(', '));
    const bar = await rig.eval(cockpit, "({ mode: (document.querySelector('.segmode') || {}).innerText, cmd: !!document.querySelector('#cmd'), bell: !!document.querySelector('[data-act=bell]'), stop: !!document.querySelector('[data-act=stop]'), cog: !!document.querySelector('.cog'), sidecar: !!document.querySelector('.lamp') })");
    f.check(/Dev/.test(bar.mode ?? '') && /PO/.test(bar.mode ?? '') && bar.cmd && bar.bell && bar.stop && bar.cog && bar.sidecar, 'the cockpit top bar holds what Home\'s strip held: the Dev / PO mode, the command box, the bell, Stop all, the cog and the sidecar lamp', JSON.stringify(bar));
    const po = cards.find((c) => c.id === 'jobs.createStory');
    f.check(!!po && !po.disabled, 'PO commands (Create a story) are registered in Dev mode too: running one switches or says why (asserted in F04)', JSON.stringify(po));
    await f.shot(rig, 'm2-01-cockpit-dark.png', 'the cockpit, where Home was');
  });

  // ------------------------------------------------------------------------------------------ F05 Settings
  await report.feature('F05', 'Settings: every setting on one page, change one and put it back', async (f) => {
    await cleanLayout(rig);
    await rig.runId('jobs.openSettings');
    const sid = await rig.findWebview("document.querySelector('.setting')", 30000);
    const n = await rig.eval(sid, "document.querySelectorAll('.setting').length");
    f.check(n >= 25, 'the Settings page lists the settings that stay on it, each with a plain explanation', `${n} settings`);
    const keys = await rig.eval(sid, "[...document.querySelectorAll('.setting')].map((s) => s.dataset.key)");
    // /M3: the autonomy switches and the model picks moved to the Agents page, the expose keys to Mechanism; Settings keeps notifications, Jira, budget, cockpit...
    f.ev(`settings keys: ${keys.join(', ')}`);
    console.log('[m2] settings keys', JSON.stringify(keys.filter((k) => /notify|autonom|expose|models/.test(k))));
    const strays = keys.filter((k) => /^jobs\.autonomous\.skip/.test(k) || k === 'jobs.expose.enabled' || k === 'jobs.models.development');
    f.check(keys.includes('jobs.notify.toastNeedsYou') && strays.length === 0, 'Settings holds the notification settings (2.2.0: jobs.notify.toastNeedsYou replaced the master toast switch) and no longer the autonomy, expose or model keys (they moved)', strays.join(', ') || keys.slice(0, 4).join(', '));
    const buttons = await rig.eval(sid, "[...document.querySelectorAll('button')].map((b) => b.textContent.trim())");
    console.log('[m2] settings buttons', JSON.stringify(buttons.slice(0, 40)));
    f.check(buttons.some((b) => /Setup/i.test(b)) || (await rig.eval(sid, "/Setup and Mechanism/.test(document.body.innerText)")), 'the page leads on to Setup and Mechanism', buttons.slice(0, 8).join(' | '));
    f.step('the moved keys are on their own pages: Agents (autonomy, models), Mechanism (expose)');
    await rig.runId('jobs.openAgents');
    const sa = await rig.findWebview("document.querySelector('#autonomy .setting')", 30000);
    const ak = await rig.eval(sa, "[...document.querySelectorAll('.setting')].map((s) => s.dataset.key)");
    f.check(ak.some((k) => /^jobs\.autonomous\.skip/.test(k)), 'the Agents page holds the autonomy switches', ak.filter((k) => /autonomous/.test(k)).join(', '));
    await rig.runId('jobs.openMechanism');
    const sm = await rig.findWebview("document.querySelector('.setting[data-key^=\"jobs.expose\"]')", 30000);
    const mk = await rig.eval(sm, "[...document.querySelectorAll('.setting')].map((s) => s.dataset.key)");
    f.check(mk.includes('jobs.expose.enabled') || mk.some((k) => /^jobs\.expose/.test(k)), 'the Mechanism page holds the expose settings', mk.filter((k) => /expose/.test(k)).join(', '));
    await rig.runId('jobs.openSettings');
    const sid2 = await rig.findWebview("document.querySelector('.setting[data-key=\"jobs.notify.toastNeedsYou\"]')", 30000);
    f.step('turn "toast a Needs you item" off and on again');
    const sel = '.setting[data-key="jobs.notify.toastNeedsYou"] .pg-tgl';
    const before = (await rig.bridge('__config', [], { section: 'jobs', key: 'notify.toastNeedsYou' })).value;
    await rig.clickIn(sid2, sel);
    await waitFor(async () => (await rig.bridge('__config', [], { section: 'jobs', key: 'notify.toastNeedsYou' })).value !== before, 'the setting to change in VS Code', 15000, 400);
    f.check(true, 'unticking the box changes jobs.notify.toastNeedsYou in VS Code', `${before} -> ${!before}`);
    await rig.clickIn(sid2, sel);
    await waitFor(async () => (await rig.bridge('__config', [], { section: 'jobs', key: 'notify.toastNeedsYou' })).value === before, 'the setting to be put back', 15000, 400);
    f.check(true, 'and ticking it again puts it back');
    await f.shot(rig, 'm2-03-settings-dark.png', 'Settings');
  });

  // ------------------------------------------------------------------------------------------ F06 Inbox
  await report.feature('F06', 'Inbox (the cockpit, its tray): the Jira board and the PR feed, polling the stand-ins', async (f) => {
    W.setViewerWorld(w, { requested12: false });
    W.setFeed(w, [W.feedFrame(0, [{ number: 12, reason: 'author', updated_at: '2026-10-12T08:00:00Z' }])]);
    const polls0 = ghCalls(w, /api .*notifications/).length;
    f.step('Refresh inbox now: one poll against the gh and Jira stand-ins');
    await cleanLayout(rig);
    await rig.runId('jobs.refreshInbox');
    await waitFor(() => ghCalls(w, /api .*notifications/).length > polls0, 'a notifications poll in the stand-in journal', 40000, 500);
    f.check(true, 'the gh stand-in journal shows the notifications poll', `${ghCalls(w, /api .*notifications/).length - polls0} call(s)`);
    f.step('open the inbox: since 2.2.0 it is the cockpit (its queue and its tray)');
    await rig.runId('jobs.openInbox');
    const sid = await rig.findWebview("document.querySelector('.segmode') && document.querySelector('.list')", 30000);
    const text = await waitFor(async () => {
      const t = await rig.eval(await cockpitSid(rig), "document.querySelector('.queue, .list') ? document.body.innerText.replace(/\s+/g, ' ') : ''");
      return /ABC-110/.test(t) ? t : null;
    }, 'the Jira board in the cockpit queue', 60000, 800).catch(async () => rig.text(sid));
    f.check(/ABC-110/.test(text) && /Trim the cache/.test(text), 'the cockpit queue shows the Jira board from the stand-in connector', text.slice(0, 260));
    f.check(/#12/.test(text) && /Add a rate limiter/.test(text), 'the cockpit queue lists the pull request from the gh stand-in', '');
    f.check(!/Could not (fetch|read)/.test(text), 'no connection error is shown', (/Could not[^.]*\./.exec(text) ?? [''])[0]);
    f.check(mcpTools(w, 'jira_search').length > 0 || journalLines(w.journal).some((e) => e.event === 'board' || e.who === 'jira-rest'), 'the Atlassian stand-in journal shows the board search');
    await f.shot(rig, 'm2-04-inbox-dark.png', 'the inbox, in the cockpit');
  });

  // ------------------------------------------------------------------------------------------ F07 toast + quick action
  await report.feature('F07', 'Toast with a quick action: Dispatch Review, then the follow-up toast', async (f) => {
    await cleanLayout(rig);
    W.setFeed(w, [W.feedFrame(0, [{ number: 12, reason: 'author', updated_at: '2026-10-12T08:00:00Z' }]), W.feedFrame(1, [{ number: 12, reason: 'review_requested', updated_at: '2026-10-12T09:00:00Z' }])]);
    W.setViewerWorld(w, { requested12: true });
    // Dispatch Review is the in-depth review (2.4.3+): it reads the CHECKED-OUT head (the origin serves refs/pull/12/head like GitHub) and its read-only session ends on jobs_submit,
    // which the scripted model calls on its first turn (the companion answers `toolCall` entries).
    try { (await import('node:child_process')).execFileSync('git', ['-C', w.api.origin, 'update-ref', 'refs/pull/12/head', w.api.baseSha], { env: { ...process.env, ...w.gitEnv }, stdio: 'ignore' }); } catch { /* the review says why it stopped */ }
    W.setModel(w, [{ match: 'You are the in-depth reviewer of a pull request', toolCall: { name: 'jobs_submit', input: { criteria: [], findings: [], intent: { match: 'yes', summary: 'Adds a per-client limiter with a time window.' }, edgeCases: [] } }, label: 'in-depth review: submit' }, ...W.MODEL_BASE]);
    const t0 = Date.now();
    f.step('a review is requested on PR 12; refresh the inbox');
    await rig.runId('jobs.refreshInbox');
    await waitFor(async () => (await rig.seen('toasts', t0)).some((t) => /asked you to review #12/.test(t.msg)), 'the review-request toast', 40000, 400);
    const toast = (await rig.seen('toasts', t0)).find((t) => /asked you to review #12/.test(t.msg));
    f.check(true, 'a small toast appears, not a modal', toast.msg);
    f.check(toast.buttons.includes('Dispatch Review') && toast.buttons.includes('Open'), 'the toast carries the quick actions Dispatch Review and Open', toast.buttons.join(', '));
    f.check(!(await rig.dialogState()), 'no modal dialog is open while the toast shows');
    await f.shot(rig, 'm2-05-toast-dark.png', 'the review-request toast with its quick actions');
    f.step('press Dispatch Review');
    const t1 = Date.now();
    await rig.clickToastButton(/asked you to review #12/, /^Dispatch Review$/);
    await sleep(800);
    const still = (await rig.toastsNow()).some((t) => /asked you to review #12/.test(t.msg));
    f.check(!still, 'the toast goes away at once');
    // +: Dispatch Review starts the ticket's in-depth review in the BACKGROUND; its verdict is drafted into the Verdict card (the row says Review ready). The follow-up toast
    // must never call a review that was started and finished "did not finish" (the 2026-10 bug 16 class: a success status read as a failure).
    await openCockpit(rig, { clean: false });
    await waitFor(async () => /Review ready/.test((await rowOf(rig, /#12/))?.pill ?? ''), 'the row of PR 12 to say Review ready (the verdict is drafted)', 120000, 1000);
    f.check(true, 'the in-depth review ran in the background and left its draft in the Verdict card (the row says Review ready)');
    await waitFor(async () => (await rig.seen('toasts', t1)).some((t) => /Review draft ready for ABC-101/.test(t.msg)), 'the review own completion notice', 30000, 500);
    f.check(true, 'when the background review finishes, its own notice says the draft is ready ("Review draft ready for ABC-101")');
    const bad = (await rig.seen('toasts', t1)).filter((t) => /did not finish/i.test(t.msg));
    f.check(bad.length === 0, 'no follow-up toast says the review "did not finish" (it started in the background and finished: the draft is ready)', bad.map((t) => t.msg).join(' | ').slice(0, 300));
    const posts = ghCalls(w, /pr review/).length;
    f.check(posts === 0, 'nothing was posted to GitHub (no gh pr review call)', `${posts} post(s)`);
    const modelAsks = journalLines(w.modelJournal).filter((e) => e.who === 'model' && /in-depth reviewer of a pull request/i.test(e.promptHead ?? ''));
    f.check(modelAsks.length >= 1, 'the review draft was written by the (fake) model', modelAsks.map((m) => `${m.model}`).join(', '));
    await f.shot(rig, 'm2-06-toast-followup-dark.png', 'the follow-up toast');
  });

  // ------------------------------------------------------------------------------------------ F08 bell
  await report.feature('F08', 'Notifications (the cockpit): entries by day, open one, Clear read, Clear all; the toast defaults are tray-only', async (f) => {
    await cleanLayout(rig);
    await rig.runId('jobs.notifications.open');
    const SHELL = "document.querySelector('.nhead') || document.querySelector('.nempty')";
    const sid = await rig.findWebview(SHELL, 30000);
    const entries = await rig.eval(sid, String.raw`[...document.querySelectorAll('.nr')].map((e) => ({ id: e.dataset.entry, key: (e.querySelector('.k') || {}).textContent || '', what: (e.querySelector('.wh') || {}).textContent || '', sub: (e.querySelector('.sub') || {}).textContent || '' }))`);
    f.check(entries.length >= 1, 'the Notifications view lists the entries of this session (grouped by day)', entries.map((e) => `${e.key}: ${e.what}`.slice(0, 50)).join(' | '));
    // Since 2.5.6 a finished background review adds its own entry ("Review draft ready for ABC-101"); the entry whose click is asserted below is the review REQUEST, which names the pull request.
    const review = entries.find((e) => /review/i.test(e.what + e.sub) && /#12/.test(e.key + e.sub + e.what));
    f.check(!!review, 'the review-request entry names the pull request (#12)', JSON.stringify(review));
    f.check(entries.some((e) => /Review draft ready for ABC-101/.test(e.what)), 'and the finished background review has its own entry: "Review draft ready for ABC-101" (2.5.6)', entries.map((e) => e.what.slice(0, 40)).join(' | '));
    f.check(await rig.eval(sid, "!!document.querySelector('#nsearch') && [...document.querySelectorAll('.fchip')].length >= 2"), 'the view has its search box and its tone chips', '');
    f.check(await rig.eval(sid, "!document.querySelector('[data-clear]')"), 'there is no per-entry Clear button any more: Clear is a menu (Clear read, Clear all)', '');
    await f.shot(rig, 'm2-07-notifications-dark.png', 'the Notifications view');
    f.step('select the review entry: its item opens in the focus pane (what the toast did)');
    await rig.clickIn(sid, `.nr[data-entry="${review.id}"]`);
    await waitFor(async () => rig.eval(await cockpitSid(rig), "/#12|rate limiter/i.test((document.querySelector('#focus') || document.body).innerText)"), 'the pull request in the focus pane', 20000, 500);
    f.check(true, 'selecting the entry opens its pull request in the focus pane');
    f.step('Clear read, then Clear all');
    const sid2 = await cockpitSid(rig);
    const c0 = await rig.eval(sid2, "document.querySelectorAll('.nr').length");
    await rig.eval(sid2, "document.querySelector('.clr summary').click(); true");
    await sleep(300);
    await rig.eval(sid2, "document.querySelector('[data-act=n-clear-read]').click(); true");
    await sleep(1000);
    const c1 = await rig.eval(await cockpitSid(rig), "document.querySelectorAll('.nr').length");
    f.check(c1 <= c0, 'Clear read removes the entries that were read (never adds)', `${c0} -> ${c1}`);
    await rig.eval(await cockpitSid(rig), "document.querySelector('.clr summary').click(); true");
    await sleep(300);
    await rig.eval(await cockpitSid(rig), "document.querySelector('[data-act=n-clear-all]').click(); true");
    await sleep(1200);
    const empty = await rig.eval(await cockpitSid(rig), "document.body.innerText.replace(/\s+/g, ' ')");
    f.check(/Nothing yet/.test(empty) && await rig.eval(await cockpitSid(rig), "document.querySelectorAll('.nr').length === 0"), 'Clear all leaves the empty-state ("Nothing yet")', empty.slice(0, 160));
    // the product defaults (package.json): no VS Code notification, updates tray-only, held while the cockpit is focused; this suite turned them on for F07 and F11
    const cfg = Object.assign({}, ...[].concat(ctx.pkg.contributes.configuration).map((c) => c.properties ?? {}));
    f.check(cfg['jobs.notify.vscodeNotifications']?.default === false && cfg['jobs.notify.updatesTrayOnly']?.default === true && cfg['jobs.notify.holdWhileFocused']?.default === true, '2.2.0 defaults: VS Code notifications off, updates tray-only, toasts held while the cockpit is focused (bell and tray carry everything)', JSON.stringify([cfg['jobs.notify.vscodeNotifications']?.default, cfg['jobs.notify.updatesTrayOnly']?.default, cfg['jobs.notify.holdWhileFocused']?.default]));
  });
  await runM2b(ctx);
  await runM2c(ctx);
  await runCommandMatrix(ctx);
}
