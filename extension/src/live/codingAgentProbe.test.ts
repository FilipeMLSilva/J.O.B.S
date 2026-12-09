// J1/J2: the hosted coding agent is checked against the host before anything is assigned. A GitHub
// Enterprise host often has no `copilot` assignable actor; then nothing is created and the run ends in
// the "Use the local developer agent" decision (the Rust side keys on NO_CODING_AGENT_PREFIX).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GuardedRunner, SUGGESTED_ACTORS_QUERY, refusalFor } from './allowList.js';
import { CodingAgentProbe, GhCodingAgent, MemoryProbeStore, NO_CODING_AGENT_PREFIX } from './codingAgent.js';
import { codeWrittenByParams, normalizeCodeWrittenBy } from './devParams.js';
import { FixedStopCheck, RecordingRunner, RecordingSleeper } from './fakePorts.js';
import type { PlanDto, TicketDto } from './ports.js';

const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
const actors = (...logins: string[]) => ok(JSON.stringify({ data: { repository: { suggestedActors: { nodes: logins.map((login) => ({ login })) } } } }));

const ticket: TicketDto = { id: 'ABC-123', title: 'Add a health check', description: 'Touch `src/health.ts`.', repo: '<host>/acme/widget-app', labels: [] };
const hostTicket: TicketDto = { ...ticket, repo: 'ghe.example.com/acme/widget-app' };
const plan: PlanDto = { milestones: [{ name: 'Implement', breakpoint: 'files exist' }], planned_files: ['src/health.ts'] };

function agentWith(responder: (args: string[]) => { code: number; stdout: string; stderr: string } | undefined, clock = { now: 0 }, ttlMs = 1000) {
  const runner = new RecordingRunner((_c, args) => responder(args));
  const probe = new CodingAgentProbe(new GuardedRunner(runner), new MemoryProbeStore(), ttlMs, () => clock.now);
  const agent = new GhCodingAgent(new GuardedRunner(runner), new RecordingSleeper(), new FixedStopCheck(false), { probe });
  return { agent, runner, clock };
}

test('no copilot actor on the host: assign fails with the marker the decision gate keys on, and nothing is created', async () => {
  const { agent, runner } = agentWith((args) => (args[0] === 'api' ? actors('octocat', 'monalisa') : undefined));
  await assert.rejects(agent.assign(hostTicket, plan, 'live-r1'), (e: Error) => e.message.startsWith(NO_CODING_AGENT_PREFIX) && /ghe\.example\.com offers no copilot actor/.test(e.message));
  assert.equal(runner.calls.length, 1, 'only the probe ran: no issue list, no issue create');
});

test('the probe uses the slug and --hostname on every call, and the one read-only query', async () => {
  const { agent, runner } = agentWith((args) => (args[0] === 'api' ? actors('copilot-swe-agent') : args[1] === 'list' ? ok('[]') : ok('https://ghe.example.com/acme/widget-app/issues/7\n')));
  const { handle } = await agent.assign(hostTicket, plan, 'live-r1');
  assert.equal(handle, 'ghe.example.com/acme/widget-app#7');
  assert.deepEqual(runner.calls[0].args, ['api', 'graphql', '--hostname', 'ghe.example.com', '-f', `query=${SUGGESTED_ACTORS_QUERY}`, '-F', 'owner=acme', '-F', 'name=widget-app']);
  assert.match(SUGGESTED_ACTORS_QUERY, /suggestedActors\(capabilities:\[CAN_BE_ASSIGNED\]/);
  // Every other gh call carries the host inside the one --repo slug.
  for (const c of runner.calls.slice(1)) assert.equal(c.args[c.args.indexOf('--repo') + 1], 'ghe.example.com/acme/widget-app');
});

test('a bare repo name is refused before gh is asked anything (J2)', async () => {
  const { agent, runner } = agentWith(() => undefined);
  await assert.rejects(agent.assign({ ...ticket, repo: 'widget-app' }, plan, 'live-r1'), /refused/);
  assert.equal(runner.calls.length, 0);
});

test('the answer is recorded with an expiry: asked once within it, asked again after it', async () => {
  const clock = { now: 0 };
  const { agent, runner } = agentWith((args) => (args[0] === 'api' ? actors('octocat') : undefined), clock, 1000);
  await assert.rejects(agent.assign(hostTicket, plan, 'live-r1'), /no coding agent/);
  clock.now = 999;
  await assert.rejects(agent.assign(hostTicket, plan, 'live-r1'), /no coding agent/);
  assert.equal(runner.calls.filter((c) => c.args[0] === 'api').length, 1, 'cached within the expiry');
  clock.now = 1000;
  await assert.rejects(agent.assign(hostTicket, plan, 'live-r1'), /no coding agent/);
  assert.equal(runner.calls.filter((c) => c.args[0] === 'api').length, 2, 'asked again once it expired');
});

test('a probe that cannot tell is a plain error naming the cause, never "no coding agent"', async () => {
  const { agent } = agentWith((args) => (args[0] === 'api' ? { code: 1, stdout: '', stderr: 'HTTP 401: bad credentials' } : undefined));
  await assert.rejects(agent.assign(hostTicket, plan, 'live-r1'), (e: Error) => !e.message.startsWith(NO_CODING_AGENT_PREFIX) && /could not check who can be assigned issues on ghe\.example\.com.*401/.test(e.message));
});

test('the allow-list admits only the probe on gh api graphql', () => {
  const probe = ['api', 'graphql', '--hostname', 'ghe.example.com', '-f', `query=${SUGGESTED_ACTORS_QUERY}`, '-F', 'owner=acme', '-F', 'name=widget-app'];
  assert.equal(refusalFor('gh', probe), undefined);
  assert.match(refusalFor('gh', ['api', 'graphql', '--hostname', 'h.example.com', '-f', 'query=mutation{x}', '-F', 'owner=a', '-F', 'name=b']) ?? '', /assignable-actors probe/);
  assert.match(refusalFor('gh', ['api', 'graphql', '-f', `query=${SUGGESTED_ACTORS_QUERY}`]) ?? '', /assignable-actors probe/);
  assert.match(refusalFor('gh', probe.map((a) => (a === 'ghe.example.com' ? '--evil' : a))) ?? '', /assignable-actors probe/);
});

test('jobs.dev.codeWrittenBy defaults to local and only an explicit coding-agent opts out; the live panel wires the probe', () => {
  assert.equal(normalizeCodeWrittenBy(undefined), 'local');
  assert.equal(normalizeCodeWrittenBy('nonsense'), 'local');
  assert.deepEqual(codeWrittenByParams(() => 'coding-agent'), { codeWrittenBy: 'coding-agent' });
  assert.deepEqual(codeWrittenByParams(), {});
  const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
  assert.equal(pkg.contributes.configuration.properties['jobs.dev.codeWrittenBy'].default, 'local');
  const panel = readFileSync(join(__dirname, 'panel.ts'), 'utf8');
  assert.match(panel, /probe: new CodingAgentProbe\(/);
  assert.match(panel, /jobs\.devAgent', \{ ticketKey, pipeline: true \}/);
});
