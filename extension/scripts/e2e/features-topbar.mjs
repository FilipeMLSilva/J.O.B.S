// T-E2E X10: the top bar in the real window: Dev/PO at once (no quick pick), the bell, the Autonomous chip, Stop all / Resume.
import path from 'node:path';
import { sleep, waitFor } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { openCockpit, clickUntil } from './cockpit-ui.mjs';

export async function runTopbar(ctx, { screensDir = 'screens' } = {}) {
  const { rig, report } = ctx;
  await report.feature('X10', 'Top bar: Dev/PO switch at once, bell, Autonomous chip, Stop all / Resume', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    const sid = await openCockpit(rig, { clean: false });
    await sleep(800);
    const mode = () => rig.eval(sid, "(document.querySelector('.segmode button.on') || {}).textContent || ''");
    const quick = () => rig.wbEval("!!document.querySelector('.quick-input-widget:not(.hidden) .quick-input-list') && getComputedStyle(document.querySelector('.quick-input-widget')).display !== 'none'");
    const m0 = (await mode()).trim();
    f.ev(`mode at start: ${m0}`);
    const other = /^dev$/i.test(m0) ? 'PO' : 'Dev';
    f.step(`click ${other}: the mode changes with one click and no quick pick`);
    await rig.clickIn(sid, `.segmode button[data-data="${other.toLowerCase()}"]`);
    const changed = await waitFor(async () => ((await mode()).trim().toLowerCase() === other.toLowerCase() ? true : null), 'mode change', 8000, 300).catch(() => false);
    f.check(changed, `the segment switched to ${other}`, await mode());
    f.check(!(await quick()), 'no quick pick opened');
    f.step('and back');
    await rig.clickIn(sid, `.segmode button[data-data="${m0.toLowerCase()}"]`);
    const back = await waitFor(async () => ((await mode()).trim().toLowerCase() === m0.toLowerCase() ? true : null), 'mode back', 8000, 300).catch(() => false);
    f.check(back, `the segment switched back to ${m0}`);
    f.step('bell');
    await rig.clickIn(sid, '.jobs-bell');
    await sleep(1500);
    await f.shot(rig, path.join(screensDir, 'x10-bell.png'), 'after the bell click');
    const tabsNow = () => rig.wbEval("[...document.querySelectorAll('.tabs-container .tab')].map((t) => t.getAttribute('aria-label') || t.textContent).join('|')");
    // The bell opens the TRAY, a popover under it inside the cockpit; the Notifications editor panel was cut (its command lands in the cockpit).
    const trayOpen = await waitFor(() => rig.eval(sid, "!!document.querySelector('#trayhost .tray')"), 'the tray', 8000, 250).catch(() => false);
    f.check(trayOpen, 'the bell opened the tray inside the cockpit (2.2.0)');
    f.check(!/J\.O\.B\.S Notifications/.test(await tabsNow()), 'no Notifications editor tab was opened (2.2.0 cut the panel)', await tabsNow());
    await rig.clickIn(sid, '[data-act="bell"]');
    f.check(await waitFor(() => rig.eval(sid, "!document.querySelector('#trayhost .tray')"), 'the tray to close', 8000, 250).catch(() => false), 'the bell again closes the tray (it toggles)');
    f.step('Autonomous chip opens the Agents page on its Autonomy section (the switches live there)');
    await rig.clickIn(sid, '[data-act="autonomous"]');
    await sleep(2500);
    const tabs = await tabsNow();
    const auto = await rig.findWebview("!!document.querySelector('#autonomy')", 15000).then((s) => rig.eval(s, "(() => { const c = document.getElementById('autonomy'), r = c.getBoundingClientRect(); return { seen: r.top < innerHeight && r.bottom > 0, switches: c.querySelectorAll('.setting').length }; })()")).catch(() => null);
    f.check(auto?.seen === true && auto.switches === 7, 'the seven switches are on screen', JSON.stringify(auto));
    await f.shot(rig, path.join(screensDir, 'x10-settings.png'), 'Settings on the skip switches');
    f.step('Stop all / Resume');
    await openCockpit(rig, { clean: false });
    const sid2 = await openCockpit(rig, { clean: false });
    const resumed = await clickUntil(() => rig.clickIn(sid2, '[data-act="stop"]'), () => rig.eval(sid2, "!!document.querySelector('[data-act=\"resume\"]')"), { tries: 3, settle: 8000 });
    f.check(resumed, 'Stop all turns into Resume', resumed ? '' : `top bar: ${await rig.eval(sid2, "(document.querySelector('.tb, header, #top') || document.body).innerText.replace(/\s+/g, ' ').slice(0, 200)").catch(() => '')}; control log: ${JSON.stringify(rig.extLines(/jobs-control|stopAll|kill/i).slice(-5))}; dialogs: ${JSON.stringify((rig.dialogLog ?? []).slice(-3))}`);
    await rig.clickIn(sid2, '[data-act="resume"]');
    const stopAgain = await waitFor(() => rig.eval(sid2, "!!document.querySelector('[data-act=\"stop\"]')"), 'Stop button', 10000, 400).catch(() => false);
    f.check(stopAgain, 'Resume turns back into Stop all');
  });
}
