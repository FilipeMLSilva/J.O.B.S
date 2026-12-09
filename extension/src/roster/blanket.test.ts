// The blanket. Suppress and restore are exact inverses; integrated agents stay visible; a key without a switch is
// reported, never faked; the user's own later edits are never overwritten.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AGENTS_KEY,
  applyBlanket,
  BLANKET_KEYS,
  blanketSummary,
  desiredValue,
  HOOKS_KEY,
  INSTRUCTIONS_KEY,
  isOn,
  liftBlanket,
  mcpServerNames,
  MIRROR_SETTING_PATH,
  NO_SWITCH_SUFFIX,
  readSnapshot,
  sameValue,
  SKILLS_KEY,
  syncMirror,
} from './blanket.js';
import { FakeFs, FakeSettings, fakePaths, posixJoin } from './fakePorts.js';

const NOW = '2026-10-13T10:00:00Z';
// MCP servers have no user-level switch, so the context carries only the time.
const ctx = (_mcp: string[] = []) => ({ now: NOW });

test('applying writes the four keys, suppresses the user folders and turns the J.O.B.S mirror on', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  const r = await applyBlanket(s, fs, fakePaths(), ctx(['github', 'notes']));
  assert.deepEqual(r.applied.sort(), [...BLANKET_KEYS].sort());
  const agents = s.values.get(AGENTS_KEY) as Record<string, boolean>;
  assert.equal(agents['~/.copilot/agents'], false);
  assert.equal(agents[MIRROR_SETTING_PATH], true, 'the J.O.B.S folder is switched on');
  assert.equal((s.values.get(SKILLS_KEY) as Record<string, boolean>)['~/.copilot/skills'], false);
  assert.equal((s.values.get(INSTRUCTIONS_KEY) as Record<string, boolean>)['~/.copilot/instructions'], false);
  assert.equal((s.values.get(HOOKS_KEY) as Record<string, boolean>)['~/.copilot/hooks'], false);
  assert.equal(s.values.has('chat.mcp.deniedServers'), false, 'VS Code has no user-level switch for MCP servers: it is never written');
  assert.ok(isOn(fs, fakePaths()));
});

test('lifting restores every key exactly: set values come back, unset keys are removed again', async () => {
  const s = new FakeSettings();
  s.values.set(AGENTS_KEY, { '.github/agents': true, '~/my-agents': true });
  s.values.set(HOOKS_KEY, { 'team/hooks': true });
  const before = s.snapshot();
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), ctx(['mine', 'other']));
  assert.notDeepEqual(s.snapshot(), before);
  // the person's own entries survive inside the written values
  assert.equal((s.values.get(AGENTS_KEY) as Record<string, boolean>)['~/my-agents'], true);
  const r = await liftBlanket(s, fs, fakePaths());
  assert.deepEqual(r.conflicts, []);
  assert.deepEqual(s.snapshot(), before, 'exact inverse');
  assert.equal(isOn(fs, fakePaths()), false);
  assert.equal(s.values.has(SKILLS_KEY), false, 'a key the person never set is removed, not left empty');
});

test('lifting when nothing was applied does nothing', async () => {
  const s = new FakeSettings();
  const r = await liftBlanket(s, new FakeFs(), fakePaths());
  assert.equal(r.wasOn, false);
  assert.deepEqual(s.writes, []);
});

test('MCP servers are never touched, whatever is configured', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  const r = await applyBlanket(s, fs, fakePaths(), ctx(['github']));
  assert.deepEqual(r.applied.sort(), [...BLANKET_KEYS].sort());
  assert.ok(![...s.values.keys()].some((k) => k.startsWith('chat.mcp')));
});

test('a second apply with the same input writes nothing', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), ctx(['a']));
  const writes = s.writes.length;
  const again = await applyBlanket(s, fs, fakePaths(), ctx(['a']));
  assert.equal(s.writes.length, writes, 'idempotent');
  assert.deepEqual(again.applied, []);
  await liftBlanket(s, fs, fakePaths());
  assert.equal(s.values.has(AGENTS_KEY), false, 'restored to "never set"');
});

test('a setting the person changed after the blanket is left alone and reported', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), ctx());
  s.values.set(SKILLS_KEY, { '~/.copilot/skills': true, 'mine/skills': true });
  const r = await liftBlanket(s, fs, fakePaths());
  assert.deepEqual(r.conflicts.map((c) => c.key), [SKILLS_KEY]);
  assert.deepEqual(s.values.get(SKILLS_KEY), { '~/.copilot/skills': true, 'mine/skills': true }, 'the person\'s value stays');
  assert.equal(s.values.has(AGENTS_KEY), false, 'the others were restored');
});

test('a re-apply does not overwrite a key the person changed meanwhile', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), ctx(['a']));
  s.values.set(SKILLS_KEY, { theirs: true });
  const r = await applyBlanket(s, fs, fakePaths(), ctx(['a', 'b']));
  assert.deepEqual(r.conflicts.map((c) => c.key), [SKILLS_KEY]);
  assert.deepEqual(s.values.get(SKILLS_KEY), { theirs: true });
});

test('a key VS Code refuses is reported as unsupported and is not in the snapshot, so lifting never touches it', async () => {
  const s = new FakeSettings();
  s.refuse.set(HOOKS_KEY, 'chat.hookFilesLocations is not a registered configuration');
  const fs = new FakeFs();
  const r = await applyBlanket(s, fs, fakePaths(), ctx());
  assert.deepEqual(r.unsupported.map((u) => u.key), [HOOKS_KEY]);
  assert.match(r.unsupported[0]!.reason, /not a registered/);
  assert.equal(readSnapshot(fs, fakePaths())!.keys[HOOKS_KEY], undefined);
  const lift = await liftBlanket(s, fs, fakePaths());
  assert.deepEqual(lift.conflicts, []);
  assert.equal(s.snapshot()[AGENTS_KEY], undefined);
});

test('when VS Code refuses every key no snapshot is left behind', async () => {
  const s = new FakeSettings();
  for (const k of BLANKET_KEYS) s.refuse.set(k, 'policy');
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), ctx(['x']));
  assert.equal(isOn(fs, fakePaths()), false);
});

test('a restore VS Code refuses keeps its snapshot so it can be retried', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), ctx());
  s.refuse.set(AGENTS_KEY, 'settings.json is open with unsaved changes');
  const r = await liftBlanket(s, fs, fakePaths());
  assert.equal(r.conflicts.length, 1);
  assert.match(r.conflicts[0]!.why, /refused/);
  const left = readSnapshot(fs, fakePaths())!;
  assert.deepEqual(Object.keys(left.keys), [AGENTS_KEY]);
  s.refuse.clear();
  const retry = await liftBlanket(s, fs, fakePaths());
  assert.deepEqual(retry.conflicts, []);
  assert.equal(s.snapshot()[AGENTS_KEY], undefined);
  assert.equal(isOn(fs, fakePaths()), false);
});

test('desiredValue keeps what the person had', () => {
  assert.deepEqual(desiredValue(SKILLS_KEY, ['not', 'an', 'object']), { '~/.agents/skills': false, '~/.copilot/skills': false });
  assert.equal((desiredValue(INSTRUCTIONS_KEY, undefined) as Record<string, boolean>)[MIRROR_SETTING_PATH], undefined, 'only agents get the mirror folder');
});

test('sameValue ignores key order and tells arrays from objects', () => {
  assert.ok(sameValue({ a: 1, b: [1, { c: 2, d: 3 }] }, { b: [1, { d: 3, c: 2 }], a: 1 }));
  assert.ok(!sameValue([1, 2], [2, 1]));
  assert.ok(!sameValue({ 0: 1 }, [1]));
  assert.ok(!sameValue(undefined, null));
  assert.ok(sameValue(undefined, undefined));
});

test('mirror: J.O.B.S agents and the integrated ones are copied, the rest is not, stale files go', () => {
  const fs = new FakeFs();
  const dir = '/home/u/.copilot/agents';
  const mirror = '/home/u/.jobs/agents';
  fs.writeFile(`${dir}/jobs-dev.agent.md`, 'dev');
  fs.writeFile(`${dir}/jobs-po.agent.md`, 'po');
  fs.writeFile(`${dir}/alpha.agent.md`, 'alpha');
  fs.writeFile(`${dir}/beta.agent.md`, 'beta');
  fs.writeFile(`${dir}/gamma.md`, 'gamma');
  fs.writeFile(`${mirror}/stale.agent.md`, 'old');
  const r = syncMirror(fs, { userAgentsDir: dir, mirrorDir: mirror, integrated: ['alpha', 'gamma', 'missing'], join: posixJoin });
  assert.deepEqual(fs.readdir(mirror), ['alpha.agent.md', 'gamma.agent.md', 'jobs-dev.agent.md', 'jobs-po.agent.md']);
  assert.deepEqual(r.removed, ['stale.agent.md']);
  assert.equal(fs.readFile(`${mirror}/gamma.agent.md`), 'gamma', 'a plain .md agent is mirrored under the .agent.md name');
  assert.equal(fs.readFile(`${dir}/alpha.agent.md`), 'alpha', 'the original is untouched');
  // a second sync has nothing to do
  const again = syncMirror(fs, { userAgentsDir: dir, mirrorDir: mirror, integrated: ['alpha', 'gamma'], join: posixJoin });
  assert.deepEqual(again, { written: [], removed: [] });
  // un-integrating removes the copy
  syncMirror(fs, { userAgentsDir: dir, mirrorDir: mirror, integrated: [], join: posixJoin });
  assert.deepEqual(fs.readdir(mirror), ['jobs-dev.agent.md', 'jobs-po.agent.md']);
});

test('lifting removes the mirror folder and the whole .jobs folder when nothing else is in it', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), ctx());
  fs.writeFile('/home/u/.jobs/agents/alpha.agent.md', 'x');
  await liftBlanket(s, fs, fakePaths());
  assert.equal(fs.exists('/home/u/.jobs'), false);
  fs.writeFile('/home/u/.jobs/other.txt', 'keep');
  await applyBlanket(s, fs, fakePaths(), ctx());
  await liftBlanket(s, fs, fakePaths());
  assert.equal(fs.readFile('/home/u/.jobs/other.txt'), 'keep', 'a folder with other things in it stays');
});

test('mcpServerNames reads VS Code and CLI shapes, drops J.O.B.S\'s own and look-alikes stay', () => {
  assert.deepEqual(mcpServerNames({ servers: { github: {}, 'jobs-atlassian': {} }, mcpServers: { notes: {}, github: {} } }), ['github', 'notes']);
  assert.deepEqual(mcpServerNames({ servers: { jobsworth: {}, jobs: {}, 'jobs_x': {}, 'jobs.y': {} } }), ['jobsworth']);
  assert.deepEqual(mcpServerNames(undefined), []);
  assert.deepEqual(mcpServerNames('text'), []);
  assert.deepEqual(mcpServerNames({ servers: ['a'] }), []);
});

test('the summary names what is suppressed and what cannot be, in the agreed words', async () => {
  const s = new FakeSettings();
  const fs = new FakeFs();
  await applyBlanket(s, fs, fakePaths(), ctx(['x']));
  const sum = blanketSummary(readSnapshot(fs, fakePaths()));
  assert.deepEqual(sum.suppressed, ['agents', 'skills', 'instruction files', 'hooks']);
  assert.ok(sum.noSwitch.length >= 2 && sum.noSwitch.every((n) => n.endsWith(NO_SWITCH_SUFFIX)));
  assert.equal(NO_SWITCH_SUFFIX, "can't be suppressed in Adaptive; Expose moves it");
  assert.deepEqual(blanketSummary(undefined).suppressed, []);
});
