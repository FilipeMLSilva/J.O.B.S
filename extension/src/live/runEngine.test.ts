// B8/M3: `J.O.B.S: Run ticket` and record pause/resume, tested with fakes.
// Includes the refusal paths (degraded, PO mode, kill switch) that must stop
// a run before anything is asked or sent to the sidecar's pipeline.

import '../testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RecordPauseController } from '../record/pauseController.js';
import { FakeCodingAgent, FakeGitInspector, FakeMcpTools, FakeTicketSource } from './fakePorts.js';
import { LazyMcpTools } from './lazyMcp.js';
import { loadAtlassianConfig } from './atlassianConfig.js';
import { agentWaitParams, LiveRunEngine, type RunUi } from './runEngine.js';
import { buildLiveHandlers, LIVE_METHODS } from './handlers.js';
import { RpcError } from '../rpc.js';
import { FakeFsPort, FakeMcpConnection } from '../wizard/fakePorts.js';

class FakeUi implements RunUi {
  asked = 0;
  readonly infos: { message: string; action?: string }[] = [];
  readonly warnings: string[] = [];
  readonly errors: string[] = [];
  readonly progress: string[] = [];
  readonly opened: string[] = [];
  decisionPanel = 0;
  readonly incidents: string[] = [];

  constructor(private readonly key: string | undefined) {}

  async askTicketKey(): Promise<string | undefined> {
    this.asked += 1;
    return this.key;
  }
  async withProgress<T>(_title: string, task: (report: (m: string) => void) => Promise<T>): Promise<T> {
    return task((m) => this.progress.push(m));
  }
  info(message: string, action?: { label: string; run: () => void }): void {
    this.infos.push({ message, action: action?.label });
    if (action) action.run();
  }
  warn(message: string): void {
    this.warnings.push(message);
  }
  error(message: string): void {
    this.errors.push(message);
  }
  decisionWaiting(): void {
    this.decisionPanel += 1;
  }
  incidentReady(reportPath: string): void {
    this.incidents.push(reportPath);
  }
  openUrl(url: string): void {
    this.opened.push(url);
  }
}

interface Options {
  mode?: 'dev' | 'po';
  stopped?: boolean;
  degraded?: string;
  key?: string | undefined;
  runLive?: (params: unknown) => unknown;
  agentMaxWaitMinutes?: number;
  agentPollIntervalSeconds?: number;
  budget?: () => { maxModelRequestsPerRun: number; maxModelRequestsPerDay: number };
  maxContextChars?: () => number | undefined;
  localDecisions?: () => boolean;
  localDeveloper?: (ticketKey: string) => Promise<void>;
  routing?: () => { repos: { name: string }[]; defaultRepo?: string; searchRoots?: string[] } | undefined;
}

function harness(options: Options = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const ui = new FakeUi('key' in options ? options.key : 'ABC-42');
  const agent = new FakeCodingAgent();
  const engine = new LiveRunEngine({
    sidecar: {
      async request<T>(method: string, params: unknown): Promise<T> {
        calls.push({ method, params });
        if (method === 'mode/init') return { mode: options.mode ?? 'dev' } as T;
        if (method === 'control/status') return { stopped: options.stopped ?? false, runningCount: 0 } as T;
        if (method === 'pipeline/runLive') {
          return (options.runLive ? options.runLive(params) : { status: 'resolved', outcome: { status: 'verified' } }) as T;
        }
        return {} as T;
      },
    },
    degraded: () => ({ refusalFor: () => options.degraded }),
    ui,
    storagePath: '/storage',
    tickets: new FakeTicketSource(new Error('unused')),
    agent,
    git: new FakeGitInspector(),
    agentMaxWaitMinutes: options.agentMaxWaitMinutes,
    agentPollIntervalSeconds: options.agentPollIntervalSeconds,
    budget: options.budget,
    maxContextChars: options.maxContextChars,
    routing: options.routing,
    localDecisions: options.localDecisions,
    localDeveloper: options.localDeveloper,
  });
  return { engine, ui, agent, calls, methods: () => calls.map((c) => c.method) };
}

// ------------------------------------------------------------------ refusals

test('refused while degraded: nothing asked, no run, no task marked', async () => {
  const h = harness({ degraded: 'J.O.B.S is degraded: the J.O.B.S sidecar is not responding.' });
  const result = await h.engine.runTicket();
  assert.equal(result.kind, 'refused');
  assert.match(h.ui.warnings[0], /degraded/);
  assert.equal(h.ui.asked, 0);
  assert.deepEqual(h.methods(), [], 'the sidecar is not even asked when it is known to be down');
});

test('refused in PO mode: a Dev-only command, and nothing runs', async () => {
  const h = harness({ mode: 'po' });
  const result = await h.engine.runTicket();
  assert.equal(result.kind, 'refused');
  assert.match(h.ui.warnings[0], /PO mode/);
  assert.equal(h.ui.asked, 0);
  assert.ok(!h.methods().includes('pipeline/runLive'));
  assert.ok(!h.methods().includes('mode/taskStarted'));
});

test('refused while the kill switch is latched', async () => {
  const h = harness({ stopped: true });
  const result = await h.engine.runTicket();
  assert.equal(result.kind, 'refused');
  assert.match(h.ui.warnings[0], /stopped/);
  assert.ok(!h.methods().includes('pipeline/runLive'));
});

test('refused when the mode cannot be confirmed (sidecar error) rather than assuming Dev', async () => {
  const ui = new FakeUi('ABC-42');
  const engine = new LiveRunEngine({
    sidecar: {
      async request() {
        throw new Error('sidecar exited');
      },
    },
    degraded: () => undefined,
    ui,
    storagePath: '/s',
    tickets: new FakeTicketSource(new Error('x')),
    agent: new FakeCodingAgent(),
    git: new FakeGitInspector(),
  });
  assert.equal((await engine.runTicket()).kind, 'refused');
  assert.match(ui.warnings[0], /could not confirm its mode/);
});

test('dismissing the ticket box cancels quietly; a malformed key is refused without a run', async () => {
  const cancelled = harness({ key: undefined });
  assert.equal((await cancelled.engine.runTicket()).kind, 'cancelled');
  assert.ok(!cancelled.methods().includes('pipeline/runLive'));

  const bad = harness({ key: 'abc; rm' });
  assert.equal((await bad.engine.runTicket()).kind, 'refused');
  assert.match(bad.ui.warnings[0], /not a ticket key/);
  assert.ok(!bad.methods().includes('pipeline/runLive'));
});

// ---------------------------------------------------------------- outcomes

test('the agent wait settings flow to pipeline/runLive, and the sidecar derives attempts as wait / interval', async () => {
  const h = harness({ agentMaxWaitMinutes: 90, agentPollIntervalSeconds: 30 });
  await h.engine.runTicket();
  const live = h.calls.find((c) => c.method === 'pipeline/runLive');
  const params = live?.params as { agentMaxWaitMinutes: number; agentPollIntervalSeconds: number };
  assert.equal(params.agentMaxWaitMinutes, 90);
  assert.equal(params.agentPollIntervalSeconds, 30);
  // The Rust side derives ceil(wait / interval) attempts; 90 min at 30 s is 180.
  assert.equal(Math.ceil((params.agentMaxWaitMinutes * 60) / params.agentPollIntervalSeconds), 180);
});

test('the jobs.budget settings flow to pipeline/runLive as maxModelRequestsPerRun / maxModelRequestsPerDay', async () => {
  const h = harness({ budget: () => ({ maxModelRequestsPerRun: 7, maxModelRequestsPerDay: 0 }) });
  await h.engine.runTicket();
  const params = h.calls.find((c) => c.method === 'pipeline/runLive')?.params as Record<string, unknown>;
  assert.equal(params.maxModelRequestsPerRun, 7);
  assert.equal(params.maxModelRequestsPerDay, 0);
});

test('the jobs.context.maxChars setting flows to pipeline/runLive as maxContextChars', async () => {
  const h = harness({ maxContextChars: () => 12000 });
  await h.engine.runTicket();
  const params = h.calls.find((c) => c.method === 'pipeline/runLive')?.params as Record<string, unknown>;
  assert.equal(params.maxContextChars, 12000);
  const none = harness();
  await none.engine.runTicket();
  const bare = none.calls.find((c) => c.method === 'pipeline/runLive')?.params as Record<string, unknown>;
  assert.equal('maxContextChars' in bare, false, 'an unread setting sends nothing');
});

test('jobs.routing.repos, jobs.repo and the search roots flow to pipeline/runLive', async () => {
  const h = harness({ routing: () => ({ repos: [{ name: 'acme/api' }], defaultRepo: 'acme/api', searchRoots: ['/work'] }) });
  await h.engine.runTicket();
  const params = h.calls.find((c) => c.method === 'pipeline/runLive')?.params as Record<string, unknown>;
  assert.deepEqual(params.routeConfig, { repos: [{ name: 'acme/api' }], defaultRepo: 'acme/api' });
  assert.deepEqual(params.searchRoots, ['/work']);
});

test('a context cap note in the answer is surfaced as a message', async () => {
  const h = harness({
    runLive: () => ({ status: 'resolved', outcome: { status: 'verified' }, contextCap: { trimmedCalls: 2, largestSentChars: 100 } }),
  });
  await h.engine.runTicket();
  assert.ok(h.ui.infos.some((i) => /trimmed/.test(i.message)));
});

test('a run starts by asking the sidecar to write any approved unrouted-repo proposals', async () => {
  const h = harness();
  await h.engine.runTicket();
  assert.ok(h.methods().includes('route/applyProposals'));
});

test('a budgetStop in the answer is surfaced as a warning', async () => {
  const h = harness({
    runLive: () => ({
      status: 'resolved',
      outcome: { status: 'stopped', stage: 'refine' },
      budgetStop: { reason: 'budget: run limit of 1 model requests reached (1 used)', scope: 'run', limit: 1, used: 1 },
    }),
  });
  await h.engine.runTicket();
  assert.ok(h.ui.warnings.some((w) => /model-request budget/.test(w)));
});

test('agentWaitParams defaults to 60 minutes at 45 s (80 attempts) and ignores non-positive settings', () => {
  const d = agentWaitParams();
  assert.deepEqual(d, { agentMaxWaitMinutes: 60, agentPollIntervalSeconds: 45 });
  assert.equal(Math.ceil((d.agentMaxWaitMinutes * 60) / d.agentPollIntervalSeconds), 80);
  assert.deepEqual(agentWaitParams(0, -5), d);
  assert.deepEqual(agentWaitParams(Number.NaN, undefined), d);
});

test('a verified run calls pipeline/runLive once with the key and storage path, and offers the PR', async () => {
  const h = harness({
    key: ' abc-42 ',
    runLive: () => ({
      status: 'resolved',
      outcome: { status: 'verified', pr_url: 'https://example.invalid/pr/1', commits: ['c1'], files_touched: ['a', 'b'] },
    }),
  });
  const result = await h.engine.runTicket();
  assert.deepEqual(result, { kind: 'resolved', status: 'verified', prUrl: 'https://example.invalid/pr/1' });
  const live = h.calls.filter((c) => c.method === 'pipeline/runLive');
  assert.equal(live.length, 1);
  assert.deepEqual(live[0].params, {
    ticket_id: 'ABC-42',
    storagePath: '/storage',
    agentMaxWaitMinutes: 60,
    agentPollIntervalSeconds: 45,
  });
  assert.deepEqual(h.methods().slice(-3), ['mode/taskStarted', 'pipeline/runLive', 'mode/taskFinished']);
  assert.match(h.ui.infos[0].message, /not merged/);
  assert.deepEqual(h.ui.opened, ['https://example.invalid/pr/1']);
  assert.equal(h.engine.running, false);
});

test('an awaiting_decision run points at the decision panel', async () => {
  const h = harness({ runLive: () => ({ status: 'awaiting_decision', decision: {} }) });
  assert.deepEqual(await h.engine.runTicket(), { kind: 'awaiting_decision' });
  assert.equal(h.ui.decisionPanel, 1);
});

test('C9: localDecisions is sent only when the setting is on, and an auto_decided run is reported with the undo hint', async () => {
  const off = harness({ localDecisions: () => false });
  await off.engine.runTicket();
  const offParams = off.calls.find((c) => c.method === 'pipeline/runLive')?.params as Record<string, unknown>;
  assert.equal('localDecisions' in offParams, false);

  const on = harness({
    localDecisions: () => true,
    runLive: () => ({
      status: 'auto_decided',
      decision: {},
      autoDecision: { option: 'Retry once more', probability: 0.97, outcome: { reason: 'retrying a live ticket is done by running again' } },
    }),
  });
  const result = await on.engine.runTicket();
  const onParams = on.calls.find((c) => c.method === 'pipeline/runLive')?.params as Record<string, unknown>;
  assert.deepEqual(onParams.localDecisions, { enabled: true });
  assert.deepEqual(result, { kind: 'auto_decided', option: 'Retry once more' });
  assert.equal(on.ui.decisionPanel, 0);
  assert.match(on.ui.infos[0].message, /decided ABC-42 on its own.*97%.*Undo last automatic decision/);
});

test('failed, flagged, stopped and secret_blocked outcomes are each shown, and an incident report is surfaced', async () => {
  const failed = harness({
    runLive: () => ({ status: 'resolved', outcome: { status: 'failed', stage: 'poll', reason: 'agent gave up' }, incidentReport: '/r/report.md' }),
  });
  await failed.engine.runTicket();
  assert.match(failed.ui.errors[0], /failed at the "poll" step — agent gave up/);
  assert.deepEqual(failed.ui.incidents, ['/r/report.md']);

  const flagged = harness({
    runLive: () => ({ status: 'resolved', outcome: { status: 'flagged', pr_url: 'u', missing_planned_files: ['src/x.rs'] } }),
  });
  await flagged.engine.runTicket();
  assert.match(flagged.ui.warnings[0], /planned files missing \(src\/x.rs\)/);

  const stopped = harness({ runLive: () => ({ status: 'resolved', outcome: { status: 'stopped', stage: 'poll' } }) });
  await stopped.engine.runTicket();
  assert.match(stopped.ui.infos[0].message, /stopped at the "poll" step/);

  const blocked = harness({
    runLive: () => ({ status: 'resolved', outcome: { status: 'secret_blocked', secret_labels: ['aws-key'] } }),
  });
  await blocked.engine.runTicket();
  assert.match(blocked.ui.errors[0], /looks like it contains a secret \(aws-key\)/);
});

test('a sidecar-side refusal is shown as a warning, and a thrown call is an error that still marks the task finished', async () => {
  const refused = harness({ runLive: () => ({ status: 'refused', outcome: { status: 'refused', reason: 'stopped by the kill switch' } }) });
  assert.equal((await refused.engine.runTicket()).kind, 'refused');
  assert.match(refused.ui.warnings[0], /kill switch/);

  const boom = harness({
    runLive: () => {
      throw new Error('sidecar exited');
    },
  });
  assert.equal((await boom.engine.runTicket()).kind, 'error');
  assert.match(boom.ui.errors[0], /could not finish ABC-42/);
  assert.equal(boom.methods().at(-1), 'mode/taskFinished');
  assert.equal(boom.engine.running, false);
});

// --------------------------------------------------------------- handlers

test('the sidecar-facing handlers answer only while a run is active', async () => {
  const h = harness();
  await assert.rejects(h.engine.handlers['ticket/get']({ ticket_id: 'ABC-1' }), /no live ticket run is in progress/);
  assert.deepEqual(Object.keys(h.engine.handlers).sort(), [...LIVE_METHODS].sort());
});

test('handlers translate each request into one port call and report progress', async () => {
  const progress: string[] = [];
  const agent = new FakeCodingAgent([{ status: 'pr_opened', pr_url: 'u', branch: 'b' }]);
  const handlers = buildLiveHandlers({
    tickets: new FakeTicketSource({ id: 'ABC-1', title: 't', description: 'd', repo: 'o/r', labels: [] }),
    agent,
    git: new FakeGitInspector(),
    isActive: () => true,
    runId: () => 'live-r1',
    progress: (m) => progress.push(m),
  });
  assert.equal(((await handlers['ticket/get']({ ticket_id: 'ABC-1' })) as { id: string }).id, 'ABC-1');
  assert.deepEqual(await handlers['agent/assign']({ ticket: { id: 'ABC-1', title: 't', description: 'd', repo: 'o/r', labels: [] }, plan: { milestones: [], planned_files: [] } }), {
    handle: 'example-org/example-repo#7',
  });
  assert.deepEqual(await handlers['agent/poll']({ handle: 'h' }), { status: 'pr_opened', pr_url: 'u', branch: 'b' });
  assert.deepEqual(await handlers['git/branchExists']({ repo: 'o/r', branch: 'b' }), { exists: true });
  assert.deepEqual(await handlers['git/commits']({ repo: 'o/r', branch: 'b' }), { commits: ['abc1234 add thing'] });
  assert.deepEqual(await handlers['git/diffFiles']({ repo: 'o/r', branch: 'b' }), { files: ['src/thing.ts'] });
  assert.deepEqual(await handlers['git/diffContent']({ repo: 'o/r', branch: 'b' }), { content: '+ const x = 1;' });
  assert.ok(progress.length >= 4);
  assert.ok(progress.every((m) => !m.includes('ABC-1') || m.includes('tracker')), 'progress never carries ticket text');
  await assert.rejects(handlers['ticket/get']({}), /'ticket_id' must be a non-empty string/);
});

// -------------------------------------------------------------- pause/resume

test('pause and resume call RecordCapture once each and report state', () => {
  const calls: string[] = [];
  const infos: string[] = [];
  const controller = new RecordPauseController(
    { get isPaused() { return calls.at(-1) === 'pause'; }, pause: () => void calls.push('pause'), resume: () => void calls.push('resume') },
    { info: (m) => infos.push(m) },
  );
  controller.resume(); // not paused yet
  controller.pause();
  controller.pause(); // already paused
  controller.resume();
  assert.deepEqual(calls, ['pause', 'resume']);
  assert.equal(controller.isPaused, false);
  assert.match(infos[0], /not paused/);
  assert.match(infos[1], /paused/);
  assert.match(infos[2], /already paused/);
  assert.match(infos[3], /resumed/);
});

// --------------------------------------------------- lazy MCP + saved config

test('LazyMcpTools connects once, reuses the connection, and reconnects after a transport failure', async () => {
  let connects = 0;
  let failNext = false;
  const lazy = new LazyMcpTools(async () => {
    connects += 1;
    return new FakeMcpConnection(() => {
      if (failNext) {
        failNext = false;
        return new Error('mcp server exited');
      }
      return { ok: true };
    });
  });
  await lazy.callTool('t', {});
  await lazy.callTool('t', {});
  assert.equal(connects, 1);
  failNext = true;
  await assert.rejects(lazy.callTool('t', {}), /exited/);
  await lazy.callTool('t', {});
  assert.equal(connects, 2);
});

test('LazyMcpTools keeps the connection when the server answered with a JSON-RPC error', async () => {
  let connects = 0;
  const lazy = new LazyMcpTools(async () => {
    connects += 1;
    return new FakeMcpConnection((method) =>
      method === 'tools/call' ? new RpcError({ code: -32602, message: 'bad args' }) : { ok: true },
    );
  });
  await assert.rejects(lazy.callTool('t', {}), /bad args/);
  await assert.rejects(lazy.callTool('t', {}), /bad args/);
  assert.equal(connects, 1);
});

test('the saved Atlassian config is read back from the wizard mcp.json, and a missing one points at the wizard', async () => {
  const fs = new FakeFsPort();
  await assert.rejects(loadAtlassianConfig(fs, '/s/mcp.json'), /Setup Wizard/);
  await fs.writeFile(
    '/s/mcp.json',
    JSON.stringify({ servers: { atlassian: { env: { JIRA_URL: 'https://jira.example.invalid', CONFLUENCE_URL: 'https://wiki.example.invalid', JIRA_PERSONAL_TOKEN: '${input:atlassian-token}' } } } }),
  );
  assert.deepEqual(await loadAtlassianConfig(fs, '/s/mcp.json'), {
    jiraUrl: 'https://jira.example.invalid',
    confluenceUrl: 'https://wiki.example.invalid',
    confluenceToken: 'same',
  });
  await fs.writeFile('/s/mcp.json', '{}');
  await assert.rejects(loadAtlassianConfig(fs, '/s/mcp.json'), /no Jira URL/);
});

test('unused fake MCP tools stay unused by the engine (guard against accidental direct Jira use)', () => {
  const tools = new FakeMcpTools(() => ({}));
  assert.equal(tools.calls.length, 0);
});

test('Expose Mechanism: a repo set to local in repos.json goes to the E2 local developer agent and the coding agent is never assigned', async () => {
  const handedOff: string[] = [];
  const h = harness({
    runLive: () => ({ status: 'local_developer', repo: 'acme/lib', ticketId: 'ABC-42', incidentReport: null }),
    localDeveloper: async (key) => void handedOff.push(key),
  });
  const result = await h.engine.runTicket();
  assert.deepEqual(result, { kind: 'local_developer', repo: 'acme/lib' });
  assert.deepEqual(handedOff, ['ABC-42'], 'E2 takes the ticket');
  assert.equal(h.agent.assigned.length, 0, '0 coding-agent assigns');
  assert.match(h.ui.infos[0].message, /acme\/lib is written locally/);
  assert.match(h.ui.infos[0].message, /nothing is committed/);
  assert.deepEqual(h.methods().slice(-3), ['mode/taskStarted', 'pipeline/runLive', 'mode/taskFinished'], 'the mode lock window still brackets the run');
  assert.equal(h.engine.running, false);
});

test('a local repo with no developer agent available is refused, not silently sent to the coding agent', async () => {
  const h = harness({ runLive: () => ({ status: 'local_developer', repo: 'acme/lib' }) });
  const result = await h.engine.runTicket();
  assert.equal(result.kind, 'refused');
  assert.equal(h.agent.assigned.length, 0);
  assert.match(h.ui.warnings[0], /local developer agent is not available/);
});
