// Mutation-killing tests for extension/src/roster/manager.ts (see mutation/REPORT.md).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENTS_KEY, HOOKS_KEY, SKILLS_KEY } from '../../src/roster/blanket';
import { FakeFs, FakeSettings, fakePaths, posixJoin } from '../../src/roster/fakePorts';
import { approvalDetail, BlanketManager, hasAnything, NOT_NOW, PUT_ON, type BlanketState, type Something } from '../../src/roster/manager';

const some = (over: Partial<Something> = {}): Something => ({ agents: ['alpha'], skills: 2, instructions: 3, hooks: 4, mcpServers: ['github'], ...over });
const EMPTY: Something = { agents: [], skills: 0, instructions: 0, hooks: 0, mcpServers: [] };

function rig(opts: { state?: BlanketState; found?: Something; exposed?: boolean; answer?: string } = {}) {
  const settings = new FakeSettings();
  const fs = new FakeFs();
  fs.writeFile('/home/u/.copilot/agents/alpha.agent.md', 'alpha');
  const state = { value: opts.state ?? 'unasked' };
  const infos: string[] = [];
  const logs: string[] = [];
  const found = { value: opts.found ?? some() };
  const exposed = { value: opts.exposed ?? false };
  const integrated: string[] = [];
  let modals = 0;
  const m = new BlanketManager({
    settings,
    fs,
    paths: fakePaths(),
    join: posixJoin,
    userAgentsDir: '/home/u/.copilot/agents',
    detect: () => found.value,
    getState: () => state.value as BlanketState,
    setState: async (s) => {
      state.value = s;
    },
    integrated: () => integrated,
    isExposed: () => exposed.value,
    modal: async () => {
      modals += 1;
      return opts.answer ?? PUT_ON;
    },
    info: (x) => infos.push(x),
    warn: (x) => infos.push(x),
    now: () => 'T',
    log: (x) => logs.push(x),
  });
  return { m, settings, fs, state, infos, logs, found, exposed, integrated, modals: () => modals };
}

test('approvalDetail: every line, exactly', () => {
  const d = approvalDetail(some()).split('\n');
  assert.equal(d[0], 'J.O.B.S holds authority over your Copilot setup while it is installed. It will ignore the Copilot configuration that is not coupled with J.O.B.S, using the switches VS Code provides. Nothing is moved or deleted.');
  assert.equal(d[1], '');
  assert.equal(d[2], 'Suppressed:');
  assert.equal(d[3], '  • agents: alpha (integrate the ones you want in J.O.B.S: Agents)');
  assert.equal(d[4], '  • skills: 2 found');
  assert.equal(d[5], '  • instruction files: 3 found');
  assert.equal(d[6], '  • hooks: 4 found');
  assert.equal(d[7], '');
  assert.equal(d[8], 'Not suppressed, because VS Code has no switch for them:');
  assert.equal(d[9], '  • MCP servers you have: github (only an organisation policy can deny them)');
  assert.ok(d[10]!.startsWith('  • prompt files (your VS Code profile'));
  assert.equal(d.at(-1), '"J.O.B.S: Turn off" and uninstalling put every setting back exactly as it was. Expose Mechanism moves what cannot be suppressed.');
  const only = approvalDetail({ ...EMPTY, hooks: 1 }).split('\n');
  assert.equal(only[3], '  • hooks: 1 found');
  assert.equal(only[4], '');
  assert.ok(!only.some((l) => l.includes('MCP servers you have')), 'no servers, no line');
});

test('hasAnything is true for each kind alone and false for none', () => {
  assert.equal(hasAnything(EMPTY), false);
  for (const one of [{ agents: ['a'] }, { skills: 1 }, { instructions: 1 }, { hooks: 1 }]) assert.equal(hasAnything({ ...EMPTY, ...one }), true, JSON.stringify(one));
  assert.equal(hasAnything({ ...EMPTY, mcpServers: ['m'] }), false, 'an MCP server alone has no switch');
});

test('onStart: Hardline never puts the blanket on and lifts one that is on', async () => {
  const r = rig({ state: 'approved' });
  await r.m.onStart();
  assert.ok(r.m.on());
  r.exposed.value = true;
  await r.m.onStart();
  assert.equal(r.m.on(), false);
  const w = r.settings.writes.length;
  await r.m.onStart();
  assert.equal(r.settings.writes.length, w, 'nothing more to do');
  const fresh = rig({ exposed: true });
  await fresh.m.onStart();
  assert.equal(fresh.settings.writes.length, 0);
  assert.equal(fresh.modals(), 0, 'no question in Hardline');
});

test('onStart: off lifts a blanket that is on and does nothing when it is not; declined never lifts or asks', async () => {
  const off = rig({ state: 'approved' });
  await off.m.onStart();
  off.state.value = 'off';
  await off.m.onStart();
  assert.equal(off.m.on(), false);
  const offAgain = off.settings.writes.length;
  await off.m.onStart();
  assert.equal(off.settings.writes.length, offAgain);
  const declined = rig({ state: 'approved' });
  await declined.m.onStart();
  declined.state.value = 'declined';
  await declined.m.onStart();
  assert.ok(declined.m.on(), 'declined means "do not ask again", it does not lift');
  assert.equal(declined.modals(), 0);
});

test('onStart: approved puts it on when there is something or when it is already on; with nothing and not on it writes nothing', async () => {
  const nothing = rig({ state: 'approved', found: EMPTY });
  await nothing.m.onStart();
  assert.equal(nothing.settings.writes.length, 0);
  assert.equal(nothing.m.on(), false);
  const some1 = rig({ state: 'approved' });
  await some1.m.onStart();
  assert.ok(some1.m.on());
  assert.equal(some1.modals(), 0, 'approved once, never asked again');
  some1.found.value = EMPTY;
  await some1.m.onStart();
  assert.ok(some1.m.on(), 'already on: brought up to date, not dropped');
});

test('onStart: the first-run message names what was suppressed and what a refusing VS Code kept on', async () => {
  const r = rig();
  await r.m.onStart();
  assert.equal(r.infos.at(-1), 'The J.O.B.S blanket is on. Suppressed: agents, skills, instruction files, hooks. Pick the agents you want in J.O.B.S: Agents.');
  const bad = rig();
  bad.settings.refuse.set(AGENTS_KEY, 'no');
  bad.settings.refuse.set(HOOKS_KEY, 'no');
  await bad.m.onStart();
  assert.equal(bad.infos.at(-1), 'The J.O.B.S blanket is on. Suppressed: skills, instruction files. This VS Code refused 2 of the switches, so those kinds are not suppressed. Pick the agents you want in J.O.B.S: Agents.');
  assert.deepEqual(bad.logs.map((l) => l.replace(/ not suppressed.*/, '')), ['[jobs-roster] ' + AGENTS_KEY, '[jobs-roster] ' + HOOKS_KEY]);
  assert.match(bad.logs[0]!, /not suppressed: no$/);
  const declined = rig({ answer: NOT_NOW });
  await declined.m.onStart();
  assert.equal(declined.infos.at(-1), 'J.O.B.S left your Copilot setup as it is. J.O.B.S: Turn on puts the blanket on whenever you like.');
});

test('turnOff: the message for one setting and for several; and for a blanket that was never on', async () => {
  const one = rig();
  await one.m.onStart();
  one.settings.values.set(AGENTS_KEY, { mine: true });
  await one.m.turnOff();
  assert.equal(one.infos.at(-1), `J.O.B.S is off. 1 setting was left as you have them because you changed it after the blanket went on: ${AGENTS_KEY}.`);
  const two = rig();
  await two.m.onStart();
  two.settings.values.set(AGENTS_KEY, { mine: true });
  two.settings.values.set(SKILLS_KEY, { mine: true });
  await two.m.turnOff();
  assert.equal(two.infos.at(-1), `J.O.B.S is off. 2 settings were left as you have them because you changed them after the blanket went on: ${AGENTS_KEY}, ${SKILLS_KEY}.`);
  const never = rig({ answer: NOT_NOW });
  await never.m.onStart();
  await never.m.turnOff();
  assert.equal(never.infos.at(-1), 'J.O.B.S is off. The blanket was not on, so nothing changed.');
  assert.equal(never.state.value, 'off');
});

test('turnOn: says the blanket is on, or that there is nothing to suppress; Hardline says there is no blanket', async () => {
  const on = rig();
  await on.m.turnOn();
  assert.equal(on.infos.at(-1), 'J.O.B.S is on. The blanket is on.');
  const empty = rig({ found: EMPTY });
  await empty.m.turnOn();
  assert.equal(empty.infos.at(-1), 'J.O.B.S is on. There is nothing in your Copilot setup to suppress.');
  assert.equal(empty.state.value, 'approved');
  const again = rig();
  await again.m.turnOn();
  await again.m.turnOn();
  assert.equal(again.infos.at(-1), 'J.O.B.S is on. The blanket is on.', 'already on counts as on');
  const hl = rig({ exposed: true, state: 'off' });
  await hl.m.turnOn();
  assert.equal(hl.infos.at(-1), 'J.O.B.S is exposed (Hardline Mechanism): it already is the mechanism, so there is no blanket to put on.');
  assert.equal(hl.state.value, 'approved');
  assert.equal(hl.settings.writes.length, 0);
});

test('integratedChanged: re-mirrors when on; puts the blanket on only when approved, not exposed and there is something', async () => {
  const on = rig({ state: 'approved' });
  await on.m.onStart();
  on.integrated.push('alpha');
  await on.m.integratedChanged();
  assert.ok(on.fs.readFile('/home/u/.jobs/agents/alpha.agent.md'));
  for (const [name, setup] of [
    ['unasked', () => rig()],
    ['declined', () => rig({ state: 'declined' })],
    ['off', () => rig({ state: 'off' })],
    ['exposed', () => rig({ state: 'approved', exposed: true })],
    ['nothing found', () => rig({ state: 'approved', found: EMPTY })],
  ] as const) {
    const r = setup();
    await r.m.integratedChanged();
    assert.equal(r.settings.writes.length, 0, name);
    assert.equal(r.m.on(), false, name);
  }
  const late = rig({ state: 'approved' });
  await late.m.integratedChanged();
  assert.ok(late.m.on(), 'approved, something to suppress, not on yet: now on');
});

test('mirror does nothing while the blanket is off', () => {
  const r = rig();
  r.m.mirror();
  assert.equal(r.fs.exists('/home/u/.jobs'), false);
});

test('view: the suppressed kinds, what has no switch, and what VS Code refused', async () => {
  const r = rig();
  assert.deepEqual(r.m.view(), { on: false, suppressed: [], noSwitch: r.m.view().noSwitch, unsupported: [] });
  assert.equal(r.m.view().noSwitch.length, 4);
  r.settings.refuse.set(HOOKS_KEY, 'x');
  await r.m.onStart();
  const v = r.m.view();
  assert.equal(v.on, true);
  assert.deepEqual(v.suppressed, ['agents', 'skills', 'instruction files']);
  assert.deepEqual(v.unsupported, [HOOKS_KEY]);
  await r.m.lift();
  assert.deepEqual(r.m.view().unsupported, []);
});

test('with no hooks and no MCP servers, the approval text has no hooks line and no MCP line (and nothing else in their place)', () => {
  const d = approvalDetail(some({ hooks: 0, mcpServers: [] }));
  assert.doesNotMatch(d, /hooks: /);
  assert.doesNotMatch(d, /MCP servers you have/);
  assert.doesNotMatch(d, /Stryker/);
  const lines = d.split('\n');
  const at = lines.indexOf('Not suppressed, because VS Code has no switch for them:');
  assert.equal(lines[at - 2], '  • instruction files: 3 found', 'the suppressed list ends with the last non-empty kind');
  assert.equal(lines[at - 1], '', 'then a blank line');
  assert.ok(lines[at + 1]!.startsWith('  • '), 'the no-switch list follows at once; no MCP line in between');
  assert.doesNotMatch(lines[at + 1]!, /MCP servers you have/);
});
