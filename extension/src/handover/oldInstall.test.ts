// The one-time handover from the previous ids (`previous-publisher.jobs`, then `undefined_publisher.jobs`) to `filipemlsilva.jobs`: the COPY (only into an empty target, never a move, never over
// existing state) and the OFFER to uninstall the old install (one Needs-you question, never silent, never twice).

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import '../testEnv.js';
import { MemoryLedgerStore, WorkLedger } from '../cockpit/ledger.js';
import { buildQueue, OLD_INSTALL_GATE } from '../queue/states.js';
import { handOverStorage, handoverMessage, installedPrevious, OLD_INSTALL_NOTICE_ID, PREVIOUS_EXTENSION_IDS, syncOldInstallNotice } from './oldInstall.js';

const OLDEST = 'undefined_publisher.jobs';

/** A `globalStorage` folder with the oldest install's (`undefined_publisher.jobs`) data in it. */
function world(): { root: string; old: string; own: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-handover-'));
  const old = path.join(root, OLDEST);
  fs.mkdirSync(path.join(old, 'context'), { recursive: true });
  fs.writeFileSync(path.join(old, 'cockpit-work.json'), '[{"id":"ABC-1"}]');
  fs.writeFileSync(path.join(old, 'context', 'master.json'), '{"m":1}');
  return { root, old, own: path.join(root, 'filipemlsilva.jobs') };
}

test('an empty (or missing) own storage gets a COPY of the old one; the old folder is left exactly as it was', () => {
  const w = world();
  const r = handOverStorage(w.own);
  assert.deepEqual(r, { kind: 'copied', from: w.old, fromId: OLDEST, files: 2 });
  assert.equal(fs.readFileSync(path.join(w.own, 'cockpit-work.json'), 'utf8'), '[{"id":"ABC-1"}]');
  assert.equal(fs.readFileSync(path.join(w.own, 'context', 'master.json'), 'utf8'), '{"m":1}');
  assert.equal(fs.readFileSync(path.join(w.old, 'cockpit-work.json'), 'utf8'), '[{"id":"ABC-1"}]', 'copied, not moved: the old folder is the backup');
  assert.equal(fs.existsSync(path.join(w.old, 'context', 'master.json')), true);
  assert.equal(fs.existsSync(`${w.own}.handover-partial`), false, 'no leftover of the copy');
  assert.match(handoverMessage(r) ?? '', /filipemlsilva\.jobs[\s\S]*undefined_publisher\.jobs \(2 files\)[\s\S]*backup/);
  // The second activation finds state and does nothing, so the person is told once.
  assert.deepEqual(handOverStorage(w.own), { kind: 'kept-own' });
});

test('an own storage folder that exists but is empty (VS Code creates it) is filled', () => {
  const w = world();
  fs.mkdirSync(w.own);
  assert.equal(handOverStorage(w.own).kind, 'copied');
  assert.equal(fs.existsSync(path.join(w.own, 'cockpit-work.json')), true);
});

test('a start record alone is not state: the old data still comes over', () => {
  const w = world();
  fs.mkdirSync(w.own);
  fs.writeFileSync(path.join(w.own, 'startup.jsonl'), '{"mark":"activate-begin"}\n');
  assert.equal(handOverStorage(w.own).kind, 'copied');
  assert.equal(fs.existsSync(path.join(w.own, 'cockpit-work.json')), true);
  assert.deepEqual(handOverStorage(w.own), { kind: 'kept-own' });
});

test('NEVER over existing state: a non-empty own storage is left byte for byte as it is', () => {
  const w = world();
  fs.mkdirSync(w.own);
  fs.writeFileSync(path.join(w.own, 'cockpit-work.json'), '[{"id":"MINE"}]');
  assert.deepEqual(handOverStorage(w.own), { kind: 'kept-own' });
  assert.deepEqual(fs.readdirSync(w.own), ['cockpit-work.json']);
  assert.equal(fs.readFileSync(path.join(w.own, 'cockpit-work.json'), 'utf8'), '[{"id":"MINE"}]');
  assert.equal(handoverMessage({ kind: 'kept-own' }), undefined, 'nothing to say');
});

test('nothing to copy: no old folder, an empty one, or this build IS the old id', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-handover-'));
  assert.deepEqual(handOverStorage(path.join(root, 'filipemlsilva.jobs')), { kind: 'none' });
  fs.mkdirSync(path.join(root, OLDEST));
  assert.deepEqual(handOverStorage(path.join(root, 'filipemlsilva.jobs')), { kind: 'none' });
  assert.equal(fs.existsSync(path.join(root, 'filipemlsilva.jobs')), false, 'an empty old folder creates nothing');
  assert.deepEqual(handOverStorage(path.join(root, OLDEST)), { kind: 'same' });
  assert.deepEqual(handOverStorage(path.join(root, OLDEST), OLDEST), { kind: 'same' });
});

test('a failed copy leaves no half-filled storage behind and says so; a FILE at the own path is existing state', () => {
  const w = world();
  const r = handOverStorage(w.own, OLDEST, (_from, to) => {
    fs.mkdirSync(to);
    fs.writeFileSync(path.join(to, 'half.json'), '{');
    throw new Error('disk full');
  });
  assert.deepEqual(r, { kind: 'failed', error: 'disk full' });
  assert.equal(fs.existsSync(`${w.own}.handover-partial`), false, 'the half copy is removed');
  assert.equal(fs.existsSync(w.own), false, 'own storage never appears half filled');
  assert.match(handoverMessage(r) ?? '', /could not copy[\s\S]*old folder is untouched/);
  assert.equal(fs.existsSync(path.join(w.old, 'cockpit-work.json')), true);
  fs.writeFileSync(w.own, 'not a folder');
  assert.deepEqual(handOverStorage(w.own), { kind: 'kept-own' });
  assert.equal(fs.readFileSync(w.own, 'utf8'), 'not a folder');
});

const NOW = Date.parse('2026-10-26T09:00:00Z');
const me = { github: 'a', jira: 'a' };

test('the offer: the old install is installed -> ONE Needs-you decision to uninstall it; raised again changes nothing; gone -> it leaves', () => {
  const ledger = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  assert.equal(syncOldInstallNotice(PREVIOUS_EXTENSION_IDS, ledger, OLD_INSTALL_GATE), 'raised');
  assert.equal(syncOldInstallNotice(PREVIOUS_EXTENSION_IDS, ledger, OLD_INSTALL_GATE), 'raised');
  const recs = ledger.list().filter((r) => r.id === OLD_INSTALL_NOTICE_ID);
  assert.equal(recs.length, 1, 'one decision, however often the window starts');
  assert.equal(recs[0]?.status, 'waiting');
  assert.match(recs[0]?.gateText ?? '', /previous-publisher\.jobs, undefined_publisher\.jobs[\s\S]*Uninstall the old one\?/);

  const queue = buildQueue({ now: NOW, me, tickets: [], runs: ledger.toRuns() });
  const item = queue.items.find((i) => i.id.includes('handover'));
  assert.ok(item, 'it is in the queue');
  assert.equal(item.group, 'needs-you');
  assert.equal(item.state, 'Old install');

  assert.equal(syncOldInstallNotice([], ledger, OLD_INSTALL_GATE), 'cleared');
  assert.equal(syncOldInstallNotice([], ledger, OLD_INSTALL_GATE), 'none');
  const after = buildQueue({ now: NOW, me, tickets: [], runs: ledger.toRuns() });
  assert.equal(after.items.some((i) => i.id.includes('handover')), false);
});

test('never silent: the sync only asks. Nothing in the handover uninstalls; the uninstall is the cockpit button', () => {
  const read = (...p: string[]): string => fs.readFileSync(path.join(__dirname, ...p), 'utf8');
  assert.doesNotMatch(read('oldInstall.ts'), /uninstallExtension/);
  assert.match(read('..', 'cockpit', 'panel.ts'), /case 'old-uninstall':[\s\S]{0,300}workbench\.extensions\.uninstallExtension/);
  const focus = read('..', 'cockpit', 'focus.ts');
  assert.match(focus, /id: 'old-uninstall', label: 'Uninstall the old one', primary: true/);
  assert.match(focus, /id: 'gate-later', label: 'Not now'/);
  assert.match(read('..', 'extension.ts'), /const handover = handOverStorage\(/);
});

/** A globalStorage folder holding `ids` as previous installs, each with one distinguishing file. */
function worldWith(ids: string[]): { root: string; own: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-handover-'));
  for (const id of ids) {
    fs.mkdirSync(path.join(root, id));
    fs.writeFileSync(path.join(root, id, 'cockpit-work.json'), JSON.stringify({ from: id }));
  }
  return { root, own: path.join(root, 'filipemlsilva.jobs') };
}

test('A handover from previous-publisher.jobs copies it, says which id it came from, and leaves the old folder', () => {
  const w = worldWith(['previous-publisher.jobs']);
  const r = handOverStorage(w.own);
  assert.deepEqual(r, { kind: 'copied', from: path.join(w.root, 'previous-publisher.jobs'), fromId: 'previous-publisher.jobs', files: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.own, 'cockpit-work.json'), 'utf8')), { from: 'previous-publisher.jobs' });
  assert.equal(fs.existsSync(path.join(w.root, 'previous-publisher.jobs', 'cockpit-work.json')), true, 'copied, not moved');
  assert.match(handoverMessage(r) ?? '', /previous-publisher\.jobs \(1 files\)/);
});

test('A handover from undefined_publisher.jobs alone still works (a machine that skipped the previous publisher id)', () => {
  const w = worldWith([OLDEST]);
  const r = handOverStorage(w.own);
  assert.equal(r.kind, 'copied');
  assert.equal(r.kind === 'copied' && r.fromId, OLDEST);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.own, 'cockpit-work.json'), 'utf8')), { from: OLDEST });
});

test('With both present the newer previous id (previous-publisher.jobs) wins; the older is not merged in', () => {
  const w = worldWith(['previous-publisher.jobs', OLDEST]);
  const r = handOverStorage(w.own);
  assert.equal(r.kind === 'copied' && r.fromId, 'previous-publisher.jobs');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.own, 'cockpit-work.json'), 'utf8')), { from: 'previous-publisher.jobs' });
  assert.equal(fs.existsSync(path.join(w.root, OLDEST, 'cockpit-work.json')), true);
});

test('An empty previous-publisher.jobs folder falls through to undefined_publisher.jobs', () => {
  const w = worldWith([OLDEST]);
  fs.mkdirSync(path.join(w.root, 'previous-publisher.jobs'));
  const r = handOverStorage(w.own);
  assert.equal(r.kind === 'copied' && r.fromId, OLDEST);
});

test('None present -> none, and nothing is created', () => {
  const w = worldWith([]);
  assert.deepEqual(handOverStorage(w.own), { kind: 'none' });
  assert.equal(fs.existsSync(w.own), false);
});

test('idempotent: a second start finds state and touches nothing, even when a previous id is still there', () => {
  const w = worldWith(['previous-publisher.jobs', OLDEST]);
  assert.equal(handOverStorage(w.own).kind, 'copied');
  fs.writeFileSync(path.join(w.own, 'cockpit-work.json'), '{"edited":true}');
  assert.deepEqual(handOverStorage(w.own), { kind: 'kept-own' });
  assert.deepEqual(handOverStorage(w.own), { kind: 'kept-own' });
  assert.equal(fs.readFileSync(path.join(w.own, 'cockpit-work.json'), 'utf8'), '{"edited":true}');
  assert.equal(fs.existsSync(`${w.own}.handover-partial`), false);
});

test('An previous-publisher.jobs build (a mid-way install) only looks at ids older than itself', () => {
  const w = worldWith(['previous-publisher.jobs', OLDEST]);
  const own = path.join(w.root, 'previous-publisher.jobs');
  fs.rmSync(own, { recursive: true });
  const r = handOverStorage(own);
  assert.equal(r.kind === 'copied' && r.fromId, OLDEST, 'copied from the older id only');
  const w2 = worldWith(['previous-publisher.jobs']);
  assert.deepEqual(handOverStorage(path.join(w2.root, 'previous-publisher.jobs'), ['previous-publisher.jobs']), { kind: 'same' });
});

test('The offer names every previous id that is installed, and only those', () => {
  assert.deepEqual(installedPrevious((id) => id === 'previous-publisher.jobs'), ['previous-publisher.jobs']);
  assert.deepEqual(installedPrevious(() => true), ['previous-publisher.jobs', OLDEST]);
  assert.deepEqual(installedPrevious(() => false), []);
  const ledger = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  syncOldInstallNotice(['previous-publisher.jobs'], ledger, OLD_INSTALL_GATE);
  assert.match(ledger.list().find((r) => r.id === OLD_INSTALL_NOTICE_ID)?.gateText ?? '', /\(previous-publisher\.jobs\) is still installed/);
});

test('a start-up mark written into the new storage first blocks the handover (so extension.ts must hand over BEFORE startStartupMarks)', async () => {
  const { appendMark } = await import('../startup.js');
  const w = world();
  appendMark(w.own, { name: 'x', atMs: 1, sinceMs: 1 } as never, 'id');
  assert.equal(handOverStorage(w.own).kind, 'kept-own');
});

test('activate() calls handOverStorage before startStartupMarks', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'extension.ts'), 'utf8');
  const h = src.indexOf('handOverStorage(context.globalStorageUri');
  const m = src.indexOf('startStartupMarks(context)');
  assert.ok(h > 0 && m > 0 && h < m, 'the storage handover must run before the start-up marks create the folder');
});
