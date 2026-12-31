// The Testing agent proposes, J.O.B.S runs what the probe policy allows, tears down what started, and the agent judges the output.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runTestingAgent, weighUnverified, type TestingInput, type TestingPorts } from './testingAgent.js';
import { probeRefusal, teardownsFor } from '../../testing/recipe.js';

const INPUT: TestingInput = {
  key: 'ABC-1',
  title: 'Health endpoint',
  description: 'Add /health',
  criteria: ['ACC-1: GET /health answers 200', 'ACC-2: the app shows a banner', 'ACC-3: it logs the start'],
  summary: 'adds a route',
  files: ['src/app.ts'],
  diff: '+app.get("/health")',
  ran: [{ command: 'npm test', kind: 'unit', status: 'passed' }],
  proven: [],
  tooling: ['docker 27 (engine running)'],
};

function rig(answers: string[], over: Partial<TestingPorts> = {}) {
  const prompts: string[] = [];
  const runs: string[] = [];
  const ports: TestingPorts = {
    ask: { ask: async (p) => { prompts.push(p); return { text: answers.shift() ?? '', model: 'm1' }; }, scan: async () => false },
    instructions: async () => 'MY OWN TESTING AGENT',
    policy: (c) => probeRefusal(c),
    run: async (c) => { runs.push(c); return { code: 0, output: c.startsWith('curl') ? 'HTTP/1.1 200 OK' : 'started', timedOut: false }; },
    teardowns: teardownsFor,
    ...over,
  };
  return { ports, prompts, runs };
}

const plan = (askPlanner?: string) => JSON.stringify({
  plan: [
    { acc: 'ACC-1', status: 'probe', how: 'start it and call it', commands: ['docker compose up -d', 'curl -s http://localhost:3000/health', 'aws s3 ls'], manual: 'open /health' },
    { acc: 'ACC-2', status: 'cannot', how: 'needs a person\'s eyes', commands: [], manual: 'look at the banner' },
  ],
  ...(askPlanner ? { askPlanner } : {}),
});

test('plan, probe, judge: allowed commands run in order, a refused one is named back, what started is torn down, and a criterion left out is "cannot"', async () => {
  const judge = JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'proven', how: 'curl showed 200' }, { acc: 'ACC-2', status: 'cannot', how: 'eyes' }] });
  const r = rig([plan(), judge]);
  const out = await runTestingAgent(r.ports, INPUT);
  assert.ok(!('error' in out));
  assert.deepEqual(r.runs, ['docker compose up -d', 'curl -s http://localhost:3000/health', 'docker compose down']);
  assert.deepEqual(out.refused.map((x) => x.command), ['aws s3 ls']);
  assert.match(r.prompts[1]!, /Refused by the policy[\s\S]*aws s3 ls/);
  assert.match(r.prompts[0]!, /^MY OWN TESTING AGENT/, 'the slot\'s agent file leads the prompt');
  assert.deepEqual(out.verdicts.map((v) => [v.acc, v.status]), [['ACC-1', 'proven'], ['ACC-2', 'cannot'], ['ACC-3', 'cannot']]);
  assert.equal(out.verdicts[0]!.manual, 'open /health', 'the plan\'s manual steps stay with the verdict');
  assert.equal(out.effort, true, 'no E2E proved it: the agent improvised');
  assert.equal(out.model, 'm1');
});

test('a probe that throws still tears down; with an E2E suite that passed there is no effort disclaimer', async () => {
  const runs: string[] = [];
  const r = rig([plan(), JSON.stringify({ verdicts: [] })], {
    run: async (c) => { runs.push(c); if (c.startsWith('curl')) throw new Error('boom'); return { code: 0, output: '', timedOut: false }; },
  });
  const out = await runTestingAgent(r.ports, { ...INPUT, ran: [{ command: 'npx cypress run', kind: 'e2e', status: 'passed' }] });
  assert.ok(!('error' in out));
  assert.deepEqual(runs, ['docker compose up -d', 'curl -s http://localhost:3000/health', 'docker compose down']);
  assert.equal(out.ran[1]!.ok, false);
  assert.equal(out.effort, false);
});

test('the agent may consult the Planner once; it plans again with the answer', async () => {
  const asked: string[] = [];
  const r = rig([plan('which port does it listen on?'), plan(), JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'proven', how: 'ok' }] })], {
    consult: async (q) => { asked.push(q); return '3000'; },
  });
  const out = await runTestingAgent(r.ports, INPUT);
  assert.ok(!('error' in out));
  assert.deepEqual(asked, ['which port does it listen on?']);
  assert.match(r.prompts[1]!, /The Planner answered your question\nQ: which port does it listen on\?\nA: 3000/);
  assert.deepEqual(out.consulted, { question: 'which port does it listen on?', answer: '3000' });
});

test('failures never throw: no plan, a secret, a model error; a judge that fails leaves the probed criteria unproven', async () => {
  assert.deepEqual(await runTestingAgent(rig(['no json here']).ports, INPUT), { error: 'the Testing agent did not answer with its plan' });
  const secret = rig([plan()], { ask: { ask: async () => ({ text: plan() }), scan: async () => true } });
  assert.match((await runTestingAgent(secret.ports, INPUT) as { error: string }).error, /probable secret/);
  const down = rig([], { ask: { ask: async () => { throw new Error('quota'); }, scan: async () => false } });
  assert.deepEqual(await runTestingAgent(down.ports, INPUT), { error: 'quota' });
  let n = 0;
  const judgeFails = rig([], { ask: { ask: async () => { if (n++ === 0) return { text: plan() }; throw new Error('timeout'); }, scan: async () => false } });
  const out = await runTestingAgent(judgeFails.ports, INPUT);
  assert.ok(!('error' in out));
  assert.equal(out.verdicts.find((v) => v.acc === 'ACC-1')!.status, 'cannot');
  assert.match(out.verdicts.find((v) => v.acc === 'ACC-1')!.how, /could not be judged \(timeout\)/);
});

test('a criterion the ticket does not have is ignored, and the command budget holds', async () => {
  const many = JSON.stringify({ plan: [{ acc: 'ACC-9', status: 'probe', how: 'x', commands: ['npm test'] }, { acc: 'ACC-1', status: 'probe', how: 'x', commands: Array.from({ length: 12 }, (_, k) => `curl -s http://localhost:3000/${k}`) }] });
  const r = rig([many, JSON.stringify({ verdicts: [] })], { maxCommands: 3 });
  await runTestingAgent(r.ports, INPUT);
  assert.deepEqual(r.runs, ['curl -s http://localhost:3000/0', 'curl -s http://localhost:3000/1', 'curl -s http://localhost:3000/2']);
});

test('weighing what was not proven: only a clear "continue" goes on; anything else is a person', async () => {
  const w = { key: 'ABC-1', title: 't', unproven: [{ acc: 'ACC-2', text: 'banner', why: 'eyes' }], proven: ['ACC-1'], ran: INPUT.ran };
  const ask = (text: string, scan = false) => ({ ask: async () => ({ text }), scan: async () => scan });
  assert.deepEqual(await weighUnverified(ask('{"decision":"continue","why":"unit test covers it"}'), w), { go: true, why: 'unit test covers it' });
  assert.equal((await weighUnverified(ask('{"decision":"escalate","why":"ui"}'), w)).go, false);
  assert.equal((await weighUnverified(ask('{"decision":"maybe"}'), w)).go, false);
  assert.equal((await weighUnverified(ask('not json'), w)).go, false);
  assert.equal((await weighUnverified(ask('{"decision":"continue"}', true), w)).go, false, 'a secret: no model is asked');
});

test('its "proven" stands only on evidence: a claim with no test that proved it and no clean probe of its own is not counted', async () => {
  const p = JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', how: 'call it', commands: ['curl -s http://localhost:3000/health'] }, { acc: 'ACC-3', status: 'proven', how: 'the unit test covers it' }] });
  const judge = JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'proven', how: '200' }, { acc: 'ACC-2', status: 'proven', how: 'surely' }, { acc: 'ACC-3', status: 'proven', how: 'unit' }] });
  const out = await runTestingAgent(rig([p, judge]).ports, INPUT);
  assert.ok(!('error' in out));
  assert.deepEqual(out.verdicts.map((v) => [v.acc, v.status]), [['ACC-1', 'proven'], ['ACC-2', 'cannot'], ['ACC-3', 'cannot']]);
  assert.match(out.verdicts[1]!.how, /no verdict/, 'a verdict on a criterion it did not probe is not taken');
  assert.match(out.verdicts[2]!.how, /not counted/);
  const proven = await runTestingAgent(rig([p, judge]).ports, { ...INPUT, proven: ['ACC-3'] });
  assert.equal((proven as { verdicts: { acc: string; status: string }[] }).verdicts.find((v) => v.acc === 'ACC-3')!.status, 'proven', 'a test that ran proved it');
});

const READY = { ready: ['targeted: The targeted unit test (`npm test`)', 'sandbox: compose stack'], blocked: [] };

test('Inspect & Adapt: a wall on the first approach is tried again with a different one; a command already run is not run again', async () => {
  const runs: string[] = [];
  const answers = [
    JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: 'compose stack', how: 'start and call', commands: ['docker compose up -d', 'curl -s http://localhost:3000/health'] }] }),
    JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'cannot', how: 'Cannot connect to the Docker daemon' }] }),
    JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: 'serve the dev script', how: 'serve and call', commands: ['docker compose up -d', 'curl -s http://localhost:3000/health'], serve: { script: 'npm run dev', port: 3000 } }] }),
    JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'proven', how: '200 from the dev server' }] }),
  ];
  const prompts: string[] = [];
  let stopped = 0;
  const r = rig([], {
    ask: { ask: async (p) => (prompts.push(p), { text: answers.shift() ?? '' }), scan: async () => false },
    run: async (c) => (runs.push(c), { code: c.startsWith('docker compose up') ? 1 : 0, output: c.startsWith('docker') ? 'Cannot connect to the Docker daemon' : '200 OK', timedOut: false }),
    serve: async () => ({ ready: true, detail: 'answering', stop: () => void stopped++ }),
    servePolicy: () => undefined,
  });
  const out = await runTestingAgent(r.ports, { ...INPUT, criteria: ['ACC-1: GET /health answers 200'], strategies: READY });
  assert.ok(!('error' in out));
  assert.match(prompts[2]!, /## Attempt 2: the criteria still open: ACC-1/);
  assert.match(prompts[2]!, /## Tried so far\n- ACC-1: attempt 1, compose stack: `docker compose up -d`, `curl -s http:\/\/localhost:3000\/health`/);
  assert.deepEqual(runs.slice(0, 3), ['docker compose up -d', 'curl -s http://localhost:3000/health', 'docker compose down']);
  assert.ok(runs.slice(3).includes('curl -s http://localhost:3000/health'), 'behind the served server the same call checks something new');
  assert.equal(stopped, 1, 'the served server is stopped after its attempt');
  assert.equal(out.attempts.length, 2);
  assert.match(out.attempts[1]!.served ?? '', /`npm run dev` on port 3000: answering/);
  assert.deepEqual(out.verdicts.map((v) => [v.acc, v.status, v.attempts]), [['ACC-1', 'proven', 2]]);
});

test('Inspect & Adapt: every attempt fails, it is inconclusive and names what was tried; the wrong behaviour is final at once', async () => {
  const plan = (n: number) => JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: `way ${n}`, how: 'x', commands: [`curl -s http://localhost:3000/v${n}`] }, ...(n === 1 ? [{ acc: 'ACC-2', status: 'probe', approach: 'banner', how: 'y', commands: ['curl -s http://localhost:3000/banner'] }] : [])] });
  const judge = (n: number) => JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'cannot', how: `port in use (${n})` }, ...(n === 1 ? [{ acc: 'ACC-2', status: 'not-proven', how: 'the banner is missing' }] : [])] });
  const r = rig([plan(1), judge(1), plan(2), judge(2), plan(3), judge(3)]);
  const out = await runTestingAgent(r.ports, { ...INPUT, criteria: ['ACC-1: a', 'ACC-2: b'], strategies: READY });
  assert.ok(!('error' in out));
  const v1 = out.verdicts.find((v) => v.acc === 'ACC-1')!;
  assert.equal(v1.status, 'cannot');
  assert.equal(v1.attempts, 3);
  assert.match(v1.how, /^inconclusive after 3 attempts \(way 1: `curl -s http:\/\/localhost:3000\/v1`; way 2: .*; way 3: .*\): port in use \(3\)$/);
  assert.equal(out.verdicts.find((v) => v.acc === 'ACC-2')!.status, 'not-proven');
  assert.deepEqual(r.prompts.map((p) => /still open: (.*)/.exec(p)?.[1]).filter(Boolean), ['ACC-1', 'ACC-1'], 'the wrong behaviour is not tried again');
});

test('Inspect & Adapt: "cannot" without trying anything is pushed back once while strategies work here; with none, it stands', async () => {
  const lazy = JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'cannot', how: 'needs eyes' }] });
  const r = rig([lazy, lazy]);
  const out = await runTestingAgent(r.ports, { ...INPUT, criteria: ['ACC-1: a'], strategies: READY });
  assert.ok(!('error' in out));
  assert.match(r.prompts[1]!, /You said these cannot be tested without trying anything, while strategies work here: ACC-1/);
  assert.equal(out.verdicts[0]!.status, 'cannot');
  const none = rig([lazy]);
  await runTestingAgent(none.ports, { ...INPUT, criteria: ['ACC-1: a'], strategies: { ready: [], blocked: ['sandbox: compose; blocked: docker (not usable)'] } });
  assert.equal(none.prompts.length, 1, 'nothing works here: no push-back');
  assert.match(none.prompts[0]!, /## Strategies a missing tool blocks here[\s\S]*docker \(not usable\)/);
});

test('across repositories: each command runs in its own repository; an unknown one is refused', async () => {
  const calls: string[] = [];
  const plan = JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: 'both', how: 'x', commands: [{ repo: 'api', run: 'curl -s http://localhost:3000/a' }, { repo: 'web', run: 'curl -s http://localhost:4000/b' }, { repo: 'nope', run: 'curl -s http://localhost:5000/c' }] }] });
  const r = rig([plan, JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'proven', how: 'both answered' }] })], { run: async (c, repo) => (calls.push(`${repo}:${c}`), { code: 0, output: 'ok', timedOut: false }) });
  const out = await runTestingAgent(r.ports, { ...INPUT, criteria: ['ACC-1: a'], repos: ['api', 'web'] });
  assert.ok(!('error' in out));
  assert.deepEqual(calls, ['api:curl -s http://localhost:3000/a', 'web:curl -s http://localhost:4000/b']);
  assert.deepEqual(out.refused.map((x) => x.why), ["'nope' is not a repository of this run"]);
  assert.match(r.prompts[0]!, /The repositories of this run: api, web/);
  assert.equal(out.verdicts[0]!.status, 'proven');
});

test('a command already run is not run again in a later attempt under the same conditions', async () => {
  const p = (n: number) => JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: `a${n}`, how: 'x', commands: ['curl -s http://localhost:3000/same', ...(n === 2 ? ['curl -s http://localhost:3000/other'] : [])] }] });
  const r = rig([p(1), JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'cannot', how: 'wall' }] }), p(2), JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'proven', how: 'other' }] })]);
  const out = await runTestingAgent(r.ports, { ...INPUT, criteria: ['ACC-1: a'], strategies: READY });
  assert.deepEqual(r.runs, ['curl -s http://localhost:3000/same', 'curl -s http://localhost:3000/other']);
  assert.equal((out as { verdicts: { status: string }[] }).verdicts[0]!.status, 'proven');
});

test('Inspect & Adapt (review): a refusal is a wall to climb past: the next attempt is asked, with what was refused and why', async () => {
  const answers = [
    JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: 'cloud', how: 'x', commands: ['aws s3 ls'] }] }),
    JSON.stringify({ plan: [{ acc: 'ACC-1', status: 'probe', approach: 'local call', how: 'y', commands: ['curl -s http://localhost:3000/a'] }] }),
    JSON.stringify({ verdicts: [{ acc: 'ACC-1', status: 'proven', how: 'it answered' }] }),
  ];
  const r = rig([...answers]);
  const out = await runTestingAgent(r.ports, { ...INPUT, criteria: ['ACC-1: a'], strategies: READY });
  assert.ok(!('error' in out));
  assert.match(r.prompts[1]!, /attempt 1, cloud: `aws s3 ls` \(`aws s3 ls` refused: /);
  assert.equal(out.verdicts[0]!.status, 'proven');
});

test('With no load-test runner allowed it is "cannot" up front, and the agent is not asked about it', async () => {
  const input: TestingInput = { ...INPUT, criteria: ['ACC-1: 50 parallel requests do not take the service down', 'ACC-2: GET /health answers 200'] };
  const refusesAll = rig([JSON.stringify({ plan: [{ acc: 'ACC-2', status: 'cannot', how: 'n/a', commands: [] }] })], { policy: () => 'not an allowed program' });
  const out = await runTestingAgent(refusesAll.ports, input);
  assert.ok(!('error' in out));
  const acc1 = !('error' in out) ? out.verdicts.find((v) => v.acc === 'ACC-1') : undefined;
  assert.equal(acc1?.status, 'cannot');
  assert.match(acc1?.how ?? '', /^a load criterion: .*no load-test runner/);
  assert.equal(acc1?.attempts, undefined, 'no attempt was spent on it');
  assert.doesNotMatch(refusesAll.prompts[0] ?? '', /ACC-1: 50 parallel requests/, 'the agent plans only for the others');
  // a machine that allows a load-test runner keeps it for the agent to try
  const allows = rig([JSON.stringify({ plan: [] })], { policy: (c) => (c.startsWith('npx --no-install autocannon') ? undefined : 'not an allowed program') });
  await runTestingAgent(allows.ports, input);
  assert.match(allows.prompts[0] ?? '', /ACC-1: 50 parallel requests/);
});
