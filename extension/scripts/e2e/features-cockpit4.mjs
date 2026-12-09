// X04 of the 2.0.0 cockpit E2E: chat switching from a row click (T11 and the focus-in-place fix).
import path from 'node:path';
import { sleep, waitFor } from './rig.mjs';
import { openCockpit, cockpitSid, selectRowDom, allTabs, rowsOf, clickUntil } from './cockpit-ui.mjs';

const shotTo = (f, rig, dir, name, label) => f.shot(rig, path.join(dir, name), label);

export async function runCockpit4(ctx, { screensDir = 'screens' } = {}) {
  const { rig, report } = ctx;
  await report.feature('X04', 'A row click shows, a button acts (fix 11); with openOnClick on a click switches to its chat in place (never moves columns), a fast double click creates one', async (f) => {
    await rig.bridge('workbench.action.closeAllEditors').catch(() => {});
    await rig.bridge('workbench.action.chat.newChat').catch(() => {});
    await sleep(1200);
    const sid0 = await openCockpit(rig);
    await waitFor(async () => { const r = await rowsOf(rig, await cockpitSid(rig)); return ['#12', 'ABC-105', 'ABC-110'].every((k) => r.some((x) => (x.key ?? '').includes(k))) ? true : null; }, 'the rows of PR #12, ABC-105 and ABC-110', 90000, 1000);
    void sid0;
    const chats = async () => (await allTabs(rig)).filter((t) => t.chat);
    const cockpitCol = async () => (await allTabs(rig)).find((t) => t.web && t.label === 'J.O.B.S')?.col;
    const desc = (list) => JSON.stringify(list.map((t) => `${t.label}@${t.col}${t.active ? '*' : ''}`));
    const viewText = () => rig.wbEval("[...document.querySelectorAll('.interactive-session, .chat-widget')].map((e) => e.innerText).join(' ')");
    // The witness that a chat was made (and that none was made twice): the product's own line "[jobs-handoff] dedicated chat created and opened for <role> KEY"
    // (one per chat made); "... chat opened for ..." is a reuse. The Agent Sessions list is too slow and unsteady to count with.
    const made = (key) => rig.extLines(new RegExp('dedicated chat created and opened for [^ ]+ ' + key + ' ')).length;
    const reused = (key) => rig.extLines(new RegExp('dedicated chat opened for [^ ]+ ' + key + ' ')).length;
    const madeBy = async (key, want = 1, ms = 60000) => {
      await waitFor(() => (made(key) >= want ? true : null), `a chat to be made for ${key}`, ms, 500).catch(() => undefined);
      await sleep(5000); // long enough for a duplicate to show
      return made(key);
    };
    f.check((await chats()).length === 0, 'no chat editor is open before the first click', desc(await chats()));
    // Fix 11: a click shows, a button acts. A click on an item with no chat creates NO chat (jobs.autonomous.skip.openOnClick is an
    // autonomy switch and its default is off); the item's own "Open in chat" button creates it, once. The click-also-opens behaviour is
    // checked below with the switch on.
    f.step('fix 11: with the default settings a click on an item with no chat only shows it; its "Open in chat" button creates the chat, once');
    await selectRowDom(rig, /#12/);
    await sleep(6000);
    f.check((await chats()).length === 0, 'a click on an item with no chat creates no chat editor (openOnClick is off by default)', desc(await chats()));
    f.check(made('ABC-101') === 0, 'no chat was made for PR #12 (ABC-101) by a plain click', `chats made: ${made('ABC-101')}`);
    const sidA = await cockpitSid(rig);
    const hasBtn = await waitFor(() => rig.eval(sidA, "!!document.querySelector('[data-act=\"chat-open\"]')"), 'the Open in chat button', 15000, 400).catch(() => false);
    f.check(hasBtn, 'the focus offers the "Open in chat" button for the item', hasBtn ? '' : await rig.eval(sidA, "JSON.stringify({ focus: (document.querySelector('#focus') || {}).innerText, acts: [...document.querySelectorAll('[data-act]')].map((e) => e.dataset.act).slice(0, 40) })").catch((e) => String(e)));
    // A real click (the first click into a webview that changed layout is sometimes swallowed: retry; the button is idempotent, it never makes a second chat).
    await clickUntil(() => rig.clickIn(sidA, '[data-act="chat-open"]'), async () => made('ABC-101') > 0, { tries: 3, settle: 20000 });
    f.check((await madeBy('ABC-101')) === 1, 'the button made exactly one chat for PR #12 (ABC-101)', `chats made: ${made('ABC-101')}`);
    await shotTo(f, rig, screensDir, 'x04-first-chat-created.png', 'the Review chat created by the button');
    await rig.eval(await cockpitSid(rig), "(() => { const b = document.querySelector('[data-act=\"chat-open\"]'); b.click(); b.click(); return true; })()");
    await sleep(8000);
    f.check(made('ABC-101') === 1, 'two quick presses of the button still leave ONE chat made (the second only opens it)', `chats made: ${made('ABC-101')}, reused: ${reused('ABC-101')}`);

    // From here the person has turned the switch on (Settings > Autonomous: "a click also opens the chat").
    // (A switch written by hand is asked about once, in the accountable warning; the person accepts it.)
    rig.addRule(/Turn on autonomous mode/i, /I am accountable/i, { once: true });
    rig.writeSettings({ 'jobs.autonomous.skip.openOnClick': true });
    await waitFor(() => (rig.extLines(/openOnClick|autonomy/i).length >= 0 && rig.dialogLog?.some((d) => /Turn on autonomous mode/i.test(d.message) && /accountable/i.test(String(d.answered))) ? true : null), 'the accountable warning to be accepted', 20000, 500);
    await sleep(2500);
    f.step('T11 a (openOnClick on): a click on an item with no chat creates its chat, once');
    await selectRowDom(rig, /ABC-105/);
    f.check((await madeBy('ABC-105')) === 1, 'a click made exactly one chat for ABC-105', `chats made: ${made('ABC-105')}`);
    f.step('T11 b (openOnClick on): a fast double click on another item creates ONE chat');
    const sid = await cockpitSid(rig);
    await rig.eval(sid, "(() => { const r = [...document.querySelectorAll('.list .row')].find((x) => /ABC-110/.test(x.textContent)); r.click(); r.click(); return true; })()");
    f.check((await madeBy('ABC-110')) === 1, 'a fast double click made exactly one chat for ABC-110', `chats made: ${made('ABC-110')}`);
    f.step('a second click on an item that has its chat does not create another');
    const r0 = reused('ABC-105');
    await selectRowDom(rig, /ABC-105/);
    await sleep(8000);
    f.check(made('ABC-105') === 1, 'clicking ABC-105 again made no second chat', `chats made: ${made('ABC-105')}`);
    f.check(reused('ABC-105') > r0, 'it opened the chat it already had', `reuse lines ${r0} -> ${reused('ABC-105')}`);
    await shotTo(f, rig, screensDir, 'x04-chats.png', 'three chats created, none duplicated');
  });

  // Fixes 10, 14, 29: a chat is switched to where it is (focused in place), never moved to a new column and never duplicated. J.O.B.S records each chat's session
  // from VS Code's own session list ("[jobs-chats] <title>: recorded from VS Code's sessions"), so the three chats X04 made can be switched between.
  await report.feature('X04b', 'A chat is focused in place, never moved or duplicated (fixes 10, 14, 29)', async (f) => {
    await openCockpit(rig);
    const chats = async () => (await allTabs(rig)).filter((t) => t.chat);
    const cockpitCol = async () => (await allTabs(rig)).find((t) => t.web && t.label === 'J.O.B.S')?.col;
    const desc = (list) => JSON.stringify(list.map((t) => `${t.label}@${t.col}${t.active ? '*' : ''}`));
    const recorded = rig.extLines(/\[jobs-chats\] .*recorded/);
    f.ev(`recorded lines: ${JSON.stringify(recorded.map((l) => l.replace(/^.*\[jobs-chats\] /, '')))}`);
    // A chat can only be switched to once J.O.B.S has its session Uri (recorded from VS Code's session list, or when the agent calls the handoff tool, which needs a real
    // Copilot turn). On the signed-out rig only some chats get recorded (probed 2026-10-26, VS Code 1.143.1), so this feature runs where all three did and says so where not.
    const unrecorded = ['Review - ABC-101', 'Dev - ABC-105', 'Dev - ABC-110'].filter((t) => !recorded.some((l) => l.includes(t)));
    if (unrecorded.length) f.skip(`the session of ${unrecorded.join(', ')} was not recorded (the rig is signed out: no real Copilot turn calls the handoff tool); manual only: HUMAN-CHECKLIST section 38; unit tests chats/switch.test.ts`);
    f.step('the first click on an item whose chat sits in the Chat view brings it up BESIDE the cockpit, once');
    await selectRowDom(rig, /ABC-105/);
    await waitFor(async () => ((await chats()).some((t) => /ABC-105/.test(t.label)) ? true : null), 'the chat of ABC-105 as an editor', 40000, 800).catch(() => undefined);
    await sleep(1500);
    const first = await chats();
    f.check(first.filter((t) => /ABC-105/.test(t.label)).length === 1, 'the switch brought ABC-105 up as ONE chat editor (no duplicate)', desc(first));
    await selectRowDom(rig, /ABC-110/);
    await waitFor(async () => ((await chats()).some((t) => /ABC-110/.test(t.label)) ? true : null), 'the chat of ABC-110 as an editor', 40000, 800).catch(() => undefined);
    await sleep(1500);
    await selectRowDom(rig, /#12/);
    await waitFor(async () => ((await chats()).some((t) => /Review/.test(t.label)) ? true : null), 'the Review chat as an editor', 40000, 800).catch(() => undefined);
    await sleep(2000);
    const before = await chats();
    f.ev(`chat editors now: ${desc(before)}; cockpit column ${await cockpitCol()}`);
    f.check(before.length === 3, 'three chat editors, one per item', desc(before));
    await shotTo(f, rig, screensDir, 'x04b-three-chats.png', 'three chats beside the cockpit');

    f.step('click ABC-105 again: its chat is FOCUSED IN PLACE, not moved and not duplicated');
    await selectRowDom(rig, /ABC-105/);
    await sleep(4000);
    const after = await chats();
    const was = before.find((t) => /ABC-105/.test(t.label));
    const now = after.find((t) => /ABC-105/.test(t.label));
    f.ev(`before: ${desc(before)}; after: ${desc(after)}`);
    f.check(after.length === before.length, 'no extra chat tab (count unchanged)', `${before.length} -> ${after.length}`);
    f.check(!!was && !!now && was.col === now.col, 'the chat stayed in its column (not moved to a new group)', `col ${was?.col} -> ${now?.col}`);
    f.check(!!now && now.active, 'it is the active tab of its group', JSON.stringify(now));
    f.check(JSON.stringify(before.map((t) => t.label + t.col).sort()) === JSON.stringify(after.map((t) => t.label + t.col).sort()), 'no other chat changed column either', desc(after));
    await shotTo(f, rig, screensDir, 'x04b-focus-in-place.png', 'after the second click on ABC-105');
    f.step('then the PR row, then ABC-110');
    await selectRowDom(rig, /#12/);
    await sleep(3000);
    await selectRowDom(rig, /ABC-110/);
    await sleep(3000);
    const after2 = await chats();
    f.check(after2.length === 3 && JSON.stringify(after2.map((t) => t.label + t.col).sort()) === JSON.stringify(before.map((t) => t.label + t.col).sort()), 'three clicks later: still 3 chats, every one in its own column', desc(after2));
    const act = after2.find((t) => /ABC-110/.test(t.label));
    f.check(!!act && act.active, 'the last-clicked chat is the active tab of its group', desc(after2));
  });
}
