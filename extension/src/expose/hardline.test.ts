// Expose as Hardline: what the warning lists, what happens after the one confirming button, a move that fails, and the
// offer to restore the moved-aside setup. Fake sidecar; the real sidecar's behaviour is pinned in
// test/regression/roster_hardline.test.ts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EXPOSE_CANCEL_LABEL, EXPOSE_CONFIRM_LABEL, EXPOSE_DETAILS_LABEL, ExposeEngine, hardlineDetail, RESTORE_LABEL, RESTORE_NOT_NOW, type ExposeHost, type HardlineEntry, type HardlinePlan } from './core.js';

const e = (rel: string, kind: string, what: string, mixed = false): HardlineEntry => ({ rel, kind, what, ...(mixed ? { mixed } : {}) });

const PLAN: HardlinePlan = {
  moves: [e('agents/gamma.agent.md', 'alien', 'agent'), e('skills/pdf', 'alien', 'skill'), e('copilot-instructions.md', 'alien', 'instruction', true)],
  adopt: [e('agents/alpha.agent.md', 'integrated', 'agent'), e('agents/beta.agent.md', 'integrated', 'agent')],
  unknown: [e('mystery.bin', 'unknown', 'other')],
  stay_state: [e('config.json', 'state', 'state'), e('session-state', 'state', 'state')],
  stay_jobs: [e('jobs', 'jobs', 'jobs')],
};

test('the warning lists what moves, what is adopted, the unknown items on their own, and what stays', () => {
  const t = hardlineDetail(PLAN, '/home/u');
  assert.match(t, /ADAPTIVE MECHANISM INTO THE HARDLINE MECHANISM/);
  assert.match(t, /MOVES to \/home\/u\/\.copilot-backups\/<UTC>-pre-expose\/ \(with a manifest\): 3 items/);
  assert.match(t, /- agents\/gamma\.agent\.md \(agent\)/);
  assert.match(t, /- copilot-instructions\.md \(instruction, your text only: the J\.O\.B\.S block stays\)/);
  assert.match(t, /ADOPTED into J\.O\.B\.S .* new files in "Diff my source edits"\): 2\n    - agents\/alpha\.agent\.md\n    - agents\/beta\.agent\.md/);
  assert.match(t, /NOT KNOWN to J\.O\.B\.S .*: 1\n    - mystery\.bin/);
  assert.match(t, /STAYS: your sign-in, sessions, history, memory, logs and caches \(2 items\), and everything J\.O\.B\.S owns \(1\)/);
  assert.match(t, /Restore my previous \.copilot setup/);
  assert.match(t, /Honest limit/);
  assert.ok(t.indexOf('MOVES') < t.indexOf('ADOPTED') && t.indexOf('ADOPTED') < t.indexOf('NOT KNOWN') && t.indexOf('NOT KNOWN') < t.indexOf('STAYS'), 'unknown items are a separate block');
});

test('an empty plan says so, and a long list is cut with a count', () => {
  const none = hardlineDetail({ moves: [], adopt: [], unknown: [], stay_state: [], stay_jobs: [] }, '/h');
  assert.match(none, /MOVES .*: 0 items\n    - nothing/);
  assert.match(none, /ADOPTED .*: 0\n    - none \(integrate agents in J\.O\.B\.S: Agents first/);
  const many = hardlineDetail({ ...PLAN, moves: Array.from({ length: 35 }, (_, i) => e(`skills/s${i}`, 'alien', 'skill')) }, '/h');
  assert.match(many, /35 items/);
  assert.match(many, /and 5 more/);
  assert.ok(!many.includes('skills/s30'));
});

interface Rig {
  engine: ExposeEngine;
  seen: { m: string; p: Record<string, unknown> }[];
  modals: { detail: string; buttons: string[] }[];
  warns: string[];
  infos: string[];
  lifted: number;
  reapplied: number;
  /** The full warning the details tab showed. */
  full?: string;
}

const fullOf = (t: Rig): string => t.full ?? '';

function rig(opts: { pick?: string | undefined; failApply?: boolean; restorable?: boolean; restorePick?: string; restoreResult?: unknown; plan?: HardlinePlan | 'fail' } = {}): Rig {
  const r = { seen: [] as Rig['seen'], modals: [] as Rig['modals'], warns: [] as string[], infos: [] as string[], lifted: 0, reapplied: 0, full: undefined as string | undefined };
  let marker = false;
  const pick = 'pick' in opts ? opts.pick : EXPOSE_CONFIRM_LABEL;
  const host: ExposeHost = {
    homeDir: () => '/home/u',
    extensionVersion: () => '2.0.0',
    enabled: () => true,
    configuredPath: () => '',
    setEnabled: async () => undefined,
    exposedMarker: () => marker,
    setExposedMarker: (_r, on) => {
      marker = on;
    },
    sourceDir: () => '/ext/source',
    reloadWindow: async () => undefined,
    openUserSettings: async () => undefined,
    routeSeed: () => undefined,
    info: async (m) => void r.infos.push(m),
    warn: async (m) => void r.warns.push(m),
    modal: async (_m, detail, buttons) => {
      r.modals.push({ detail, buttons });
      // The full warning (with the plan) is in the details tab: the rig reads it once (Read the full details), then answers.
      if (buttons.includes(EXPOSE_DETAILS_LABEL) && r.full === undefined) return EXPOSE_DETAILS_LABEL;
      return buttons.includes(RESTORE_LABEL) ? (opts.restorePick ?? RESTORE_LABEL) : pick;
    },
    hasUninstallMarker: () => false,
    clearUninstallMarker: () => undefined,
    reveal: async () => undefined,
    openFile: async () => undefined,
    openMarkdown: async (text) => void (r.full = text),
    log: () => undefined,
    integratedAgents: () => ['alpha', 'beta'],
    liftBlanket: async () => void (r.lifted += 1),
    reapplyBlanket: async () => void (r.reapplied += 1),
  };
  const engine = new ExposeEngine(host, {
    request: async (m, p) => {
      r.seen.push({ m, p: p as Record<string, unknown> });
      if (m === 'hardline/plan') {
        if (opts.plan === 'fail') throw new Error('plan down');
        return { plan: opts.plan ?? PLAN } as never;
      }
      if (m === 'expose/export') return { ok: true, report: { root: '/home/u/.copilot/jobs', written: [] }, load: { status: 'loaded', warnings: [] } } as never;
      if (m === 'hardline/apply') {
        if (opts.failApply) throw new Error('disk full');
        return { ok: true, applied: { backup_dir: '/home/u/.copilot-backups/20261013T100000Z-pre-expose', moved: ['agents/gamma.agent.md', 'skills/pdf'], unknown_moved: ['mystery.bin'], adopted: [{}, {}] } } as never;
      }
      if (m === 'hardline/restorable') return (opts.restorable === false ? { available: false } : { available: true, moved: 3, adopted: 2, dir: '/b/20261013T100000Z-pre-expose' }) as never;
      if (m === 'hardline/restore') return (opts.restoreResult ?? { ok: true, restored: ['a', 'b'], conflicts: [] }) as never;
      return { status: 'loaded', root: '/home/u/.copilot/jobs', version: '2.0.0', overrides: [], warnings: [], repos: 0 } as never;
    },
  });
  return { engine, ...r, get seen() { return r.seen; }, get modals() { return r.modals; }, get warns() { return r.warns; }, get infos() { return r.infos; }, get lifted() { return r.lifted; }, get reapplied() { return r.reapplied; }, get full() { return r.full; } } as Rig;
}

test('Expose reads the plan, shows it in the warning, and moves nothing on Cancel', async () => {
  for (const pick of [EXPOSE_CANCEL_LABEL, undefined]) {
    const t = rig({ pick });
    assert.equal(await t.engine.expose(), false);
    assert.deepEqual(t.seen.map((x) => x.m), ['hardline/plan']);
    assert.equal(t.seen[0]!.p.integrated instanceof Array, true);
    assert.deepEqual(t.seen[0]!.p.integrated, ['alpha', 'beta']);
    assert.match(t.modals[0]!.detail, /6 item\(s\) of your ~\/\.copilot move to a backup \(2 adopted into J\.O\.B\.S; nothing is deleted\)/);
    assert.match(fullOf(t), /agents\/alpha\.agent\.md/);
    assert.equal(t.lifted, 0, 'the blanket stays on when nothing moves');
  }
});

test('after the confirming button: export, then the blanket comes off, then the move with the integrated list and the approval', async () => {
  const t = rig();
  assert.equal(await t.engine.expose(), true);
  assert.deepEqual(t.seen.map((x) => x.m), ['hardline/plan', 'expose/export', 'hardline/apply', 'expose/load'].slice(0, 3).concat([]), t.seen.map((x) => x.m).join());
  const apply = t.seen.find((x) => x.m === 'hardline/apply')!;
  assert.deepEqual(apply.p.integrated, ['alpha', 'beta']);
  assert.equal(apply.p.approved, true);
  assert.equal(apply.p.home, '/home/u');
  assert.equal(t.lifted, 1);
  await new Promise((r) => setImmediate(r));
  assert.match(t.infos[0]!, /Hardline Mechanism is on/);
  assert.match(t.infos[0]!, /moved to \/home\/u\/\.copilot-backups\/20261013T100000Z-pre-expose \(3 items, 2 adopted into J\.O\.B\.S\)/);
});

test('a move that fails is told, the blanket is put back, and the exposure itself stands', async () => {
  const t = rig({ failApply: true });
  assert.equal(await t.engine.expose(), true);
  assert.match(t.warns.join('\n'), /setup was NOT moved \(disk full\)/);
  assert.equal(t.reapplied, 1);
  await new Promise((r) => setImmediate(r));
  assert.doesNotMatch(t.infos[0] ?? '', /moved to/);
});

test('when the plan cannot be read nothing is moved, and the warning says so', async () => {
  const t = rig({ plan: 'fail' });
  assert.equal(await t.engine.expose(), true);
  assert.match(t.modals[0]!.detail, /Nothing of your ~\/\.copilot is moved/);
  assert.match(fullOf(t), /could not list what would move.*will not move anything/);
  assert.ok(!t.seen.some((x) => x.m === 'hardline/apply'));
  assert.equal(t.lifted, 0);
});

test('the restore offer: Restore puts it back and says so; Not now does nothing; nothing to restore says so (command) or stays quiet (reinstall)', async () => {
  const yes = rig();
  assert.equal(await yes.engine.offerRestore(), true);
  assert.deepEqual(yes.modals[0]!.buttons, [RESTORE_NOT_NOW, RESTORE_LABEL]);
  assert.match(yes.modals[0]!.detail, /moved 3 item\(s\) out of your ~\/\.copilot into \/b\/20261013T100000Z-pre-expose/);
  assert.equal(yes.seen.find((x) => x.m === 'hardline/restore')!.p.approved, true);
  assert.match(yes.infos[0]!, /Restored 2 item\(s\): your previous \.copilot setup is back exactly as it was/);

  const no = rig({ restorePick: RESTORE_NOT_NOW });
  assert.equal(await no.engine.offerRestore(), false);
  assert.ok(!no.seen.some((x) => x.m === 'hardline/restore'));

  const conflicts = rig({ restoreResult: { ok: false, restored: ['a'], conflicts: [{ rel: 'agents/x.agent.md', why: 'something else is there now' }] } });
  await conflicts.engine.offerRestore();
  assert.match(conflicts.infos[0]!, /1 could not go back: agents\/x\.agent\.md \(something else is there now\)/);

  const none = rig({ restorable: false });
  assert.equal(await none.engine.offerRestore(), false);
  assert.match(none.infos[0]!, /no moved-aside \.copilot setup/);
  const quiet = rig({ restorable: false });
  await quiet.engine.offerRestore({ quiet: true });
  assert.equal(quiet.infos.length, 0);
});
