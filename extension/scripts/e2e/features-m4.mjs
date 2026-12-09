// M4: a screenshot of every major panel in the dark and the light theme (placeholder data only), for the J.O.B.S artifact.
import { sleep, waitFor } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { pressCard, pressCardUntil, showHome } from './cards.mjs';
import { openCockpit, cockpitSid, selectRowDom } from './cockpit-ui.mjs';
import { openSheet } from './features-v210.mjs';
import * as W from './worlds.mjs';
import { TICKET_MODEL } from './features-m3.mjs';

const THEMES = { dark: 'Default Dark Modern', light: 'Default Light Modern' };
const MODEL = { vendor: 'copilot', id: 'claude-sonnet-5.5' };

export async function runM4(ctx) {
  const { rig, w, report } = ctx;
  W.setModel(w, [...TICKET_MODEL, { match: 'Which ticket did I just mention', answer: 'You just mentioned ABC-101.' }, { match: 'My ticket is ABC-101', answer: 'Noted: ABC-101 is the ticket you are working on.' }, ...W.MODEL_BASE]);
  W.setBoard(w, [...W.BOARD_BASE, ...W.EXTRA_TICKETS, W.BACKLOG_TICKET]);
  W.setViewerWorld(w, { requested12: true });

  for (const [theme, name] of Object.entries(THEMES)) {
    await report.feature(`F18-${theme}`, `Screenshots of every major panel, ${theme} theme`, async (f) => {
      rig.writeSettings({ 'workbench.colorTheme': name });
      await sleep(3000);
      const lum = await rig.wbEval("(() => { const m = /rgba?\\((\\d+),\\s*(\\d+),\\s*(\\d+)/.exec(getComputedStyle(document.querySelector('.monaco-workbench')).backgroundColor); return m ? (Number(m[1]) + Number(m[2]) + Number(m[3])) / 3 : -1; })()");
      f.check(theme === 'light' ? lum > 180 : lum >= 0 && lum < 80, `VS Code is on the ${theme} theme (workbench background brightness ${Math.round(lum)})`);
      const shot = (n, label) => f.shot(rig, `screens/${String(n).padStart(2, '0')}-${label}-${theme}.png`, label);

      // Home is gone; the cockpit is the one surface. Every panel below is the cockpit (its views) or a page the cockpit opens.
      f.step('the cockpit (where Home was), and its Configuration sheet');
      await cleanLayout(rig);
      await openCockpit(rig, { clean: false });
      await sleep(1500);
      await shot(1, 'cockpit');
      const sheet = await openSheet(rig);
      await sleep(800);
      await shot(2, 'cockpit-configuration-sheet');
      void sheet;

      f.step('Settings');
      await cleanLayout(rig);
      await rig.runId('jobs.openSettings');
      await rig.findWebview("document.querySelector('.setting')", 30000);
      await sleep(800);
      await shot(3, 'settings');

      f.step('the setup wizard');
      await cleanLayout(rig);
      await rig.runId('jobs.openWizard');
      await rig.findWebview("document.querySelector('[data-control=\"next\"], [data-control=\"manualMode\"]')", 40000);
      await sleep(1500);
      await shot(4, 'setup-wizard');

      f.step('the inbox: the cockpit with its tray open');
      await cleanLayout(rig);
      await rig.runId('jobs.openInbox');
      await waitFor(async () => /ABC-1/.test(await rig.eval(await cockpitSid(rig), "document.body.innerText")), 'the board', 40000, 800).catch(() => undefined);
      await shot(5, 'inbox-in-the-cockpit');

      f.step('the pull requests, PR 12 selected in the cockpit');
      await cleanLayout(rig);
      await rig.runId('jobs.openPrs');
      await openCockpit(rig, { clean: false });
      await selectRowDom(rig, /#12/).catch(() => undefined);
      await sleep(2500);
      await shot(6, 'prs-in-the-cockpit');

      f.step('the tickets, the backlog ticket ABC-205 selected in the cockpit');
      await cleanLayout(rig);
      await rig.runId('jobs.openTickets');
      await openCockpit(rig, { clean: false });
      await selectRowDom(rig, /ABC-205/).catch(() => undefined);
      await sleep(2500);
      await shot(7, 'ticket-in-the-cockpit');

      f.step('a toast with its quick actions, then the Notifications view');
      await cleanLayout(rig);
      // A baseline poll first, then the events (a pull request first seen raises nothing).
      W.setViewerWorld(w, { requested12: false });
      W.setFeed(w, [W.feedFrame(0, [{ number: 12, reason: 'author', updated_at: '2026-10-12T08:00:00Z' }])]);
      await rig.runId('jobs.refreshInbox');
      await sleep(6000);
      W.setViewerWorld(w, { requested12: true, head12: 'f2f2f2f2f2f2' });
      W.setFeed(w, [W.feedFrame(0, [{ number: 12, reason: 'author', updated_at: '2026-10-12T08:00:00Z' }]), W.feedFrame(1, [{ number: 12, reason: 'review_requested', updated_at: '2026-10-12T15:00:00Z' }]), W.feedFrame(2, [{ number: 12, reason: 'review_requested', updated_at: '2026-10-12T16:00:00Z' }])]);
      const t0 = Date.now();
      await rig.runId('jobs.refreshInbox');
      await waitFor(async () => (await rig.seen('toasts', t0)).length > 0 && (await rig.toastsNow()).length > 0, 'a toast', 60000, 500).catch(() => undefined);
      await sleep(400);
      await shot(8, 'toast-with-quick-actions');
      await rig.runId('jobs.notifications.open');
      await rig.findWebview("document.querySelector('.nhead') || document.querySelector('.nempty')", 30000);
      await sleep(800);
      await shot(9, 'notifications-view');

      f.step('the Mechanism page');
      await cleanLayout(rig);
      await rig.runId('jobs.openMechanism');
      await rig.findWebview("/Mechanism/i.test(document.body.innerText) && document.body.innerText.length > 300", 30000);
      await sleep(800);
      await shot(10, 'mechanism-page');

      f.step('an approval dialog (held open for the photograph)');
      await cleanLayout(rig, { keepSidebar: true });
      rig.approverPaused = true;
      await pressCard(ctx, 'jobs.autonomous.toggle', { settleMs: 2500 });
      await rig.waitDialog(/autonomous/i, 15000);
      await shot(11, 'autonomous-warning-dialog');
      rig.approverPaused = false;
      await waitFor(async () => !(await rig.dialogState()), 'the dialog to be declined', 15000, 300);

      f.step('the cockpit with the kill switch engaged (the top bar offers Resume)');
      await pressCardUntil(ctx, 'jobs.stopAll', async () => rig.eval(await showHome(ctx), "!!document.querySelector('[data-act=resume]')"), { settleMs: 2500 });
      await showHome(ctx);
      await sleep(800);
      await shot(12, 'cockpit-kill-switch-engaged');
      await sleep(2500);
      await pressCard(ctx, 'jobs.resume', { settleMs: 2500 });

      f.step('@jobs in the chat panel');
      await cleanLayout(rig, { keepSidebar: true });
      await rig.bridge('workbench.action.chat.open', [{ query: '@jobs /status', isPartialQuery: true, modelSelector: MODEL }]);
      await sleep(2500);
      await rig.enter();
      await waitFor(async () => /J\.O\.B\.S[\s\S]*(Mode|mode)/.test(await rig.wbEval("(document.querySelector('.interactive-session, .chat-widget') || { innerText: '' }).innerText")), 'the /status reply', 30000, 600).catch(() => undefined);
      await sleep(800);
      await shot(13, 'chat-jobs-status');
      await rig.bridge('workbench.action.closeAuxiliaryBar').catch(() => {});
    });
  }
  // leave the window in the theme the run started with
  rig.writeSettings({ 'workbench.colorTheme': THEMES.dark });
}
