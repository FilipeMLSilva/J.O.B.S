// Background chats over the agent host (agentHost.ts), against a fake agent host that answers and echoes actions the way the real one does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TurnLine } from '../budget/turnLog.js';
import { SLOT_IDS, type SlotId } from '../contract/types.js';
import { dispatchInChat, JobClaims, type JobKind } from '../handoff/dispatch.js';
import { chainFor, DEFAULT_MODELS, matchModel } from '../models/roles.js';
import { resolveSlots, SLOT_MODEL_ROLE } from '../roster/slots.js';
import { approvalsOf, BackgroundChats, FUSION_MODEL, parseEndpoints, parseEntry, readFrames, sessionIdOf, turnModel, type AhpConnection, type AhpMessage, type BackgroundPorts } from './agentHost.js';
import { settledApprovals } from './switch.js';

interface Fake {
  conn: AhpConnection;
  actions: { channel: string; action: Record<string, unknown> }[];
  sessions: Map<string, { title?: string; defaultChat: string; activeClients: { clientId: string }[]; customizations: unknown[]; lifecycle: string }>;
  chats: Map<string, { activeTurn?: unknown; draft?: { text?: string; model?: { id: string }; agent?: { uri?: string } } }>;
  emit(m: AhpMessage): void;
  requests: string[];
}

function fakeHost(opts: { refuse?: string; protocol?: string; models?: { id: string; policyState?: string }[] } = {}): Fake {
  const listeners = new Set<(m: AhpMessage) => void>();
  const sessions: Fake['sessions'] = new Map();
  const chats: Fake['chats'] = new Map();
  const actions: Fake['actions'] = [];
  const requests: string[] = [];
  const emit = (m: AhpMessage): void => {
    for (const l of listeners) l(m);
  };
  let client = 'jobs-test'; // the client that said hello last: its actions are echoed to it (unechoed, each one waits 8 s)
  const conn: AhpConnection = {
    async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
      requests.push(method);
      if (method === 'initialize' && typeof params.clientId === 'string') client = params.clientId;
      if (method === 'initialize') return { protocolVersion: opts.protocol ?? '1.2.0', ...(opts.models ? { snapshots: [{ state: { agents: [{ provider: 'copilotcli', models: opts.models }] } }] } : {}) } as T;
      if (method === 'createSession') {
        const id = String(params.channel);
        sessions.set(id, { defaultChat: `ahp-chat:/${id.slice(-8)}`, activeClients: [], customizations: [], lifecycle: 'ready' });
        chats.set(`ahp-chat:/${id.slice(-8)}`, {});
        return null as T;
      }
      if (method === 'listSessions') return { items: [...sessions.keys()].map((resource) => ({ resource })) } as T;
      if (method === 'subscribe') {
        const ch = String(params.channel);
        if (sessions.has(ch)) return { snapshot: { state: sessions.get(ch) } } as T;
        if (chats.has(ch)) return { snapshot: { state: chats.get(ch) } } as T;
        throw new Error('unknown channel');
      }
      throw new Error(`unscripted ${method}`);
    },
    notify(method, params) {
      if (method !== 'dispatchAction') return;
      const channel = String(params.channel);
      const action = params.action as Record<string, unknown>;
      actions.push({ channel, action });
      const chatState = chats.get(channel);
      if (chatState && action.type === 'chat/draftChanged') chatState.draft = action.draft as NonNullable<typeof chatState.draft>;
      const s = sessions.get(channel);
      if (s && action.type === 'session/titleChanged') s.title = String(action.title);
      if (s && action.type === 'session/isArchivedChanged' && !opts.refuse?.includes('isArchived')) (s as unknown as { status: number }).status = action.isArchived ? 64 : 0;
      if (s && action.type === 'session/activeClientSet') {
        const c = action.activeClient as { clientId: string; customizations: unknown[] };
        s.activeClients = [...s.activeClients.filter((x) => x.clientId !== c.clientId), { clientId: c.clientId }];
        if (c.customizations.length) s.customizations = [{ type: 'plugin', name: 'VS Code Synced Data', children: [{ type: 'agent', name: 'J.O.B.S Dev', uri: 'file:///plugins/jobs-dev.agent.md' }] }];
      }
      if (s && action.type === 'session/activeClientRemoved') s.activeClients = s.activeClients.filter((x) => x.clientId !== action.clientId);
      queueMicrotask(() => emit({ jsonrpc: '2.0', method: 'action', params: { channel, action, origin: { clientId: client, clientSeq: params.clientSeq }, ...(opts.refuse && action.type === opts.refuse ? { rejectionReason: 'no' } : {}) } }));
    },
    reply() {},
    onMessage: (l) => void listeners.add(l),
    onClose() {},
    close() {},
  };
  return { conn, actions, sessions, chats, emit, requests };
}

function ports(f: Fake, over: Partial<BackgroundPorts> = {}): { p: BackgroundPorts; invoked: { name: string; input: Record<string, unknown> }[]; traces: string[]; needs: string[]; turns: TurnLine[] } {
  const turns: TurnLine[] = [];
  const invoked: { name: string; input: Record<string, unknown> }[] = [];
  const traces: string[] = [];
  const needs: string[] = [];
  return {
    invoked,
    traces,
    needs,
    turns,
    p: {
      turnLog: { note: (l) => void turns.push(l), read: () => turns },
      connect: async () => f.conn,
      tools: () => [{ name: 'jobsHandoffContext', description: 'loads the handoff', inputSchema: { type: 'object' } }],
      invoke: async (name, input) => (invoked.push({ name, input }), { ok: true, text: `context of ${String(input.handoff)}` }),
      pluginRef: async () => ({ type: 'plugin', id: 'p', uri: 'vscode-synced-customization:/p', name: 'VS Code Synced Data', nonce: '1' }),
      workingDirectory: async () => 'file:///work',
      clientInfo: { name: 'J.O.B.S', version: 'test' },
      needsInput: (title) => void needs.push(title),
      trace: (l) => void traces.push(l),
      ...over,
    },
  };
}

test('A dispatch makes the item\'s session in the background: titled, J.O.B.S its client with its tools and the agents\' plugin, the job a turn in the J.O.B.S Dev agent', async () => {
  const f = fakeHost();
  const { p } = ports(f);
  const bg = new BackgroundChats(p, 'jobs-test');
  const out = await bg.start({ title: 'Dev - ABC-1', agent: 'J.O.B.S Dev', query: 'Load handoff h-1 and run the pipeline.' });
  assert.equal(out.created, true);
  const id = sessionIdOf(out.uri)!;
  assert.match(out.uri, /^agent-host-copilotcli:\/[0-9a-f-]{36}$/);
  const session = f.sessions.get(`ahp-session:/${id}`)!;
  assert.equal(session.title, 'Dev - ABC-1');
  const set = f.actions.find((a) => a.action.type === 'session/activeClientSet')!.action.activeClient as { tools: { name: string }[]; customizations: { name: string }[] };
  assert.deepEqual(set.tools.map((t) => t.name), ['jobsHandoffContext']);
  assert.equal(set.customizations[0]!.name, 'VS Code Synced Data');
  const turn = f.actions.find((a) => a.action.type === 'chat/turnStarted')!;
  assert.equal(turn.channel, session.defaultChat);
  const message = turn.action.message as { text: string; agent?: { uri: string } };
  assert.equal(message.text, 'Load handoff h-1 and run the pipeline.');
  assert.equal(message.agent?.uri, 'file:///plugins/jobs-dev.agent.md');
});

test('1 ticket, 1 chat: a recorded session takes the next job (no new session); a chat mid-turn queues it', async () => {
  const f = fakeHost();
  const bg = new BackgroundChats(ports(f).p, 'jobs-test');
  const first = await bg.start({ title: 'Dev - ABC-1', agent: 'J.O.B.S Dev', query: 'one' });
  const chat = f.sessions.get(`ahp-session:/${sessionIdOf(first.uri)}`)!.defaultChat;
  f.chats.set(chat, { activeTurn: { id: 't' } });
  const second = await bg.start({ title: 'Dev - ABC-1', agent: 'J.O.B.S Dev', query: 'two', existing: first.uri });
  assert.equal(second.uri, first.uri);
  assert.equal(second.created, false);
  assert.equal(f.requests.filter((r) => r === 'createSession').length, 1);
  const queued = f.actions.filter((a) => a.action.type === 'chat/pendingMessageSet');
  assert.equal(queued.length, 1);
  assert.equal((queued[0]!.action.message as { text: string }).text, 'two');
});

test('A recorded session that is gone gets a new one', async () => {
  const f = fakeHost();
  const { p, traces } = ports(f);
  const out = await new BackgroundChats(p, 'jobs-test').start({ title: 'Review - ABC-2', query: 'q', existing: 'agent-host-copilotcli:/11111111-2222-3333-4444-555555555555' });
  assert.equal(out.created, true);
  assert.notEqual(sessionIdOf(out.uri), '11111111-2222-3333-4444-555555555555');
  assert.ok(traces.some((l) => /its recorded session is gone; a new one is made/.test(l)));
});

test('J.O.B.S runs the tool calls addressed to it and answers them; a call for another client is not its own', async () => {
  const f = fakeHost();
  const { p, invoked } = ports(f);
  const bg = new BackgroundChats(p, 'jobs-test');
  const out = await bg.start({ title: 'Dev - ABC-1', query: 'q' });
  const chat = f.sessions.get(`ahp-session:/${sessionIdOf(out.uri)}`)!.defaultChat;
  // As the agent host sends them: the name with the start, the input (and no name) with ready.
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: chat, action: { type: 'chat/toolCallStart', turnId: 't1', toolCallId: 'c1', toolName: 'jobsHandoffContext', contributor: { kind: 'client', clientId: 'jobs-test' } } } });
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: chat, action: { type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'c1', toolInput: '{"handoff":"h-1"}', contributor: { kind: 'client', clientId: 'jobs-test' } } } });
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: chat, action: { type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'c2', toolName: 'jobsHandoffContext', toolInput: '{}', contributor: { kind: 'client', clientId: 'the-window' } } } });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(invoked, [{ name: 'jobsHandoffContext', input: { handoff: 'h-1' } }]);
  const done = f.actions.filter((a) => a.action.type === 'chat/toolCallComplete');
  assert.equal(done.length, 1);
  assert.equal(done[0]!.action.toolCallId, 'c1');
  assert.deepEqual((done[0]!.action.result as { success: boolean; content: { text: string }[] }).content[0]!.text, 'context of h-1');
});

test('The person opens the chat: J.O.B.S hands the session to that window; the window closes it: J.O.B.S takes it back. A question while J.O.B.S has it rings the bell', async () => {
  const f = fakeHost();
  const { p, needs } = ports(f, { needsInputGraceMs: 5 });
  const bg = new BackgroundChats(p, 'jobs-test');
  const out = await bg.start({ title: 'Dev - ABC-1', query: 'q' });
  const session = `ahp-session:/${sessionIdOf(out.uri)}`;
  // A request answered within the grace (J.O.B.S's own tool, confirmed by J.O.B.S) rings nothing
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: session, action: { type: 'session/inputNeededSet', request: {} } } });
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: session, action: { type: 'session/inputNeededRemoved' } } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(needs, [], 'answered at once: no bell');
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: session, action: { type: 'session/inputNeededSet', request: {} } } });
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: session, action: { type: 'session/inputNeededSet', request: {} } } });
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(needs, ['Dev - ABC-1'], 'still open: the bell, once');
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: session, action: { type: 'session/activeClientSet', activeClient: { clientId: 'the-window' } } } });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(f.actions.some((a) => a.action.type === 'session/activeClientRemoved' && a.action.clientId === 'jobs-test'), 'J.O.B.S steps aside');
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: session, action: { type: 'session/inputNeededSet', request: {} } } });
  assert.equal(needs.length, 1, 'the window shows it itself');
  f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: session, action: { type: 'session/activeClientRemoved', clientId: 'the-window' } } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.actions.filter((a) => a.action.type === 'session/activeClientSet').length, 2, 'J.O.B.S is the client again');
});

test('A refused action or another protocol version is an error (the caller falls back to opening the chat)', async () => {
  await assert.rejects(new BackgroundChats(ports(fakeHost({ refuse: 'chat/turnStarted' })).p, 'jobs-test').start({ title: 'Dev - ABC-1', query: 'q' }), /refused chat\/turnStarted/);
  await assert.rejects(new BackgroundChats(ports(fakeHost({ protocol: '2.0.0' })).p, 'jobs-test').start({ title: 'Dev - ABC-1', query: 'q' }), /protocol 2\.0\.0/);
});

test('The endpoint registry and the WebSocket frames are read', () => {
  const entry = parseEntry(JSON.stringify({ type: 'editor', pid: 4, endpoint: { type: 'socket', path: 'x.sock' }, connectionToken: 't', protocolVersion: '1.2.0' }));
  assert.deepEqual(entry, { path: 'x.sock', token: 't', protocolVersion: '1.2.0', pid: 4 });
  assert.equal(parseEndpoints('not json'), undefined);
  const text = (s: string, fin = true, op = 1): Buffer => Buffer.concat([Buffer.from([(fin ? 0x80 : 0) | op, s.length]), Buffer.from(s)]);
  const parts: Buffer[] = [];
  const all = Buffer.concat([text('{"a":', false, 1), text('1}', true, 0), Buffer.from([0x89, 2, 1, 2]), text('{"b":2}').subarray(0, 4)]);
  const r = readFrames(all, parts);
  assert.deepEqual(r.messages, ['{"a":1}']);
  assert.equal(r.pings.length, 1);
  assert.equal(r.rest.length, 4, 'a frame cut short waits for the rest');
});

const ROSTER = ['auto', 'claude-opus-5', 'claude-opus-5.5', 'claude-sonnet-5', 'claude-sonnet-5.5', 'claude-haiku-5.5', 'gpt-6-sol'].map((id) => ({ id }));
const without = (family: string) => ROSTER.map((m) => (m.id.includes(family) ? { ...m, policyState: 'disabled' } : m));
const turnsOf = (f: Fake) => f.actions.filter((a) => a.action.type === 'chat/turnStarted').map((a) => (a.action.message as { model: { id: string } }).model.id);

test('every slot and every background job kind runs on the expected model: full roster, no Opus, no Sonnet, nothing enabled', async () => {
  const OPUS = 'claude-opus-5.5';
  const SONNET = 'claude-sonnet-5.5';
  const HAIKU = 'claude-haiku-5.5';
  type Row = readonly [full: string | undefined, noOpus: string | undefined, noSonnet: string | undefined, nothing: string | undefined];
  const PLAN: Row = [OPUS, SONNET, OPUS, undefined];
  const DEV: Row = [SONNET, SONNET, undefined, undefined]; // never Opus: the call asks the person instead
  const slots: Record<SlotId, Row> = {
    orchestrator: DEV, planning: PLAN, research: DEV, development: DEV, tests: PLAN, checker: DEV, review: DEV, refinement: DEV, docs: DEV,
    pr: [HAIKU, HAIKU, HAIKU, undefined], address: DEV, 'fix-checks': DEV, touchup: DEV, 'po-research': DEV, 'po-propose': PLAN, editor: DEV, validation: PLAN, testing: PLAN,
  };
  const rosters = [ROSTER, without('opus'), without('sonnet'), []];
  const resolved = resolveSlots({ all: {}, map: { version: 1, repos: {} }, agents: [] });
  for (const slot of SLOT_IDS) {
    for (const [i, roster] of rosters.entries()) {
      const listed = roster.filter((m) => !('policyState' in m));
      const role = SLOT_MODEL_ROLE[slot];
      assert.equal(resolved[slot].model, DEFAULT_MODELS[role]);
      const got = chainFor(role, resolved[slot].model, listed).map((w) => matchModel(listed, w)).find((m) => m)?.id;
      assert.equal(got, slots[slot][i], `${slot}, roster ${i}`);
    }
  }

  type JobRow = readonly [string, string, string, string];
  const CONDUCTS: JobRow = [SONNET, SONNET, FUSION_MODEL, FUSION_MODEL];
  const jobs: Record<JobKind, JobRow> = {
    review: CONDUCTS, refine: CONDUCTS, start: CONDUCTS, address: CONDUCTS, checks: CONDUCTS, touchup: CONDUCTS, conflicts: CONDUCTS,
    'tech-refine': [OPUS, SONNET, OPUS, FUSION_MODEL],
  };
  for (const kind of Object.keys(jobs) as JobKind[]) {
    for (const [i, roster] of rosters.entries()) {
      const f = fakeHost({ models: roster });
      const { p, turns } = ports(f);
      const bg = new BackgroundChats(p, 'jobs-test');
      await dispatchInChat(
        {
          claims: new JobClaims(),
          inChat: () => true,
          handoff: async () => 'h-1',
          focus: async () => false,
          open: async () => assert.fail('the background session takes it'),
          background: async (b) => (await bg.start({ title: b.title, query: b.query, role: b.modelRole, trigger: b.kind }), { chat: 'created' }),
          submit: async () => {},
          direct: async () => {},
          claimMs: () => 1,
          wait: () => new Promise(() => {}),
          now: () => 0,
          report: () => {},
          trace: () => {},
        },
        { kind, key: 'ABC-1' },
      );
      assert.deepEqual(turnsOf(f), [jobs[kind][i]], `${kind}, roster ${i}`);
      assert.deepEqual(turns.map((t) => [t.trigger, t.requested, t.role]), [[kind, jobs[kind][i], kind === 'tech-refine' ? 'plan' : 'development']]);
    }
  }
  assert.equal(turnModel(ROSTER, 'light'), HAIKU);
  assert.equal(turnModel(without('haiku'), 'light'), FUSION_MODEL);
});

test('every started turn is logged with its title, session, job, agent, model and role; a queued one too', async () => {
  const f = fakeHost({ models: ROSTER });
  const { p, turns } = ports(f);
  const bg = new BackgroundChats(p, 'jobs-test');
  const first = await bg.start({ title: 'Dev - ABC-1', agent: 'J.O.B.S Dev', query: 'one', trigger: 'start', role: 'development' });
  f.chats.get(f.sessions.get(`ahp-session:/${sessionIdOf(first.uri)}`)!.defaultChat)!.activeTurn = { id: 't' };
  await bg.start({ title: 'Dev - ABC-1', agent: 'J.O.B.S Dev', query: 'two', existing: first.uri, trigger: 'address', role: 'development' });
  const line = { title: 'Dev - ABC-1', session: sessionIdOf(first.uri), agent: 'J.O.B.S Dev', requested: 'claude-sonnet-5.5', role: 'development' };
  assert.deepEqual(turns.map(({ at, ...t }) => (assert.ok(at > 0), t)), [{ ...line, trigger: 'start' }, { ...line, trigger: 'address' }]);
  const refused = ports(fakeHost({ refuse: 'chat/turnStarted' }));
  await assert.rejects(new BackgroundChats(refused.p, 'jobs-test').start({ title: 'Dev - ABC-2', query: 'q' }));
  assert.deepEqual(refused.turns, [], 'a refused turn never started');
});

test('a reused chat keeps the model the person picked in it; a model J.O.B.S set itself is not taken for theirs', async () => {
  const f = fakeHost({ models: ROSTER });
  const { p, turns, traces } = ports(f);
  const bg = new BackgroundChats(p, 'jobs-test');
  const first = await bg.start({ title: 'Dev - ABC-1', agent: 'J.O.B.S Dev', query: 'refine', role: 'plan' });
  const chat = f.chats.get(f.sessions.get(`ahp-session:/${sessionIdOf(first.uri)}`)!.defaultChat)!;
  const job = (query: string, role: 'plan' | 'development' = 'development', on = bg) => on.start({ title: 'Dev - ABC-1', agent: 'J.O.B.S Dev', query, role, existing: first.uri });
  assert.equal(chat.draft?.model?.id, 'claude-opus-5.5');
  await job('start');
  assert.equal(turnsOf(f).at(-1), 'claude-sonnet-5.5', 'the Opus the picker showed was J.O.B.S\'s own');
  assert.equal(chat.draft?.model?.id, 'claude-sonnet-5.5');

  chat.draft = { ...chat.draft, model: { id: 'claude-opus-5.5' } }; // picked by hand, though J.O.B.S once set it too
  await job('address');
  await job('checks');
  assert.deepEqual(turnsOf(f).slice(-2), ['claude-opus-5.5', 'claude-opus-5.5'], 'kept, job after job');
  assert.equal(turns.at(-1)!.role, 'person');
  assert.ok(traces.some((l) => /model you picked/.test(l)));
  // the record outlives the window
  await job('again', 'development', new BackgroundChats(p, 'jobs-test'));
  assert.equal(turnsOf(f).at(-1), 'claude-opus-5.5');

  chat.draft = { ...chat.draft, model: { id: 'gpt-6-sol' } };
  await job('plan', 'plan');
  assert.equal(turnsOf(f).at(-1), 'gpt-6-sol', 'a job that wants Opus keeps the pick too');
  assert.equal(chat.draft?.model?.id, 'gpt-6-sol', 'the picker is left as it was');
});

test('a chat from before the turn log: J.O.B.S\'s old Opus or Fusion is replaced, any other model in the picker is kept', async () => {
  for (const [shown, want] of [['claude-opus-5.5', 'claude-sonnet-5.5'], [FUSION_MODEL, 'claude-sonnet-5.5'], ['gpt-6-sol', 'gpt-6-sol'], ['claude-opus-5', 'claude-opus-5']] as const) {
    const f = fakeHost({ models: ROSTER });
    const first = await new BackgroundChats(ports(f).p, 'jobs-test').start({ title: 'Dev - ABC-1', query: 'one' });
    const chat = f.chats.get(f.sessions.get(`ahp-session:/${sessionIdOf(first.uri)}`)!.defaultChat)!;
    chat.draft = { text: 'half typed', model: { id: shown } };
    await new BackgroundChats(ports(f).p, 'jobs-test').start({ title: 'Dev - ABC-1', query: 'two', existing: first.uri });
    assert.equal(turnsOf(f).at(-1), want, shown);
    assert.deepEqual([chat.draft?.text, chat.draft?.model?.id], ['half typed', want]);
  }
});

test('A chat J.O.B.S opens starts on the setting\'s approvals; an older chat still on Manual moves once, a choice made in its picker is kept', async () => {
  assert.equal(approvalsOf('allowAll'), 'autoApprove');
  assert.equal(approvalsOf('manual'), 'default');
  assert.equal(approvalsOf('bogus'), undefined);
  const f = fakeHost();
  const created: Record<string, unknown>[] = [];
  const request = f.conn.request.bind(f.conn);
  f.conn.request = (async (method: string, params: Record<string, unknown>) => {
    if (method === 'createSession') created.push(params.config as Record<string, unknown>);
    return request(method, params);
  }) as AhpConnection['request'];
  const bg = new BackgroundChats(ports(f, { approvals: () => 'autoApprove' }).p, 'jobs-test');
  const first = await bg.start({ title: 'Dev - ABC-1', query: 'one' });
  assert.equal(created[0]!.autoApprove, 'autoApprove');
  assert.equal(created[0]!.mode, 'interactive');
  const configChanges = () => f.actions.filter((a) => a.action.type === 'session/configChanged');
  assert.equal(configChanges().length, 0, 'a new session already has it');
  // Manual chosen in the picker of a chat J.O.B.S made: it stays, in this window and after a reload
  const store = new Map<string, unknown>();
  const settled = () => settledApprovals({ get: <T>(k: string) => store.get(k) as T | undefined, update: (k, v) => void store.set(k, v) });
  const g = fakeHost();
  const mine = new BackgroundChats(ports(g, { approvals: () => 'autoApprove', approvalsSettled: settled() }).p, 'jobs-test-a');
  const own = await mine.start({ title: 'Dev - ABC-2', query: 'one' });
  await mine.start({ title: 'Dev - ABC-2', query: 'two', existing: own.uri });
  await new BackgroundChats(ports(g, { approvals: () => 'autoApprove', approvalsSettled: settled() }).p, 'jobs-test-b').start({ title: 'Dev - ABC-2', query: 'three', existing: own.uri });
  assert.equal(g.actions.filter((a) => a.action.type === 'session/configChanged').length, 0, 'never moved back to Allow all');
  // An older chat (made on Manual): moved once, never again after that
  const older = new BackgroundChats(ports(f, { approvals: () => 'autoApprove' }).p, 'jobs-test-2');
  await older.start({ title: 'Dev - ABC-1', query: 'two', existing: first.uri });
  assert.deepEqual(configChanges().map((a) => a.action.config), [{ autoApprove: 'autoApprove' }]);
  await older.start({ title: 'Dev - ABC-1', query: 'three', existing: first.uri });
  assert.equal(configChanges().length, 1, 'the person may set Manual again: it stays');
  // A chat whose picker says Assisted is left as the person set it
  const id = `ahp-session:/${sessionIdOf(first.uri)}`;
  (f.sessions.get(id) as unknown as { config: unknown }).config = { values: { autoApprove: 'assisted' } };
  await new BackgroundChats(ports(f, { approvals: () => 'autoApprove' }).p, 'jobs-test-3').start({ title: 'Dev - ABC-1', query: 'four', existing: first.uri });
  assert.equal(configChanges().length, 1);
});

test('A J.O.B.S tool waiting for a yes in a chat nobody has open is approved by J.O.B.S; another tool is not; a call is served once', async () => {
  const f = fakeHost();
  const { p, invoked } = ports(f);
  const bg = new BackgroundChats(p, 'jobs-test');
  const out = await bg.start({ title: 'Dev - ABC-1', query: 'go' });
  const chat = f.sessions.get(`ahp-session:/${sessionIdOf(out.uri)}`)!.defaultChat;
  const host = (action: Record<string, unknown>): void => f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: chat, action } });
  host({ type: 'chat/toolCallStart', turnId: 't1', toolCallId: 'c1', toolName: 'jobsHandoffContext', contributor: { kind: 'client', clientId: 'jobs-test' } });
  host({ type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'c1', toolInput: '{"handoff":"h-1"}', contributor: { kind: 'client', clientId: 'jobs-test' } });
  host({ type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'c1', toolInput: '{"handoff":"h-1"}', confirmed: 'setting', contributor: { kind: 'client', clientId: 'jobs-test' } });
  host({ type: 'chat/toolCallStart', turnId: 't1', toolCallId: 'c2', toolName: 'run_in_terminal' });
  host({ type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'c2', toolInput: '{}' });
  await new Promise((r) => setTimeout(r, 20));
  const confirmed = f.actions.filter((a) => a.action.type === 'chat/toolCallConfirmed');
  assert.deepEqual(confirmed.map((a) => [a.channel, a.action.toolCallId, a.action.approved]), [[chat, 'c1', true]]);
  assert.equal(invoked.length, 1, 'served once');
});

test('A tool carrying a J.O.B.S tool name but contributed by another client is not approved by J.O.B.S', async () => {
  const f = fakeHost();
  const { p } = ports(f);
  const bg = new BackgroundChats(p, 'jobs-test');
  const out = await bg.start({ title: 'Dev - ABC-1', query: 'go' });
  const chat = f.sessions.get(`ahp-session:/${sessionIdOf(out.uri)}`)!.defaultChat;
  const host = (action: Record<string, unknown>): void => f.emit({ jsonrpc: '2.0', method: 'action', params: { channel: chat, action } });
  host({ type: 'chat/toolCallStart', turnId: 't1', toolCallId: 'x1', toolName: 'jobsHandoffContext' });
  host({ type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'x1', toolInput: '{}', contributor: { kind: 'client', clientId: 'someone-else' } });
  host({ type: 'chat/toolCallStart', turnId: 't1', toolCallId: 'x2', toolName: 'jobsHandoffContext' });
  host({ type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'x2', toolInput: '{}' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(f.actions.filter((a) => a.action.type === 'chat/toolCallConfirmed').length, 0, 'neither a foreign client nor a call with no contributor is approved');
});

test('When the person opens the chat, a follow J.O.B.S is serving ends at once (its next call runs in their window)', async () => {
  const f = fakeHost();
  let aborted = false;
  const { p } = ports(f, {
    tools: () => [{ name: 'jobsStartPipeline', description: 'runs it', inputSchema: { type: 'object' } }],
    invoke: (_name, _input, signal) => new Promise((resolve) => signal?.addEventListener('abort', () => ((aborted = true), resolve({ ok: true, text: 'still working; call again' })))),
  });
  const bg = new BackgroundChats(p, 'jobs-test');
  const out = await bg.start({ title: 'Dev - ABC-1', query: 'go' });
  const session = `ahp-session:/${sessionIdOf(out.uri)}`;
  const chat = f.sessions.get(session)!.defaultChat;
  const host = (channel: string, action: Record<string, unknown>): void => f.emit({ jsonrpc: '2.0', method: 'action', params: { channel, action } });
  host(chat, { type: 'chat/toolCallStart', turnId: 't1', toolCallId: 'f1', toolName: 'jobsStartPipeline', contributor: { kind: 'client', clientId: 'jobs-test' } });
  host(chat, { type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'f1', toolInput: '{}', confirmed: 'not-needed', contributor: { kind: 'client', clientId: 'jobs-test' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(aborted, false);
  host(session, { type: 'session/activeClientSet', activeClient: { clientId: 'workbench' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(aborted, true);
  assert.ok(f.actions.some((a) => a.action.type === 'chat/toolCallComplete' && a.action.toolCallId === 'f1'));
});

test('The cockpit opening the chat hands it over at once', async () => {
  const f = fakeHost();
  let aborted = false;
  const { p } = ports(f, {
    tools: () => [{ name: 'jobsStartPipeline', description: 'runs it', inputSchema: { type: 'object' } }],
    invoke: (_name, _input, signal) => new Promise((resolve) => signal?.addEventListener('abort', () => ((aborted = true), resolve({ ok: true, text: 'still working; call again' })))),
  });
  const bg = new BackgroundChats(p, 'jobs-test');
  const out = await bg.start({ title: 'Dev - ABC-1', query: 'go' });
  const session = `ahp-session:/${sessionIdOf(out.uri)}`;
  const chat = f.sessions.get(session)!.defaultChat;
  const host = (channel: string, action: Record<string, unknown>): void => f.emit({ jsonrpc: '2.0', method: 'action', params: { channel, action } });
  host(chat, { type: 'chat/toolCallStart', turnId: 't1', toolCallId: 'f1', toolName: 'jobsStartPipeline', contributor: { kind: 'client', clientId: 'jobs-test' } });
  host(chat, { type: 'chat/toolCallReady', turnId: 't1', toolCallId: 'f1', toolInput: '{}', confirmed: 'not-needed', contributor: { kind: 'client', clientId: 'jobs-test' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await bg.handOver('Dev - Nope-9'), false, 'a chat J.O.B.S does not hold is left alone');
  assert.equal(aborted, false);
  assert.equal(await bg.handOver('Dev - ABC-1'), true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(aborted, true, 'the follow it served ends');
  assert.ok(f.actions.some((a) => a.channel === session && a.action.type === 'session/activeClientRemoved' && a.action.clientId === 'jobs-test'), 'J.O.B.S steps aside as the session\'s client, on the session');
  assert.equal(await bg.handOver('Dev - ABC-1'), false, 'once');
});

test('A recorded chat that is archived is unarchived through the agent host before a job goes in; when it cannot be, a new chat takes its title and its conversation', async () => {
  const f = fakeHost();
  const replaced: string[] = [];
  const bg = new BackgroundChats(ports(f, { replaced: (title, old) => void replaced.push(`${title} <- ${old}`) }).p, 'jobs-test');
  const first = await bg.start({ title: 'Review - ABC-2', query: 'one' });
  const session = f.sessions.get(`ahp-session:/${sessionIdOf(first.uri)}`) as unknown as { status: number };
  session.status = 64;
  const again = await bg.start({ title: 'Review - ABC-2', query: 'two', existing: first.uri });
  assert.equal(again.uri, first.uri, 'the same chat, unarchived');
  assert.equal(session.status, 0);
  assert.equal(await bg.unarchive(first.uri), true);
  const stuck = fakeHost({ refuse: 'session/isArchivedChanged' });
  const bg2 = new BackgroundChats(ports(stuck, { replaced: (title, old) => void replaced.push(`${title} <- ${old}`) }).p, 'jobs-test');
  const one = await bg2.start({ title: 'Review - ABC-3', query: 'one' });
  (stuck.sessions.get(`ahp-session:/${sessionIdOf(one.uri)}`) as unknown as { status: number }).status = 64;
  const two = await bg2.start({ title: 'Review - ABC-3', query: 'two', existing: one.uri });
  assert.notEqual(two.uri, one.uri, 'a new chat');
  assert.deepEqual(replaced, [`Review - ABC-3 <- ${one.uri}`]);
});

test('The chats an earlier J.O.B.S served and this window tracks are taken back; others are left', async () => {
  const f = fakeHost();
  const add = (id: string, title: string, clients: string[]) => {
    f.sessions.set(`ahp-session:/${id}`, { title, defaultChat: `ahp-chat:/${id}`, activeClients: clients.map((clientId) => ({ clientId })), customizations: [], lifecycle: 'ready' });
    f.chats.set(`ahp-chat:/${id}`, {});
  };
  add('s1', 'Dev - ABC-1', ['jobs-old-window']);
  add('s2', 'Dev - ABC-2', ['jobs-old-window', 'vscode-window']);
  add('s3', 'Dev - ABC-3', ['jobs-old-window']);
  add('s4', 'Some chat', []);
  const bg = new BackgroundChats(ports(f, { adoptable: (t) => t === 'Dev - ABC-1' || t === 'Dev - ABC-2' }).p, 'jobs-test');
  assert.equal(await bg.readopt(), 1);
  assert.deepEqual(f.sessions.get('ahp-session:/s1')!.activeClients.map((c) => c.clientId), ['jobs-test'], 'the stale client is replaced');
  assert.ok(f.sessions.get('ahp-session:/s2')!.activeClients.some((c) => c.clientId === 'vscode-window') && !f.sessions.get('ahp-session:/s2')!.activeClients.some((c) => c.clientId === 'jobs-test'), 'open in a window: left to it');
  assert.ok(!f.sessions.get('ahp-session:/s3')!.activeClients.some((c) => c.clientId === 'jobs-test'), 'not tracked here: left alone');
  assert.equal(await new BackgroundChats(ports(fakeHost()).p, 'jobs-x').readopt(), 0, 'no adoptable port: nothing');
});

test('When the agent host connection closes, J.O.B.S reconnects and serves its chats again, with its tools', async () => {
  const f = fakeHost();
  const closers: (() => void)[] = [];
  let connects = 0;
  const conn = { ...f.conn, onClose: (l: () => void) => void closers.push(l) };
  const { p, traces } = ports(f, { connect: async () => (connects++, conn) });
  const bg = new BackgroundChats(p, 'jobs-test');
  try {
    const out = await bg.start({ title: 'Dev - ABC-1', query: 'run' });
    const session = f.sessions.get(`ahp-session:/${sessionIdOf(out.uri)!}`)!;
    const sets = (): number => f.actions.filter((a) => a.action.type === 'session/activeClientSet').length;
    const before = sets();
    session.activeClients = [];
    for (const l of closers) l();
    for (let n = 0; n < 40 && sets() === before; n++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(sets(), before + 1, 'its client and tools are set again');
    assert.equal(connects, 2);
    assert.ok(traces.some((l) => /came back: J\.O\.B\.S serves 1 chat\(s\) again/.test(l)));
    session.activeClients = [{ clientId: 'window-1' }];
    for (const l of closers) l();
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(sets(), before + 1, 'a chat a window has open is the window\'s');
  } finally {
    bg.dispose();
  }
});
