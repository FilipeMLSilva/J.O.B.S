// The blanket's lifecycle: one approval, decline, Turn off / Turn on, Hardline lifting it, the mirror following the
// integrated list.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AGENTS_KEY, isOn, MIRROR_SETTING_PATH } from './blanket.js';
import { FakeFs, FakeSettings, fakePaths, posixJoin } from './fakePorts.js';
import { approvalDetail, BLANKET_TITLE, BlanketManager, hasAnything, NOT_NOW, PUT_ON, type BlanketState, type Something } from './manager.js';

const some = (over: Partial<Something> = {}): Something => ({ agents: ['alpha', 'beta'], skills: 2, instructions: 1, hooks: 0, mcpServers: ['github'], ...over });

interface Rig {
  m: BlanketManager;
  settings: FakeSettings;
  fs: FakeFs;
  state: { value: BlanketState };
  modals: { message: string; detail: string; buttons: string[] }[];
  infos: string[];
  integrated: string[];
  exposed: { value: boolean };
  found: { value: Something };
}

/** `answer` null means the dialog was dismissed. */
function rig(answer: string | null = PUT_ON, found: Something = some()): Rig {
  const settings = new FakeSettings();
  const fs = new FakeFs();
  fs.writeFile('/home/u/.copilot/agents/jobs-dev.agent.md', 'dev');
  fs.writeFile('/home/u/.copilot/agents/alpha.agent.md', 'alpha');
  fs.writeFile('/home/u/.copilot/agents/beta.agent.md', 'beta');
  const state = { value: 'unasked' as BlanketState };
  const modals: Rig['modals'] = [];
  const infos: string[] = [];
  const integrated: string[] = [];
  const exposed = { value: false };
  const f = { value: found };
  const m = new BlanketManager({
    settings,
    fs,
    paths: fakePaths(),
    join: posixJoin,
    userAgentsDir: '/home/u/.copilot/agents',
    detect: () => f.value,
    getState: () => state.value,
    setState: async (s) => {
      state.value = s;
    },
    integrated: () => integrated,
    isExposed: () => exposed.value,
    modal: async (message, detail, buttons) => {
      modals.push({ message, detail, buttons });
      return answer === null ? undefined : answer;
    },
    info: (x) => infos.push(x),
    warn: (x) => infos.push(x),
    now: () => '2026-10-13T10:00:00Z',
    log: () => undefined,
  });
  return { m, settings, fs, state, modals, infos, integrated, exposed, found: f };
}

test('first start with something to suppress asks once, names it, and the blanket goes on after the approval', async () => {
  const r = rig();
  await r.m.onStart();
  assert.equal(r.modals.length, 1);
  assert.equal(r.modals[0]!.message, BLANKET_TITLE);
  assert.deepEqual(r.modals[0]!.buttons, [NOT_NOW, PUT_ON], 'the safe button first');
  assert.match(r.modals[0]!.detail, /agents: alpha, beta/);
  assert.match(r.modals[0]!.detail, /MCP servers you have: github \(only an organisation policy can deny them\)/);
  assert.match(r.modals[0]!.detail, /can't be suppressed in Adaptive; Expose moves it/);
  assert.equal(r.state.value, 'approved');
  assert.ok(r.m.on());
  assert.equal((r.settings.values.get(AGENTS_KEY) as Record<string, boolean>)[MIRROR_SETTING_PATH], true);
  assert.deepEqual(r.fs.readdir('/home/u/.jobs/agents'), ['jobs-dev.agent.md'], 'J.O.B.S\'s own agent stays visible; nothing integrated yet');
  assert.match(r.infos.at(-1)!, /blanket is on/);
  await r.m.onStart();
  assert.equal(r.modals.length, 1, 'never asked again');
});

test('with nothing to suppress nothing is asked and nothing is written', async () => {
  const r = rig(PUT_ON, some({ agents: [], skills: 0, instructions: 0, hooks: 0, mcpServers: [] }));
  await r.m.onStart();
  assert.equal(r.modals.length, 0);
  assert.equal(r.settings.writes.length, 0);
  assert.equal(r.state.value, 'unasked');
  assert.equal(hasAnything(some({ agents: [], skills: 0, instructions: 0, hooks: 0, mcpServers: [] })), false);
  for (const one of [{ agents: ['a'] }, { skills: 1 }, { instructions: 1 }, { hooks: 1 }, ]) {
    assert.equal(hasAnything(some({ agents: [], skills: 0, instructions: 0, hooks: 0, mcpServers: [], ...one })), true);
  }
});

test('declining (or dismissing) leaves every setting alone and is remembered', async () => {
  for (const answer of [NOT_NOW, null]) {
    const r = rig(answer);
    await r.m.onStart();
    assert.equal(r.settings.writes.length, 0);
    assert.equal(r.state.value, 'declined');
    assert.equal(r.m.on(), false);
    await r.m.onStart();
    assert.equal(r.modals.length, 1);
    assert.match(r.infos[0]!, /Turn on puts the blanket on/);
  }
});

test('Turn off lifts the blanket exactly and stays off across starts; Turn on puts it back', async () => {
  const r = rig();
  r.settings.values.set(AGENTS_KEY, { '.github/agents': true });
  const before = r.settings.snapshot();
  await r.m.onStart();
  assert.notDeepEqual(r.settings.snapshot(), before);
  const lifted = await r.m.turnOff();
  assert.deepEqual(r.settings.snapshot(), before, 'every setting back exactly');
  assert.equal(lifted.wasOn, true);
  assert.equal(r.state.value, 'off');
  assert.match(r.infos.at(-1)!, /back exactly as it was/);
  await r.m.onStart();
  assert.deepEqual(r.settings.snapshot(), before, 'still off after a restart');
  assert.equal(r.modals.length, 1);
  await r.m.turnOn();
  assert.ok(r.m.on());
  assert.equal(r.state.value, 'approved');
});

test('Turn off when the blanket was never on says so and changes nothing', async () => {
  const r = rig(NOT_NOW);
  await r.m.onStart();
  const res = await r.m.turnOff();
  assert.equal(res.wasOn, false);
  assert.match(r.infos.at(-1)!, /blanket was not on, so nothing changed/);
  assert.equal(r.settings.writes.length, 0);
});

test('Turn off names a setting it left because the person changed it', async () => {
  const r = rig();
  await r.m.onStart();
  r.settings.values.set(AGENTS_KEY, { mine: true });
  await r.m.turnOff();
  assert.match(r.infos.at(-1)!, new RegExp(`left as you have them.*${AGENTS_KEY}`));
});

test('Expose (Hardline) lifts the blanket and keeps it off; Turn on explains there is none to put on', async () => {
  const r = rig();
  await r.m.onStart();
  r.exposed.value = true;
  await r.m.onStart();
  assert.equal(r.m.on(), false, 'Hardline is the mechanism: no blanket on top of it');
  assert.equal(r.settings.snapshot()[AGENTS_KEY], undefined);
  await r.m.turnOn();
  assert.equal(r.m.on(), false);
  assert.match(r.infos.at(-1)!, /Hardline Mechanism/);
});

test('an integrated agent is mirrored and stays visible; un-integrating removes the copy; the original is untouched', async () => {
  const r = rig();
  await r.m.onStart();
  r.integrated.push('alpha');
  await r.m.integratedChanged();
  assert.deepEqual(r.fs.readdir('/home/u/.jobs/agents'), ['alpha.agent.md', 'jobs-dev.agent.md']);
  r.integrated.length = 0;
  await r.m.integratedChanged();
  assert.deepEqual(r.fs.readdir('/home/u/.jobs/agents'), ['jobs-dev.agent.md']);
  assert.equal(r.fs.readFile('/home/u/.copilot/agents/alpha.agent.md'), 'alpha');
});

test('an MCP server alone is nothing to suppress (VS Code has no user-level switch for it): no question, no write', async () => {
  const r = rig(PUT_ON, some({ agents: [], skills: 0, instructions: 0, hooks: 0, mcpServers: ['github'] }));
  await r.m.onStart();
  assert.equal(r.modals.length, 0);
  assert.equal(r.settings.writes.length, 0);
});

test('a VS Code that refuses a switch is told in the view, and the others still apply', async () => {
  const r = rig();
  r.settings.refuse.set('chat.hookFilesLocations', 'not a registered configuration');
  await r.m.onStart();
  assert.deepEqual(r.m.view().unsupported, ['chat.hookFilesLocations']);
  assert.ok(!r.m.view().suppressed.includes('hooks'));
  assert.ok(r.m.view().suppressed.includes('agents'));
});

test('the approval detail only lists what exists', () => {
  const d = approvalDetail(some({ agents: [], skills: 0, mcpServers: [] }));
  assert.ok(!d.includes('agents:') && !d.includes('skills:') && !d.includes('MCP servers you have'));
  assert.match(d, /instruction files: 1 found/);
});

test('isOn follows the snapshot file', async () => {
  const r = rig();
  await r.m.onStart();
  assert.ok(isOn(r.fs, fakePaths()));
});
