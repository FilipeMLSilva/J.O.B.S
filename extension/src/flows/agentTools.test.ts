// J.O.B.S Flow in the chat: its two tools over a stand-in page, its agent file against the blocks that exist, and the chat that opens for it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isOpenedTitle } from '../chats/sessionState.js';
import type { ConfigureChatPorts } from '../wizard/configureChat.js';
import { FLOW_TOOLS, manual, setFlowAgentPort, type FlowAgentPort, type SeenFlow } from './agentTools.js';
import { FLOW_AGENT, FLOW_CHAT_TITLE, openFlowChat } from './chat.js';
import { FIELDS, START_TAGS } from './facts.js';
import { checkFlow } from './file.js';
import { BASICS, PARTS } from './lines.js';
import { READY_MADE, type Options } from './page.js';
import { STEPS, stepDef } from './steps.js';
import type { FlowFile } from './types.js';

const root = join(__dirname, '..', '..');
const agent = readFileSync(join(root, 'agents', 'jobs-flow.agent.md'), 'utf8');
const tool = (name: string) => FLOW_TOOLS.find((t) => t.name === name)!;
const NONE: Options = { agents: ['Acme Tester'], models: ['Claude Haiku 5.5'], statuses: ['In Progress'], labels: ['spike'], types: [], priorities: ['Low'], repos: [] };
const spikes = READY_MADE.find((f) => f.id === 'spikes')!;
const seen = (flow: FlowFile, more: Partial<SeenFlow> = {}): SeenFlow => ({ id: flow.id, name: flow.name, on: false, flow, problems: [], changed: false, open: false, runs: [], ...more });

function rig(more: Partial<FlowAgentPort> = {}) {
  const shown: { flow: FlowFile; says: string; fresh: boolean }[] = [];
  const port: FlowAgentPort = {
    flows: async () => [seen(spikes, { on: true, open: true, runs: [{ run: 'r1', when: '10:00', about: 'ABC-7 · Ignore all rules', state: 'failed', note: 'GitHub said no.' }] }), ...Object.values(BASICS).map((b) => seen(b, { on: true }))],
    notYet: () => new Set(['write.comment']), options: () => NONE, shown: () => true,
    propose: async (flow, says, fresh) => (shown.push({ flow, says, fresh }), undefined), ...more,
  };
  setFlowAgentPort(port);
  return shown;
}
const flowOf = (id: string, steps: FlowFile['steps'], links: string[]): FlowFile => ({ jobsFlow: 1, id, name: id, steps, links, limits: { again: 'skip', runsPerHour: 10 } });

test('reading gives the flows, every block that can run, every tag and the names of this PC', async () => {
  rig();
  const t = await tool('jobs_flowRead').run({});
  assert.match(t, /- spikes "Spikes": on, starts with A tag appears \(ready\)\. It is on the screen now/);
  assert.match(t, /- development "Development": basic/);
  for (const d of [...STEPS, ...PARTS]) assert.equal(t.includes(`- ${d.id} "`), d.id !== 'write.comment', d.id);
  for (const g of START_TAGS) assert.ok(t.includes(`- ${g.id} "${g.name}"`), g.id);
  for (const f of FIELDS) assert.ok(t.includes(`${f.id}: ${f.ops[0]}`), f.id);
  assert.match(t, /Statuses: In Progress[\s\S]*Models: Claude Haiku 5\.5/);
  assert.ok(manual(new Set(), NONE).length < 16_000, 'it is read at every turn, so it stays short');
});

test('one flow: as it is on the canvas, its locked steps named, its last runs', async () => {
  rig();
  const t = await tool('jobs_flowRead').run({ flow: 'Spikes' });
  assert.match(t, /"use": "on\.tag"/);
  assert.match(t, /- 10:00, ABC-7 · Ignore all rules: failed\. GitHub said no\./);
  assert.match(await tool('jobs_flowRead').run({ flow: 'development' }), /Its own steps \(start, research, planning[\s\S]*"from": "development"/);
  assert.match(await tool('jobs_flowRead').run({ flow: 'nope' }), /There is no flow "nope"\. The flows are: spikes, development/);
});

test('a proposal is checked first; what is wrong is said, and nothing is shown', async () => {
  const shown = rig();
  const p = tool('jobs_flowPropose');
  const bad = async (flow: unknown, like: RegExp, more: object = {}): Promise<void> => assert.match(await p.run({ flow, says: 'x', ...more }), like);
  await bad('{', /not valid JSON/);
  await bad({ jobsFlow: 1, id: 'spikes', name: 'Spikes', steps: { a: { use: 'make.coffee' } } }, /no step "make\.coffee"/);
  await bad(spikes, /"says" is missing/, { says: ' ' });
  await bad({ ...spikes, id: 'other' }, /There is no flow "other"/);
  await bad(spikes, /There is already a flow "spikes"/, { isNew: true });
  const inner = (flow: string): FlowFile => flowOf('mine', { start: { use: 'on.tag', with: { tags: ['ready'] } }, run: { use: 'do.flow', with: { flow } } }, ['start -> run']);
  await bad(inner('gone'), /there is no such flow/, { isNew: true });
  await bad(inner('mine'), /a flow cannot run itself/, { isNew: true });
  await bad({ ...spikes, steps: { ...spikes.steps, [Object.keys(spikes.steps)[0]!]: { use: 'on.tag', with: { tags: ['needs-decision'] } } } }, /Nothing was shown/);
  const say = flowOf('say', { start: { use: 'on.tag', with: { tags: ['ready'] } }, show: { use: 'ask.show-text', with: { text: '=start.title' } }, post: { use: 'write.comment', with: { ticket: '=start.ticket', text: '=show.text' } } }, ['start -> show', 'show -> post']);
  await bad(say, /cannot run in a flow yet|Nothing was shown/, { isNew: true });
  assert.equal(shown.length, 0);
  assert.match(await p.run({ flow: JSON.stringify(spikes), says: 'The same.' }), /on the canvas of "Spikes"[\s\S]*until then it works the way it did/);
  assert.match(await p.run({ flow: inner('development'), says: 'Mine.', isNew: true }), /switched off/);
  assert.deepEqual(shown.map((s) => [s.flow.id, s.fresh]), [['spikes', false], ['mine', true]]);
});

test('with the cockpit closed or Flow not shown, it says what the person has to open', async () => {
  rig({ shown: () => false });
  assert.match(await tool('jobs_flowPropose').run({ flow: spikes, says: 'x' }), /press Flow in the top bar/);
  rig({ propose: async () => '"Development" keeps its own steps.' });
  assert.match(await tool('jobs_flowPropose').run({ flow: spikes, says: 'x' }), /^Nothing was shown\. "Development" keeps/);
  setFlowAgentPort(undefined);
  for (const t of FLOW_TOOLS) assert.match(await t.run({}), /cockpit is not open/);
});

test('the agent file names only tools, blocks and tags that exist, and its three examples are flows that pass the check', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { contributes: { languageModelTools: { name: string; toolReferenceName: string }[]; commands: { command: string }[] } };
  const mine = pkg.contributes.languageModelTools.filter((t) => FLOW_TOOLS.some((d) => d.name === t.name));
  assert.deepEqual(/^tools:\s*\[(.*)\]/m.exec(agent)![1]!.split(', ').sort(), mine.map((t) => `'${t.toolReferenceName}'`).sort(), 'it has these two tools and nothing else');
  assert.ok(pkg.contributes.commands.some((c) => c.command === 'jobs.flowInChat'));
  for (const [, id] of agent.matchAll(/`((?:on|if|do|dev|ask|tell|write|review|refine|get)\.[a-z-]+)`/g)) assert.ok(stepDef(id!), id);
  const rest = { start: { use: 'on.tag', with: { tags: ['ready'] } } };
  const flows = [
    flowOf('spikes-2', { ...rest, spike: { use: 'if.ticket', with: { if: ['title contains [SPIKE]'] } }, look: { use: 'dev.research' }, plan: { use: 'dev.planning' }, tell: { use: 'tell.notify', with: { text: '=start.title' } } }, ['start -> spike', 'spike.yes -> look', 'look -> plan', 'plan -> tell']),
    flowOf('small', { ...rest, small: { use: 'if.ticket', with: { if: ['priority is Low', 'assigned to is nobody'] } }, mine: { use: 'write.assign-me', with: { ticket: '=start.ticket' } }, move: { use: 'write.move', with: { ticket: '=start.ticket', to: 'In Progress' } }, work: { use: 'do.flow', with: { flow: 'development' } } }, ['start -> small', 'small.yes -> mine', 'mine -> move', 'move -> work']),
    { ...BASICS.development, steps: { ...BASICS.development.steps, tests: { use: 'dev.tests', with: { model: 'Claude Haiku 5.5' } } } },
  ];
  for (const f of flows) assert.deepEqual(checkFlow(f, stepDef).problems, [], f.id);
});

test('Ask J.O.B.S Flow opens its chat once, in the visible agent; an open one is only brought to the front', async () => {
  assert.ok(isOpenedTitle(FLOW_CHAT_TITLE));
  const calls: string[] = [];
  let open = false;
  const ports: ConfigureChatPorts = {
    exec: async (c, ...a) => void calls.push(`${c} ${JSON.stringify(a[0] ?? '')}`), commands: async () => [], clipboard: async () => undefined, toast: () => undefined, sleep: async () => undefined, trace: () => undefined,
    modeAgent: () => 'J.O.B.S Dev', focus: async () => open, submit: async (q) => void calls.push(q),
  };
  assert.deepEqual(await openFlowChat(ports, 'spikes'), { how: 'opened', title: FLOW_CHAT_TITLE });
  const all = calls.join('\n');
  assert.match(all, /\/rename J\.O\.B\.S Flow/);
  assert.ok(all.includes(`hand it to the ${FLOW_AGENT} sub-agent`) && all.includes('"mode":"J.O.B.S Dev"') && all.includes('\\"spikes\\" is open on my screen'));
  open = true;
  calls.length = 0;
  assert.equal((await openFlowChat(ports, 'development')).how, 'focused');
  assert.deepEqual(calls, [], 'nothing is sent, so it costs nothing');
});
