// Publisher handover in a real window (the portfolio parts `v210h` and `v210k`), from HUMAN-CHECKLIST section 40 "Publisher handover" and
// src/handover/oldInstall.ts. The window is started the way an upgrading person's is: the previous install (J.O.B.S 2.0.1, `undefined_publisher.jobs`,
// an inert stand-in with the same id, fixtures/old-install-stub-2.0.1.vsix: the real 2.0.1 would activate beside the new one and fight it for the same commands) is INSTALLED beside the new one and its global storage folder holds the person's data.
//   part v210h: the new install's own storage is empty -> the old folder is COPIED in (never moved), once, with one message; the old install is
//               still installed -> ONE Needs-you row "Old install" offering to uninstall it; Uninstall the old one removes only the old extension
//   part v210k: the new install already has state -> it is left exactly as it is (copy into empty only), and the row is still raised
// The staging (the old folder, the ledger record) is done by `stageHandover` before the window opens.
import fs from 'node:fs';
import path from 'node:path';
import { sleep, waitFor } from './rig.mjs';
import { cleanLayout } from './ui.mjs';
import { openCockpit, cockpitSid, rowsOf, selectAndRead, pressUntil, waitRowKeys } from './cockpit-ui.mjs';

export const OLD_RECORD = { id: 'run-old-109', kind: 'run', title: 'Carried over from the old install', key: 'ABC-109', repo: 'acme/widget-api', chat: 'Dev - ABC-109', stage: 'Checks', status: 'waiting', gate: 'stopped', gateText: 'A run of the previous install, still waiting.', assignee: 'alice-dev' };

/** Lays the previous install's data down beside the new install's storage (before launch). `own`: also give the new install state of its own. */
export function stageHandover(w, { own = false } = {}) {
  const gs = path.join(w.data, 'User', 'globalStorage');
  const now = Date.now();
  const oldDir = path.join(gs, 'undefined_publisher.jobs');
  fs.mkdirSync(path.join(oldDir, 'takeovers'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'cockpit-work.json'), JSON.stringify({ version: 1, records: [{ ...OLD_RECORD, startedAt: now - 7_200_000, updatedAt: now - 3_600_000 }] }));
  fs.writeFileSync(path.join(oldDir, 'takeovers', 'ABC-105.json'), JSON.stringify({ key: 'ABC-105', by: 'alice-dev', at: now - 86_400_000 }));
  if (own) {
    const ownDir = path.join(gs, 'filipemlsilva.jobs');
    fs.mkdirSync(ownDir, { recursive: true });
    fs.writeFileSync(path.join(ownDir, 'cockpit-work.json'), JSON.stringify({ version: 1, records: [] }));
    fs.writeFileSync(path.join(ownDir, 'own-state.txt'), 'the new install already has state of its own');
  }
  return { oldDir, ownDir: path.join(gs, 'filipemlsilva.jobs') };
}

export async function runV210h(ctx, { screensDir = 'screens', kept = false } = {}) {
  const { rig, w, report } = ctx;
  const gs = path.join(w.data, 'User', 'globalStorage');
  const oldDir = path.join(gs, 'undefined_publisher.jobs');
  const ownDir = path.join(gs, 'filipemlsilva.jobs');
  /** What the J.O.B.S bell holds: every line of every entry of its history (src/notify/history.ts, HISTORY_FILE). Lines merged into one entry count one each. */
  const bellLines = () => {
    try {
      const h = JSON.parse(fs.readFileSync(path.join(ownDir, 'notify-history.json'), 'utf8'));
      return (h?.entries ?? []).flatMap((e) => (Array.isArray(e.lines) && e.lines.length ? e.lines : [e.text]));
    } catch {
      return [];
    }
  };
  const installed = () => {
    const f = path.join(w.ext, 'extensions.json');
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8')).map((e) => e.identifier?.id);
    } catch {
      return [];
    }
  };

  await report.feature(kept ? 'Y09' : 'Y08', kept ? 'Handover into a NON-empty storage leaves it exactly as it is (copy into empty only)' : 'Handover: the previous install\'s data is copied into the empty new storage, once, never moved (2.1.0)', async (f) => {
    f.check(installed().includes('filipemlsilva.jobs') && installed().includes('undefined_publisher.jobs'), 'both installs are in the profile: filipemlsilva.jobs (new) and undefined_publisher.jobs (the previous 2.0.1)', installed().join(', '));
    if (!kept) await waitFor(() => fs.existsSync(path.join(ownDir, 'cockpit-work.json')), 'the handover copy', 90000, 1000).catch(() => undefined);
    else await sleep(15000);
    const own = fs.existsSync(ownDir) ? fs.readdirSync(ownDir) : [];
    if (!kept) {
      f.check(own.includes('cockpit-work.json') && own.includes('takeovers'), 'the new install\'s storage now holds the ledger and the takeovers of the old one (copied)', own.join(', '));
      f.check(fs.readFileSync(path.join(ownDir, 'cockpit-work.json'), 'utf8').includes(OLD_RECORD.id), 'the copied ledger carries the old run record', '');
      // The message is raised in activate(), before any test can turn VS Code notifications on: by default (jobs.notify.vscodeNotifications off) it goes
      // to the J.O.B.S bell, whose history is notify-history.json in the new storage. Read the bell, and the toasts too (where the switch is on).
      const said = await waitFor(() => {
        const lines = bellLines();
        return lines.some((m) => /copied over/i.test(m)) ? lines : null;
      }, 'the handover message in the bell', 30000, 1000).catch(() => bellLines());
      const messages = [...said, ...(await rig.seen('toasts', 0)).map((t) => t.msg)].filter((m) => /copied over/i.test(m));
      f.check(messages.some((m) => /previous install/i.test(m)), 'one message says the data from the previous install was copied over (and the old folder stays as the backup)', [...said, ...messages].join(' | ').slice(0, 300));
      f.check(messages.length === 1, 'it is said once', String(messages.length));
    } else {
      f.check(own.includes('own-state.txt') && fs.readFileSync(path.join(ownDir, 'own-state.txt'), 'utf8') === 'the new install already has state of its own', 'the new install\'s own state file is exactly as it was', own.join(', '));
      f.check(!fs.readFileSync(path.join(ownDir, 'cockpit-work.json'), 'utf8').includes(OLD_RECORD.id), 'the old run record was NOT copied over the new install\'s ledger');
      const toasts = [...bellLines(), ...(await rig.seen('toasts', 0)).map((t) => t.msg)];
      f.check(!toasts.some((m) => /copied over/i.test(m)), 'no "copied over" message (bell or toast)', toasts.join(' | ').slice(0, 200));
    }
    f.check(fs.existsSync(path.join(oldDir, 'cockpit-work.json')) && fs.existsSync(path.join(oldDir, 'takeovers', 'ABC-105.json')), 'the old folder is STILL on disk with its files: a copy, never a move (the backup)', fs.existsSync(oldDir) ? fs.readdirSync(oldDir).join(', ') : 'missing');
    const leftovers = fs.readdirSync(gs).filter((d) => /handover-partial/.test(d));
    f.check(leftovers.length === 0, 'no half-filled ".handover-partial" folder is left behind', leftovers.join(', '));
  });

  await report.feature(kept ? 'Y11' : 'Y10', 'The previous install is still installed: ONE Needs-you row offers to uninstall it, never silently (2.1.0)', async (f) => {
    await cleanLayout(rig, { keepSidebar: false });
    await openCockpit(rig, { clean: false });
    // ABC-109 is the old install's run record, which a handover COPIES; the kept install (`own: true`) keeps its own state and, by design (Y09), does not get it: wait for any queue row there
    const sid = kept ? await cockpitSid(rig).then(async (x) => { await waitFor(async () => (await rowsOf(rig, await cockpitSid(rig))).length > 0, 'queue rows', 120000, 1000); return x; }) : await waitRowKeys(rig, ['ABC-109'], 120000);
    const rowsNow = async () => (await rowsOf(rig, await cockpitSid(rig))).filter((r) => /Old install/.test(r.pill ?? ''));
    await waitFor(async () => ((await rowsNow()).length ? true : null), 'the Old install row', 90000, 1000).catch(() => undefined);
    const rows = await rowsNow();
    f.check(rows.length === 1 && rows[0].group === 'needs-you', 'exactly ONE "Old install" row, in Needs you', JSON.stringify(rows));
    const r = await selectAndRead(rig, /handover:old-install/).catch(async () => ({ text: '', buttons: [] }));
    void sid;
    const text = r.text;
    f.check(/still installed/i.test(text) && /Uninstalling removes only the old extension/i.test(text), 'its card says the old J.O.B.S is still installed and that uninstalling removes only the old extension', text.slice(0, 260));
    f.check(r.buttons.filter((b) => !b.head).map((b) => b.label).join('|').startsWith('Uninstall the old one|Not now'), 'it offers "Uninstall the old one" and "Not now"', r.buttons.map((b) => b.label).join('|'));
    f.check(installed().includes('undefined_publisher.jobs'), 'nothing was uninstalled by itself: the old extension is still installed', installed().join(', '));
    await f.shot(rig, path.join(screensDir, kept ? 'y11-old-install.png' : 'y10-old-install.png'), 'the Old install row');
    if (!kept) {
      f.step('Uninstall the old one: only the old extension goes');
      rig.addRule(/uninstall/i, /^(uninstall|yes|ok|continue)/i, { once: false });
      const gone = await pressUntil(rig, 'old-uninstall', async () => !installed().includes('undefined_publisher.jobs'), { tries: 2, settle: 60000 });
      f.check(gone, 'the old extension is uninstalled', installed().join(', '));
      f.check(installed().includes('filipemlsilva.jobs'), 'filipemlsilva.jobs is still installed');
      f.check(fs.existsSync(path.join(oldDir, 'cockpit-work.json')), 'its data folder stays on disk as the backup');
      const left = await waitFor(async () => ((await rowsNow()).length === 0 ? true : null), 'the row to go', 60000, 1000).catch(() => false);
      f.check(left, 'the "Old install" row is gone from Needs you');
    }
  });
}
