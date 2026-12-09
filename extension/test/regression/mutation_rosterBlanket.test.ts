// Mutation-killing tests for extension/src/roster/blanket.ts (see mutation/REPORT.md). Each one pins a detail the first mutation run found unpinned.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENTS_KEY,
  applyBlanket,
  blanketSummary,
  desiredValue,
  HOOKS_KEY,
  INSTRUCTIONS_KEY,
  liftBlanket,
  mcpServerNames,
  NO_SWITCH,
  readSnapshot,
  SKILLS_KEY,
  snapshotPath,
  syncMirror,
  USER_LOCATIONS,
} from '../../src/roster/blanket';
import { FakeFs, FakeSettings, fakePaths, posixJoin } from '../../src/roster/fakePorts';

const P = fakePaths();

test('desiredValue: a "before" that is not an object starts from an empty one', () => {
  for (const bad of [null, 'text', 7, ['a'], true]) {
    assert.deepEqual(desiredValue(SKILLS_KEY, bad), { '~/.agents/skills': false, '~/.copilot/skills': false }, JSON.stringify(bad));
  }
  assert.deepEqual(desiredValue('some.other.key', { keep: true }), { keep: true }, 'a key without user folders gets nothing added');
  assert.deepEqual(Object.keys(USER_LOCATIONS).sort(), [AGENTS_KEY, HOOKS_KEY, INSTRUCTIONS_KEY, SKILLS_KEY].sort());
  assert.deepEqual(desiredValue(AGENTS_KEY, undefined), { '~/.copilot/agents': false, '~/.jobs/agents': true });
});

test('readSnapshot: only a version 1 snapshot with an object of keys is read', () => {
  const put = (text: string) => {
    const fs = new FakeFs();
    fs.writeFile(snapshotPath(P), text);
    return readSnapshot(fs, P);
  };
  assert.equal(readSnapshot(new FakeFs(), P), undefined);
  for (const bad of ['{ nope', 'null', '[]', '5', '{"version":2,"keys":{}}', '{"version":1}', '{"version":1,"keys":null}', '{"version":1,"keys":"x"}', '{"keys":{}}', '']) assert.equal(put(bad), undefined, bad);
  assert.deepEqual(put('{"version":1,"keys":{},"appliedAt":"t"}'), { version: 1, keys: {}, appliedAt: 't' });
});

test('apply: the snapshot is written first, in the right place, with what was written; the jobs folder is made', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  s.values.set(HOOKS_KEY, { mine: true });
  await applyBlanket(s, fs, P, { now: 'T0' });
  assert.ok(fs.dirs.has(P.jobsHome), 'the .jobs folder was made');
  const snap = readSnapshot(fs, P)!;
  assert.equal(snap.appliedAt, 'T0');
  assert.deepEqual(snap.keys[HOOKS_KEY], { had: true, before: { mine: true }, wrote: s.values.get(HOOKS_KEY) });
  assert.deepEqual(snap.keys[SKILLS_KEY], { had: false, wrote: s.values.get(SKILLS_KEY) });
  assert.equal('before' in snap.keys[SKILLS_KEY]!, false);
  // a second apply keeps the first time stamp; a key whose wanted value changed is rewritten with its old base
  await applyBlanket(s, fs, P, { now: 'T1' });
  assert.equal(readSnapshot(fs, P)!.appliedAt, 'T0');
  s.values.set(INSTRUCTIONS_KEY, { '~/.copilot/instructions': true });
  const wrote = (readSnapshot(fs, P)!.keys[INSTRUCTIONS_KEY] as { wrote: unknown }).wrote;
  assert.notDeepEqual(wrote, s.values.get(INSTRUCTIONS_KEY), 'now different from what was written');
  const again = await applyBlanket(s, fs, P, { now: 'T2' });
  assert.deepEqual(again.conflicts.map((c) => c.key), [INSTRUCTIONS_KEY], 'a changed key is a conflict, not overwritten');
});

test('apply: with nothing to do the answer is exactly empty, and no snapshot is written', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  const r = await applyBlanket(s, fs, P, { now: 'T' });
  assert.equal(r.applied.length, 4);
  const again = await applyBlanket(s, fs, P, { now: 'T' });
  assert.deepEqual(again, { applied: [], unsupported: [], conflicts: [] });
  const none = new FakeFs();
  for (const k of [AGENTS_KEY, SKILLS_KEY, INSTRUCTIONS_KEY, HOOKS_KEY]) assert.ok(k);
  assert.equal(readSnapshot(none, P), undefined);
});

test('apply: a refused key is reported with its reason and the conflict list names the key and why', async () => {
  const s = new FakeSettings();
  s.refuse.set(SKILLS_KEY, 'policy locks it');
  const fs = new FakeFs();
  const r = await applyBlanket(s, fs, P, { now: 'T' });
  assert.deepEqual(r.unsupported, [{ key: SKILLS_KEY, reason: 'policy locks it' }]);
  assert.equal(r.applied.includes(SKILLS_KEY), false);
  assert.ok(readSnapshot(fs, P), 'the other keys keep a snapshot');
  s.values.set(AGENTS_KEY, { other: 1 });
  const c = await applyBlanket(s, fs, P, { now: 'T' });
  assert.deepEqual(c.conflicts, [{ key: AGENTS_KEY, why: 'you changed this setting since J.O.B.S wrote it, so it was left as you have it' }]);
});

test('lift: the exact results and texts', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  await applyBlanket(s, fs, P, { now: 'T' });
  s.values.set(HOOKS_KEY, { changed: true });
  s.refuse.set(AGENTS_KEY, 'file in use');
  const r = await liftBlanket(s, fs, P);
  assert.equal(r.wasOn, true);
  assert.deepEqual(r.restored.sort(), [INSTRUCTIONS_KEY, SKILLS_KEY].sort());
  assert.deepEqual(r.conflicts, [
    { key: AGENTS_KEY, why: 'VS Code refused to write it back: file in use' },
    { key: HOOKS_KEY, why: 'you changed this setting since J.O.B.S wrote it, so it was left as you have it' },
  ]);
  // only the refused key is kept for a retry, and the mirror stays with it
  assert.deepEqual(Object.keys(readSnapshot(fs, P)!.keys), [AGENTS_KEY]);
  fs.writeFile(`${P.jobsHome}/agents/x.agent.md`, 'x');
  await liftBlanket(s, fs, P);
  assert.equal(fs.readFile(`${P.jobsHome}/agents/x.agent.md`), 'x', 'the mirror is kept while a restore is pending');
  s.refuse.clear();
  await liftBlanket(s, fs, P);
  assert.equal(fs.exists(P.jobsHome), false);
  assert.deepEqual(await liftBlanket(s, fs, P), { restored: [], conflicts: [], wasOn: false });
});

test('mirror: sorted writes, nothing invented for a missing agent, the folder always made, removals reported', () => {
  const fs = new FakeFs();
  const dir = '/h/.copilot/agents';
  const mirror = '/h/.jobs/agents';
  const input = (integrated: string[]) => ({ userAgentsDir: dir, mirrorDir: mirror, integrated, join: posixJoin });
  const none = syncMirror(fs, input([]));
  assert.deepEqual(none, { written: [], removed: [] });
  assert.ok(fs.dirs.has(mirror), 'the folder is made even when nothing is mirrored');
  assert.deepEqual(fs.readdir(mirror), [], 'a missing jobs-dev.agent.md is not written as "undefined"');
  fs.writeFile(`${dir}/jobs-dev.agent.md`, 'dev');
  fs.writeFile(`${dir}/zeta.md`, 'z');
  fs.writeFile(`${dir}/alpha.agent.md`, 'a');
  const r = syncMirror(fs, input(['zeta', 'alpha']));
  assert.deepEqual(r.written, ['alpha.agent.md', 'jobs-dev.agent.md', 'zeta.agent.md'], 'written in name order');
  fs.writeFile(`${mirror}/old.agent.md`, 'o');
  fs.writeFile(`${dir}/alpha.agent.md`, 'a2');
  const r2 = syncMirror(fs, input(['zeta', 'alpha']));
  assert.deepEqual(r2, { written: ['alpha.agent.md'], removed: ['old.agent.md'] });
  assert.equal(fs.readFile(`${mirror}/alpha.agent.md`), 'a2');
  assert.equal(fs.readFile(`${mirror}/zeta.agent.md`), 'z');
});

test('the no-switch list and summary are exact', () => {
  assert.equal(NO_SWITCH.length, 4);
  for (const n of NO_SWITCH) assert.ok(n.kind && n.where && n.why);
  assert.deepEqual(NO_SWITCH.map((n) => n.kind), ['prompt files', 'agents and instructions in your VS Code profile', 'MCP servers', "the Copilot CLI's own config"]);
  assert.equal(blanketSummary(undefined).noSwitch[0], "prompt files (your VS Code profile's prompts folder) can't be suppressed in Adaptive; Expose moves it");
  assert.equal(blanketSummary(undefined).noSwitch[3], "the Copilot CLI's own config (~/.copilot/settings.json and mcp-config.json) can't be suppressed in Adaptive; Expose moves it");
});

test('mcpServerNames: strings only from servers and mcpServers, J.O.B.S-prefixed names left out', () => {
  assert.deepEqual(mcpServerNames({ servers: { b: {}, a: {} } }), ['a', 'b']);
});

// ---- bringing a blanket that is already on up to date (the paths the second mutation run found unpinned)

function onWith(rec: Record<string, unknown>, current: unknown) {
  const fs = new FakeFs();
  const s = new FakeSettings();
  fs.writeFile(snapshotPath(P), JSON.stringify({ version: 1, appliedAt: 'OLD', keys: { [SKILLS_KEY]: rec } }));
  if (current !== undefined) s.values.set(SKILLS_KEY, current);
  return { fs, s };
}
const SKILLS_FULL = { '~/.agents/skills': false, '~/.copilot/skills': false };

test('already on, the key still holds what J.O.B.S wrote but J.O.B.S now wants more: it is updated, and what the person had before is kept', async () => {
  const older = { keep: true, '~/.copilot/skills': false, extra: 1 };
  const { fs, s } = onWith({ had: true, before: { keep: true }, wrote: older }, older);
  const r = await applyBlanket(s, fs, P, { now: 'NEW' });
  assert.ok(r.applied.includes(SKILLS_KEY));
  assert.deepEqual(s.values.get(SKILLS_KEY), { keep: true, ...SKILLS_FULL });
  const rec = readSnapshot(fs, P)!.keys[SKILLS_KEY]!;
  assert.equal(rec.had, true);
  assert.deepEqual(rec.before, { keep: true }, 'the person\'s own value is still what Turn off restores');
  assert.deepEqual(rec.wrote, { keep: true, ...SKILLS_FULL });
  assert.equal(readSnapshot(fs, P)!.appliedAt, 'OLD', 'the first application time is kept');
});

test('already on with nothing before: the record stays "had: false" with no before, and wrote is the new value', async () => {
  const older = { '~/.copilot/skills': false };
  const { fs, s } = onWith({ had: false, wrote: older }, older);
  await applyBlanket(s, fs, P, { now: 'NEW' });
  const rec = readSnapshot(fs, P)!.keys[SKILLS_KEY]!;
  assert.equal(rec.had, false);
  assert.ok(!('before' in rec), 'no before key');
  assert.deepEqual(rec.wrote, SKILLS_FULL);
});

test('already on, the person changed the key since: it is a conflict, nothing is written, the record is untouched', async () => {
  const older = { '~/.copilot/skills': false };
  const { fs, s } = onWith({ had: false, wrote: older }, { mine: true });
  const before = fs.readFile(snapshotPath(P));
  const r = await applyBlanket(s, fs, P, { now: 'NEW' });
  assert.equal(r.conflicts.filter((c) => c.key === SKILLS_KEY).length, 1);
  assert.ok(!r.applied.includes(SKILLS_KEY));
  assert.deepEqual(s.values.get(SKILLS_KEY), { mine: true });
  assert.equal(s.writes.filter((w) => w.key === SKILLS_KEY).length, 0);
  assert.deepEqual(JSON.parse(fs.readFile(snapshotPath(P))!).keys[SKILLS_KEY], JSON.parse(before!).keys[SKILLS_KEY]);
});

test('a second apply with nothing to change writes no setting and does not rewrite the snapshot', async () => {
  const fs = new FakeFs();
  const s = new FakeSettings();
  await applyBlanket(s, fs, P, { now: 'T0' });
  const writes = s.writes.length;
  const snapWrites = fs.readFile(snapshotPath(P));
  const again = await applyBlanket(s, fs, P, { now: 'T9' });
  assert.deepEqual(again.applied, []);
  assert.equal(s.writes.length, writes);
  assert.equal(fs.readFile(snapshotPath(P)), snapWrites);
});
