// Field bug 2026-10-16 (first use at work): after `@jobs /open`, the NEXT PLAIN message of the dedicated Review chat went to Copilot's default
// Agent, not to `@jobs`, so the handoff's context was never seen ("the Review chat lost context"). Every earlier test typed `@jobs`, so none
// could see it. The fix (the design notes): the chat opens IN a J.O.B.S agent (extension agents, `contributes.chatAgents`), which
// keeps its mode for every follow-up, and the handoff reaches it through the LM tool `jobs_handoffContext`. These pin the manifest, the opener,
// the tools, the mirror augmentation and the fallback setting.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { makeRig, type Rig } from '../../src/context/testRig';
import { HANDOFF_ROLES } from '../../src/context/types';
import { agentOpenerQuery, chatModeOf, chatTitle, HANDOFF_AGENT, HandoffThreads, openHandoffChat, type OpenPorts } from '../../src/handoff/chat';
import { FLOW_TOOLS } from '../../src/flows/agentTools';
import { agentForMode, HIDDEN_AGENTS, VISIBLE_AGENTS } from '../../src/chats/agents';
import { DEFAULT_MODE_SETTING, defaultAgentWrite } from '../../src/chats/defaultAgent';
import { acceptanceFrom, diffSummary, extrasText } from '../../src/handoff/context';
import { SETUP_TOOLS } from '../../src/lmtools/setupTools';
import { ITSM_TOOLS } from '../../src/lmtools/itsmTools';
import { ATLASSIAN_TOOLS } from '../../src/lmtools/atlassianTools';
import { AWS_TOOLS } from '../../src/lmtools/awsTools';
import { PO_TOOL_NAMES } from '../../src/po/actions/toolNames';
import { handoffContext, handoffNote, invokeGuarded, LM_TOOLS, type LmToolDeps } from '../../src/lmtools/core';
import { augmentAgent, HANDOFF_LINE, handoffToolRefs } from '../../src/roster/augment';
import { syncMirror } from '../../src/roster/blanket';
import { FakeFs, posixJoin } from '../../src/roster/fakePorts';

const root = path.join(__dirname, '..', '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
  contributes: {
    chatAgents?: { path: string }[];
    chatParticipants: { id: string; name: string; isSticky?: boolean }[];
    languageModelTools: { name: string; toolReferenceName: string; modelDescription: string; inputSchema: { properties: Record<string, unknown>; required: string[] } }[];
    configuration: { properties: Record<string, { default?: unknown; enum?: string[] }> } | { properties: Record<string, { default?: unknown; enum?: string[] }> }[];
  };
};
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
const frontMatter = (text: string): string => /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
const nameOf = (text: string): string => /^name:\s*(.+)$/m.exec(frontMatter(text))?.[1]?.trim() ?? '';
const settings = (): Record<string, { default?: unknown; enum?: string[] }> => {
  const c = manifest.contributes.configuration;
  return Object.assign({}, ...(Array.isArray(c) ? c : [c]).map((b) => b.properties));
};

// ---- the manifest ---------------------------------------------------------------------------------------------------------

const hidden = (text: string): boolean => /^user-invocable:\s*false\s*$/m.test(frontMatter(text));
const toolsOf = (text: string): string[] => [...(/^tools:\s*\[(.*)\]/m.exec(frontMatter(text))?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!);
/** Copilot's built-in tool sets (https://code.visualstudio.com/docs/agents/reference/custom-agent-file-reference#tools). */
const BUILTIN = new Set(['execute', 'read', 'edit', 'search', 'agent', 'web', 'todo']);
/** No tool is pending any more (the Analyst's consult tool is gone); kept so an agent may list a tool before it is declared. */
const PENDING = new Set<string>();
const LIVE_WRITES = ['jobsAwsWrite', 'jobsItsmComment', 'jobsItsmWorkNote', 'jobsItsmAssign', 'jobsItsmSetState', 'jobsItsmResolve', 'jobsItsmCreate'];

test('Of the J.O.B.S agents the manifest ships only J.O.B.S Dev and J.O.B.S PO are in the picker, the rest are hidden sub-agents', () => {
  const agents = manifest.contributes.chatAgents ?? [];
  const byName = new Map(
    agents.map((a) => {
      assert.ok(fs.existsSync(path.join(root, a.path)), `${a.path} exists`);
      const text = read(a.path);
      return [nameOf(text), text] as const;
    }),
  );
  assert.deepEqual([...byName.keys()].sort(), [...VISIBLE_AGENTS, ...HIDDEN_AGENTS].sort());
  assert.deepEqual([...byName].filter(([, t]) => !hidden(t)).map(([n]) => n).sort(), [...VISIBLE_AGENTS].sort());
  for (const name of HIDDEN_AGENTS) assert.ok(hidden(byName.get(name)!), `${name} is hidden from the picker`);
  for (const gone of ['jobs-itsm', 'jobs-aws', 'jobs-jira', 'jobs-confluence']) assert.ok(!fs.existsSync(path.join(root, 'agents', `${gone}.agent.md`)), `${gone} is retired`);
  // The sub-agents a visible agent may call are agents that exist.
  for (const [name, text] of byName) for (const a of [...(/^agents:\s*\[(.*)\]/m.exec(frontMatter(text))?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]!)) assert.ok(byName.has(a), `${name} names ${a}`);
});

test('the names openHandoffChat sends as `mode` are VISIBLE agents the manifest ships (VS Code 1.146 lists no hidden agent as a mode; a miss is silently ignored)', () => {
  const visible = new Set((manifest.contributes.chatAgents ?? []).map((a) => read(a.path)).filter((t) => !hidden(t)).map(nameOf));
  for (const name of Object.values(HANDOFF_AGENT)) assert.ok(visible.has(name!), `${name} is a visible agent`);
  assert.deepEqual(Object.keys(HANDOFF_AGENT).sort(), ['dev-writer', 'po-refiner', 'reviewer']);
  assert.equal(HANDOFF_AGENT.reviewer, 'J.O.B.S Dev', 'a review opens in J.O.B.S Dev, which hands it to J.O.B.S Review');
  assert.deepEqual([agentForMode('dev'), agentForMode('po'), agentForMode(undefined)], ['J.O.B.S Dev', 'J.O.B.S PO', 'J.O.B.S Dev']);
});

test('The default agent of new chats follows the mode, and never replaces a default the person chose', () => {
  assert.equal(DEFAULT_MODE_SETTING, 'chat.newSession.defaultMode');
  assert.equal(defaultAgentWrite(undefined, 'dev'), 'J.O.B.S Dev');
  assert.equal(defaultAgentWrite('', 'po'), 'J.O.B.S PO');
  assert.equal(defaultAgentWrite('J.O.B.S Dev', 'po'), 'J.O.B.S PO', 'a mode switch moves it');
  assert.equal(defaultAgentWrite('J.O.B.S PO', 'dev'), 'J.O.B.S Dev');
  assert.equal(defaultAgentWrite('J.O.B.S PO', 'po'), undefined, 'already right: nothing is written');
  for (const own of ['Plan', 'agent', 'My Reviewer']) assert.equal(defaultAgentWrite(own, 'po'), undefined, `${own} is the person's choice`);
  assert.equal(defaultAgentWrite(42, 'dev'), undefined);
});

test('roles: PO, the Researcher and the Planner never list a live write; the Developer executes; every listed tool exists', () => {
  const refs = new Set(manifest.contributes.languageModelTools.map((t) => t.toolReferenceName));
  for (const f of ['jobs-po', 'jobs-researcher', 'jobs-planner']) {
    const tools = toolsOf(read(`agents/${f}.agent.md`));
    assert.ok(tools.length > 0, `${f} has an explicit tools list`);
    for (const t of LIVE_WRITES) assert.ok(!tools.includes(t), `${f} does not list ${t}`);
  }
  for (const f of ['jobs-researcher']) assert.ok(!toolsOf(read(`agents/${f}.agent.md`)).some((t) => t === 'edit' || t === 'execute'), `${f} is read-only`);
  const dev = toolsOf(read('agents/jobs-developer.agent.md'));
  for (const t of [...LIVE_WRITES, 'edit', 'execute']) assert.ok(dev.includes(t), `the Developer lists ${t}`);
  for (const t of ['jobsAwsWhoAmI', 'jobsAwsRun', 'jobsAwsLogs']) assert.ok(toolsOf(read('agents/jobs-researcher.agent.md')).includes(t), `the Researcher reads AWS: ${t}`);
  for (const f of fs.readdirSync(path.join(root, 'agents'))) for (const t of toolsOf(read(`agents/${f}`))) assert.ok(BUILTIN.has(t) || refs.has(t) || PENDING.has(t), `${f}: ${t} is a built-in tool set or a declared tool`);
});

test('the Review agent has NO tools line (it keeps every Copilot ability); so has Dev; PO lists only tools that exist', () => {
  const review = read('agents/jobs-review.agent.md');
  const dev = read('agents/jobs-dev.agent.md');
  assert.doesNotMatch(frontMatter(review), /^tools\s*:/im, 'a tools: list is an ALLOW-LIST: it would take every other tool away');
  assert.doesNotMatch(frontMatter(dev), /^tools\s*:/im);
  const refs = new Set(manifest.contributes.languageModelTools.map((t) => t.toolReferenceName));
  const listed = toolsOf(read('agents/jobs-po.agent.md'));
  assert.ok(listed.includes('jobsHandoffContext') && listed.includes('jobsHandoffNote'));
  for (const t of listed) assert.ok(BUILTIN.has(t) || refs.has(t) || PENDING.has(t), `${t} is a declared tool reference`);
  // Every agent tells the model to load the handoff by tool, with the id from the first message.
  for (const f of ['jobs-review', 'jobs-dev', 'jobs-po']) assert.match(read(`agents/${f}.agent.md`), /jobsHandoffContext/, f);
  for (const f of ['jobs-review', 'jobs-dev', 'jobs-po']) assert.match(read(`agents/${f}.agent.md`), /jobsHandoffNote/, f);
});

test('the two handoff tools are declared, named like their definitions, and say they take a handoff id', () => {
  const declared = new Map(manifest.contributes.languageModelTools.map((t) => [t.name, t]));
  for (const [name, ref] of [['jobs_handoffContext', 'jobsHandoffContext'], ['jobs_handoffNote', 'jobsHandoffNote']] as const) {
    const t = declared.get(name);
    assert.ok(t, `${name} is declared`);
    assert.equal(t.toolReferenceName, ref);
    assert.match(t.modelDescription, /handoff id/i);
    assert.ok('handoff' in t.inputSchema.properties);
    assert.ok(LM_TOOLS.some((d) => d.name === name), `${name} has a definition`);
  }
  assert.deepEqual(declared.get('jobs_handoffNote')!.inputSchema.required, ['handoff', 'note']);
  // Every declared tool has a definition and the other way round.
  assert.deepEqual([...declared.keys()].sort(), [...LM_TOOLS, ...SETUP_TOOLS, ...FLOW_TOOLS, ...ITSM_TOOLS, ...ATLASSIAN_TOOLS, ...AWS_TOOLS].map((d) => d.name).concat(PO_TOOL_NAMES).sort()); // + the three read-only AWS tools and Dev's Planner-checked jobs_awsWrite; + the three read-only Jira/Confluence tools; + the Setup tools; 2.4.0 B2b: + the six ITSM tools; + the PO tools, from the registry (po/actions/registry.test.ts pins their schemas)
});

test('@jobs stays sticky (the fallback layer) and the route setting is declared: agent by default, participant allowed', () => {
  const jobs = manifest.contributes.chatParticipants.find((p) => p.id === 'jobs.chat');
  assert.equal(jobs?.isSticky, true, 'a manifest edit must not drop isSticky');
  const s = settings()['jobs.handoff.chatMode'];
  assert.ok(s, 'jobs.handoff.chatMode is declared');
  assert.equal(s.default, 'agent');
  assert.deepEqual(s.enum, ['agent', 'participant']);
});

// ---- the opener -----------------------------------------------------------------------------------------------------------

function openRig(): { ports: OpenPorts; calls: [string, ...unknown[]][]; toasts: string[] } {
  const calls: [string, ...unknown[]][] = [];
  const toasts: string[] = [];
  return {
    calls,
    toasts,
    ports: {
      exec: async (command, ...args) => void calls.push([command, ...args]),
      commands: async () => [],
      clipboard: async () => undefined,
      toast: (m) => void toasts.push(m),
      sleep: async () => undefined,
      trace: () => undefined,
    },
  };
}

test('agent route: new chat, /rename, then chat.open in the J.O.B.S agent with the handoff id, and NO @jobs anywhere', async () => {
  for (const [role, key, agent] of [['reviewer', 'ABC-2', 'J.O.B.S Dev'], ['dev-writer', 'ABC-101', 'J.O.B.S Dev'], ['po-refiner', 'ABC-101', 'J.O.B.S PO']] as const) {
    const o = openRig();
    const out = await openHandoffChat(o.ports, { role, key, id: 'h-1', goal: 'acme/widget-api#12', chatMode: 'agent' });
    const title = chatTitle(role, key);
    assert.deepEqual(o.calls.map((c) => c[0]), ['workbench.action.chat.newChat', 'workbench.action.chat.open', 'workbench.action.chat.open']);
    assert.deepEqual(o.calls[1]![1], { query: `/rename ${title}` });
    const open = o.calls[2]![1] as { mode: string; query: string };
    assert.equal(open.mode, agent);
    assert.ok(open.query.startsWith(`${title} (handoff h-1): load it with the jobs handoff tool`), open.query);
    assert.match(open.query, /jobsHandoffContext/);
    for (const c of o.calls) assert.doesNotMatch(JSON.stringify(c), /@jobs/, 'the first turn belongs to the agent, not to the participant');
    assert.deepEqual([out.ok, out.mode, out.agent], [true, 'agent', agent]);
    assert.equal(out.query, open.query);
  }
});

test('the opener carries the id even when two handoffs share a title (a tool cannot tell which chat calls it)', () => {
  assert.notEqual(agentOpenerQuery({ role: 'reviewer', key: 'PR-12', id: 'h-a' }), agentOpenerQuery({ role: 'reviewer', key: 'PR-12', id: 'h-b' }));
  assert.match(agentOpenerQuery({ role: 'reviewer', key: 'PR-12', id: 'h-reviewer-PR-12-x1' }), /\(handoff h-reviewer-PR-12-x1\)/);
});

test('the model selector rides on the agent open too (a host whose picker has no model)', async () => {
  const o = openRig();
  const sel = { vendor: 'copilot', id: 'claude-sonnet-5.5' };
  await openHandoffChat(o.ports, { role: 'reviewer', key: 'PR-12', id: 'h-1', chatMode: 'agent', modelSelector: sel });
  assert.deepEqual(o.calls.slice(1).map((c) => (c[1] as { modelSelector?: unknown }).modelSelector), [sel, sel]);
});

test('the fallback setting: "participant" is the 1.5.0 @jobs /open route; a bad value is the default; the agent route needs an id and a role with an agent', async () => {
  assert.equal(chatModeOf('participant'), 'participant');
  assert.equal(chatModeOf('agent'), 'agent');
  for (const junk of [undefined, '', 'Participant', 42, null]) assert.equal(chatModeOf(junk), 'agent', String(junk));
  const p = openRig();
  const outP = await openHandoffChat(p.ports, { role: 'reviewer', key: 'PR-12', id: 'h-1', goal: 'acme/widget-api#12', chatMode: 'participant' });
  assert.deepEqual(p.calls[2], ['workbench.action.chat.open', { query: '@jobs /open Review - PR-12 h-1 acme/widget-api#12' }]);
  assert.deepEqual([outP.mode, outP.agent], ['participant', undefined]);
  // No id: nothing to carry, so the @jobs route (which creates the handoff itself).
  const noId = openRig();
  const outN = await openHandoffChat(noId.ports, { role: 'reviewer', key: 'PR-12', chatMode: 'agent' });
  assert.equal(outN.mode, 'participant');
  assert.match((noId.calls[2]![1] as { query: string }).query, /^@jobs \/open /);
  // Checker and docs have no agent of their own.
  for (const role of HANDOFF_ROLES.filter((r) => !(r in HANDOFF_AGENT))) {
    const o = openRig();
    assert.equal((await openHandoffChat(o.ports, { role, key: 'ABC-1', id: 'h-9', chatMode: 'agent' })).mode, 'participant', role);
  }
});

// ---- the tools --------------------------------------------------------------------------------------------------------------

function threads(rig: Rig): HandoffThreads {
  return new HandoffThreads({ store: rig.store, now: () => rig.clock.t, templates: async () => rig.templates, transcripts: rig.transcripts, trace: (l) => void rig.trace.push(l) });
}

function toolDeps(rig: Rig, extra: Partial<LmToolDeps> = {}): LmToolDeps {
  const t = threads(rig);
  return {
    sidecar: { request: async <T>(m: string) => (m === 'control/status' ? { stopped: false } : { mode: 'dev' }) as T },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => '/w',
    reviewDraft: async () => ({ kind: 'error', message: 'x' }),
    inboxRefresh: async () => {
      throw new Error('unused');
    },
    handoffContext: async (id) => {
      const v = await t.open({ id: id ?? '' });
      return typeof v === 'string' ? v : v.context;
    },
    handoffNote: async (id, note) => t.note(id ?? '', note),
    trace: () => undefined,
    ...extra,
  };
}

test('jobs_handoffContext returns the handoff by id (brief, report), in both modes, and says what is wrong for an unknown id', async () => {
  const rig = makeRig();
  const v = (await threads(rig).open({ role: 'reviewer', key: 'PR-12', goal: 'acme/widget-api#12' })) as { id: string };
  const out = await invokeGuarded(handoffContext, { handoff: v.id }, toolDeps(rig));
  assert.match(out, /reviewer handoff PR-12/);
  assert.match(out, /HANDOFF_BRIEF/);
  assert.match(out, new RegExp(v.id));
  assert.match(await invokeGuarded(handoffContext, { handoff: 'h-nope' }, toolDeps(rig)), /No handoff h-nope is known/);
  assert.match(await invokeGuarded(handoffContext, {}, { ...toolDeps(rig), handoffContext: undefined }), /not available in this window/);
});

test('jobs_handoffContext is not cut at the 3000-character default of the other tools', async () => {
  const big = 'x'.repeat(8000);
  const out = await invokeGuarded(handoffContext, { handoff: 'h-1' }, { ...toolDeps(makeRig()), handoffContext: async () => big });
  assert.equal(out.length, 8000);
  // the cap is 24,000 (9,000 cut a 5-PR review before its criteria); the extras are sized to fit under it.
  const long = await invokeGuarded(handoffContext, { handoff: 'h-1' }, { ...toolDeps(makeRig()), handoffContext: async () => 'z'.repeat(20_000) });
  assert.equal(long.length, 20_000);
  const huge = await invokeGuarded(handoffContext, { handoff: 'h-1' }, { ...toolDeps(makeRig()), handoffContext: async () => 'y'.repeat(30_000) });
  assert.match(huge, /\[shortened to 24000 characters\]/);
});

test('jobs_handoffNote records a decision as ONE short entry on the handoff (no master decision since 2.0.0), writes the transcript, and refuses an empty note or an unknown handoff', async () => {
  const rig = makeRig();
  const v = (await threads(rig).open({ role: 'reviewer', key: 'PR-12', goal: 'a/b#1' })) as { id: string };
  const before = rig.store.get().decisions.length;
  const out = await invokeGuarded(handoffNote, { handoff: v.id, note: 'Verdict: request changes on the rate limit  (criterion 2).' }, toolDeps(rig));
  assert.match(out, /Recorded in the log of this handoff/);
  const ms = rig.store.get().handoffs[0]!.milestones.length;
  assert.equal(rig.store.get().decisions.length, before, 'the master decision list is retired: the note lives on the handoff');
  assert.match(rig.store.get().handoffs[0]!.milestones.at(-1)!.note, /Verdict: request changes on the rate limit \(criterion 2\)\./);
  assert.match(rig.store.get().handoffs[0]!.report, /Chat: Verdict: request changes/);
  assert.match(rig.transcripts.files.get(v.id) ?? '', /agent note/);
  assert.match(await invokeGuarded(handoffNote, { handoff: v.id }, toolDeps(rig)), /Needs a note/);
  assert.match(await invokeGuarded(handoffNote, { handoff: 'h-nope', note: 'x' }, toolDeps(rig)), /No handoff h-nope is known/);
  assert.equal(rig.store.get().handoffs[0]!.milestones.length, ms, 'a refused note adds nothing');
});

test('loading the handoff decides nothing: the master gets an entry only when the agent notes a decision', async () => {
  const rig = makeRig();
  const v = (await threads(rig).open({ role: 'reviewer', key: 'PR-12', goal: 'a/b#1' })) as { id: string };
  await invokeGuarded(handoffContext, { handoff: v.id }, toolDeps(rig));
  await invokeGuarded(handoffContext, { handoff: v.id }, toolDeps(rig));
  assert.equal(rig.store.get().decisions.length, 0);
});

test('acceptance criteria and the diff summary are read plainly, and bounded', () => {
  assert.deepEqual(acceptanceFrom('Intro\n\n## Acceptance Criteria\n\n- Limit is 100/min\n- [x] Logged\n1. Documented\n\n## Notes\n- not this'), ['Limit is 100/min', 'Logged', 'Documented']);
  assert.deepEqual(acceptanceFrom('## Acceptance Criteria\n\n## Notes\n- n\n\n**Acceptance criteria:**\n- real one'), ['real one'], 'an empty template heading does not hide a later section');
  assert.deepEqual(acceptanceFrom('nothing here'), []);
  const diff = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old\n+new\n+more\ndiff --git a/b.md b/b.md\n--- a/b.md\n+++ b/b.md\n@@ -1 +1 @@\n-x\n+y\n';
  assert.equal(diffSummary(diff), '2 files changed, +3 -2: src/a.ts (+2 -1), b.md (+1 -1)');
  assert.equal(diffSummary('not a diff'), '');
  assert.match(diffSummary(Array.from({ length: 20 }, (_, i) => `diff --git a/f${i} b/f${i}\n+x`).join('\n')), /and 5 more$/);
  assert.equal(extrasText({}), '');
  assert.match(extrasText({ acceptance: ['a'], diff: 'D' }), /^Acceptance criteria of the ticket:\n1\. a\n\nPull request diff summary: D$/);
});

// ---- the mirror -----------------------------------------------------------------------------------------------------------

const AGENT_TOOLS = "---\nname: alpha\ndescription: a\ntools: ['search', 'edit']\n---\nAlpha body\n";
const AGENT_NO_TOOLS = '---\nname: beta\ndescription: b\n---\nBeta body\n';

test('a mirrored agent that lists tools gets the two handoff tools and one instruction line under the mirror mark', () => {
  const out = augmentAgent(AGENT_TOOLS);
  assert.match(out, /^tools: \['search', 'edit', 'jobsHandoffContext', 'jobsHandoffNote'\]$/m);
  assert.ok(out.includes(`<!-- jobs:mirror -->\n${HANDOFF_LINE}\n`));
  assert.ok(out.startsWith('---\nname: alpha\ndescription: a\n'));
  assert.ok(out.includes('---\nAlpha body\n'), 'the body is kept');
  assert.equal(out.match(/jobs:mirror/g)?.length, 1);
});

test('a mirrored agent with NO tools line comes back byte for byte: adding one would take every other tool away', () => {
  assert.equal(augmentAgent(AGENT_NO_TOOLS), AGENT_NO_TOOLS);
  assert.equal(augmentAgent('just a body, no front matter\n'), 'just a body, no front matter\n');
  assert.equal(augmentAgent('---\nname: open\ntools: [a\n'), '---\nname: open\ntools: [a\n', 'a front matter that never closes is left alone');
});

test('the three spellings of tools: flow list, block list, one string; no duplicates; CRLF kept; the prefixed (clean) form when the extension id is known', () => {
  assert.match(augmentAgent("---\nname: a\ntools: []\n---\nb\n"), /^tools: \['jobsHandoffContext', 'jobsHandoffNote'\]$/m);
  assert.match(augmentAgent('---\nname: a\ntools:\n  - search\n  - edit\n---\nb\n'), /tools:\n {2}- search\n {2}- edit\n {2}- 'jobsHandoffContext'\n {2}- 'jobsHandoffNote'\n---/);
  assert.match(augmentAgent('---\nname: a\ntools: search, edit\n---\nb\n'), /^tools: \['search', 'edit', 'jobsHandoffContext', 'jobsHandoffNote'\]$/m);
  assert.match(augmentAgent("---\nname: a\ntools:\n  [ 'search',\n    'edit' ]\n---\nb\n"), /^tools:\n {2}\[ 'search',\n {4}'edit', 'jobsHandoffContext', 'jobsHandoffNote'\]$/m, 'a list that runs over several lines');
  const again = augmentAgent("---\nname: a\ntools: ['jobsHandoffContext']\n---\nb\n");
  assert.equal(again.match(/jobsHandoffContext/g)?.length, 1, 'a tool already listed is not added twice');
  assert.match(again, /'jobsHandoffNote'/);
  const crlf = augmentAgent(AGENT_TOOLS.replace(/\n/g, '\r\n'));
  assert.ok(!/(?<!\r)\n/.test(crlf), 'every line ending stays CRLF');
  assert.deepEqual(handoffToolRefs('pub.jobs'), ['pub.jobs/jobsHandoffContext', 'pub.jobs/jobsHandoffNote']);
  assert.match(augmentAgent(AGENT_TOOLS, 'pub.jobs'), /'pub.jobs\/jobsHandoffContext', 'pub.jobs\/jobsHandoffNote'\]/);
  assert.equal(augmentAgent("---\nname: a\ntools: ['pub.jobs/jobsHandoffContext', 'pub.jobs/jobsHandoffNote']\n---\nb\n", 'pub.jobs').match(/jobsHandoffNote/g)?.length, 1, 'recognised under its prefix');
});

test('syncMirror writes the augmented copy, never touches the original, and a second sync has nothing to do', () => {
  const f = new FakeFs();
  const dir = '/home/u/.copilot/agents';
  const mirror = '/home/u/.jobs/agents';
  f.writeFile(`${dir}/alpha.agent.md`, AGENT_TOOLS);
  f.writeFile(`${dir}/beta.agent.md`, AGENT_NO_TOOLS);
  f.writeFile(`${dir}/jobs-dev.agent.md`, "---\nname: J.O.B.S Dev\ntools: ['jobsPlanTicket']\n---\nDev\n");
  const input = { userAgentsDir: dir, mirrorDir: mirror, integrated: ['alpha', 'beta'], toolPrefix: 'pub.jobs', join: posixJoin };
  const r = syncMirror(f, input);
  assert.deepEqual(r.written, ['alpha.agent.md', 'beta.agent.md', 'jobs-dev.agent.md']);
  assert.equal(f.readFile(`${dir}/alpha.agent.md`), AGENT_TOOLS, 'the original is byte-identical');
  assert.equal(f.readFile(`${dir}/beta.agent.md`), AGENT_NO_TOOLS);
  assert.match(f.readFile(`${mirror}/alpha.agent.md`)!, /'pub.jobs\/jobsHandoffContext'/);
  assert.match(f.readFile(`${mirror}/jobs-dev.agent.md`)!, /jobsPlanTicket', 'pub.jobs\/jobsHandoffContext'/, "J.O.B.S's own mirrored agents get them too");
  assert.equal(f.readFile(`${mirror}/beta.agent.md`), AGENT_NO_TOOLS, 'no tools line: still no tools line');
  assert.deepEqual(syncMirror(f, input), { written: [], removed: [] });
  // The user edits the original: the next sync follows it.
  f.writeFile(`${dir}/alpha.agent.md`, AGENT_TOOLS.replace('Alpha body', 'Alpha body v2'));
  assert.deepEqual(syncMirror(f, input).written, ['alpha.agent.md']);
});

// "J.O.B.S Reviewer" became J.O.B.S Self-Reviewer: it checks only J.O.B.S's OWN change (the worktree the Developer changed, before
// Validation / Commit & Push), called by J.O.B.S Dev and the Developer. J.O.B.S Review checks other people's pull requests itself. "J.O.B.S Setup"
// became J.O.B.S Configuration. Every agent prefers the best Claude model (Opus, then Sonnet), in VS Code's `model:` list syntax.
test('roster: the Self-Reviewer is merged into J.O.B.S Review (self mode), J.O.B.S Configuration, and Review no longer hands off to a reviewer', () => {
  assert.ok(!fs.existsSync(path.join(root, 'agents', 'jobs-reviewer.agent.md')));
  assert.ok(!fs.existsSync(path.join(root, 'agents', 'jobs-setup.agent.md')));
  assert.ok(!fs.existsSync(path.join(root, 'agents', 'jobs-self-reviewer.agent.md')));
  assert.equal(nameOf(read('agents/jobs-configuration.agent.md')), 'J.O.B.S Configuration');
  assert.match(read('agents/jobs-review.agent.md'), /Self mode\.[\s\S]*OWN change/);
  const agentsOf = (f: string): string[] => [...(/^agents:\s*\[(.*)\]/m.exec(frontMatter(read(f)))?.[1] ?? '').matchAll(/'([^']+)'/g)].map((x) => x[1]!);
  assert.ok(agentsOf('agents/jobs-dev.agent.md').includes('J.O.B.S Review'));
  assert.deepEqual(agentsOf('agents/jobs-developer.agent.md'), ['J.O.B.S Review']);
  assert.ok(toolsOf(read('agents/jobs-developer.agent.md')).includes('agent'));
  const review = read('agents/jobs-review.agent.md');
  assert.ok(agentsOf('agents/jobs-review.agent.md').length > 0, 'Review names the sub-agents it may call');
  assert.doesNotMatch(review, /Reviewer/);
  for (const f of fs.readdirSync(path.join(root, 'agents'))) assert.doesNotMatch(read(`agents/${f}`), /J\.O\.B\.S (Reviewer|Setup\b(?! Wizard))/, f);
});

// Opus costs the most: only the agents that plan (the Planner) or judge tests (Testing) ask for it. The chats the person opens (Dev, PO) conduct
// and run on Sonnet; the pipeline they call picks its own model per step.
const OPUS_AGENTS = new Set(['jobs-planner.agent.md', 'jobs-testing.agent.md']);
test('models: the Planner and Testing prefer Claude Opus (Sonnet as backup), every other agent Claude Sonnet (qualified `<model> (copilot)` names)', () => {
  for (const f of fs.readdirSync(path.join(root, 'agents'))) {
    const m = /^model:\s*(.*)$/m.exec(frontMatter(read(`agents/${f}`)))?.[1];
    assert.equal(m, OPUS_AGENTS.has(f) ? "['Claude Opus 5.5 (copilot)', 'Claude Sonnet 5.5 (copilot)']" : "['Claude Sonnet 5.5 (copilot)']", f);
  }
});

test('names: every agent file name starts with "J.O.B.S ", every agents: list names one, and no Analyst agent exists', () => {
  const names = fs.readdirSync(path.join(root, 'agents')).map((f) => nameOf(read(`agents/${f}`)));
  for (const n of names) assert.match(n, /^J\.O\.B\.S \S/, n);
  for (const n of [...VISIBLE_AGENTS, ...HIDDEN_AGENTS]) assert.match(n, /^J\.O\.B\.S \S/, n);
  for (const f of fs.readdirSync(path.join(root, 'agents'))) for (const a of [...(/^agents:\s*\[(.*)\]/m.exec(frontMatter(read(`agents/${f}`)))?.[1] ?? '').matchAll(/'([^']+)'/g)].map((x) => x[1]!)) assert.match(a, /^J\.O\.B\.S /, `${f} names ${a}`);
  assert.deepEqual(names.filter((n) => / Analyst$/.test(n)), [], 'no Analyst');
  assert.ok(!HIDDEN_AGENTS.includes('J.O.B.S AWS Analyst'));
  for (const sys of ['AWS', 'ITSM', 'GitHub', 'Jira']) {
    assert.ok(!HIDDEN_AGENTS.includes(`J.O.B.S ${sys} Analyst`), `${sys}: deprecated`);
    assert.ok(!names.includes(`J.O.B.S ${sys} Analyst`), `${sys}: no agent file`);
  }
});
