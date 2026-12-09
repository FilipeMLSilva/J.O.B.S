// The read-only AWS research source: what the ticket names (pure), the one read per ref (always on the allow-list), and the quiet ways out.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AwsIdentity, AwsOutcome } from '../aws/cli.js';
import { checkAwsCommand } from '../aws/readOnly.js';
import { awsRefs, createAwsSource, LOG_WINDOW_MS, planAwsRead, type AwsLike } from './awsSource.js';
import type { ResearchTicket } from './sources.js';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const BUDGET = { maxChars: 4_000 };

test('awsRefs: ARNs and log groups in order, without repeats, capped; URLs, file paths and bare words are not refs', () => {
  const text = [
    'The lambda arn:aws:lambda:eu-central-1:123456789012:function:order-sync fails.',
    'See https://docs.example.test/runbook and src/ecs/deploy.yaml and /ecs/deploy.yaml.',
    'Logs in /aws/lambda/order-sync and the log group /my-app/prod, again arn:aws:lambda:eu-central-1:123456789012:function:order-sync.',
    'Queue arn:aws:sqs:eu-west-1:123456789012:orders.fifo, logs arn:aws:logs:eu-west-1:123456789012:log-group:/ecs/payments:*',
  ].join('\n');
  const refs = awsRefs(text);
  assert.deepEqual(
    refs.map((r) => (r.kind === 'arn' ? `${r.service} ${r.resource} ${r.region}` : `log ${r.name} ${r.region ?? '-'}`)),
    ['lambda function:order-sync eu-central-1', 'log /aws/lambda/order-sync -', 'log /my-app/prod -', 'sqs orders.fifo eu-west-1', 'log /ecs/payments eu-west-1'],
  );
  assert.equal(awsRefs(text, 2).length, 2);
  assert.deepEqual(awsRefs('Rename the checkout button; nothing about aws here, not even /aws/x.'), []);
});

test('planAwsRead: one read per service, every one accepted by checkAwsCommand; unknown services are skipped', () => {
  const at = (t: string) => {
    const [r] = awsRefs(t);
    return planAwsRead(r!, NOW);
  };
  const cases: [string, string[]][] = [
    ['arn:aws:lambda:eu-central-1:123456789012:function:my-fn:live', ['lambda', 'get-function-configuration', '--function-name', 'arn:aws:lambda:eu-central-1:123456789012:function:my-fn:live']],
    ['arn:aws:ecs:eu-central-1:123456789012:service/main/api', ['ecs', 'describe-services', '--cluster', 'main', '--services', 'api']],
    ['arn:aws:dynamodb:eu-central-1:123456789012:table/Orders/stream/2026', ['dynamodb', 'describe-table', '--table-name', 'Orders']],
    ['arn:aws:sns:eu-central-1:123456789012:alerts', ['sns', 'get-topic-attributes', '--topic-arn', 'arn:aws:sns:eu-central-1:123456789012:alerts']],
    ['arn:aws:states:eu-central-1:123456789012:execution:flow:run-1', ['stepfunctions', 'describe-state-machine', '--state-machine-arn', 'arn:aws:states:eu-central-1:123456789012:stateMachine:flow']],
  ];
  for (const [arn, args] of cases) {
    const p = at(arn);
    assert.ok(!('skip' in p), arn);
    assert.deepEqual(p.args, args);
    assert.equal(p.region, 'eu-central-1');
    assert.ok(checkAwsCommand(p.args).ok, arn);
  }
  const sqs = at('arn:aws:sqs:eu-west-1:123456789012:orders');
  assert.ok(!('skip' in sqs) && sqs.args.includes('https://sqs.eu-west-1.amazonaws.com/123456789012/orders') && checkAwsCommand(sqs.args).ok);
  const logs = at('/aws/lambda/order-sync');
  assert.ok(!('skip' in logs));
  assert.deepEqual(logs.args.slice(0, 6), ['logs', 'filter-log-events', '--log-group-name', '/aws/lambda/order-sync', '--start-time', String(NOW - LOG_WINDOW_MS)]);
  assert.ok(checkAwsCommand(logs.args).ok);
  assert.ok('skip' in at('arn:aws:s3:::my-bucket'));
  assert.ok('skip' in at('arn:aws:iam::123456789012:role/admin'));
});

const WHO: AwsIdentity = { ok: true, account: '123456789012', arn: 'arn:aws:sts::123456789012:assumed-role/dev/me', text: 'Signed in' };

function fakeAws(o: { who?: AwsIdentity; answer?: (args: readonly string[]) => AwsOutcome } = {}) {
  const calls: { args: readonly string[]; region?: string | undefined }[] = [];
  let whoCalls = 0;
  const aws: AwsLike = {
    profile: 'dev',
    region: 'eu-west-1',
    async run(args, opts) {
      calls.push({ args, region: opts.region });
      return o.answer?.(args) ?? { ok: true, text: '{}', json: { Runtime: 'nodejs20.x', Handler: 'index.handler', Environment: { Variables: { DB_PASSWORD: 'hunter2', STAGE: 'prod' } } } };
    },
    async whoAmI() {
      whoCalls++;
      return o.who ?? WHO;
    },
  };
  return { aws, calls, whoCalls: () => whoCalls };
}

const ticket = (description: string): ResearchTicket => ({ key: 'ABC-1', title: 'Fix order sync', description });

test('AWS off, or no ref in the ticket: no call at all', async () => {
  const f = fakeAws();
  let asked = 0;
  const off = createAwsSource({ aws: () => (asked++, undefined), report: () => assert.fail('no report') });
  assert.deepEqual(await off.gather(ticket('arn:aws:lambda:eu-central-1:123456789012:function:order-sync'), BUDGET), []);
  const on = createAwsSource({ aws: () => (asked++, f.aws), report: () => assert.fail('no report') });
  assert.deepEqual(await on.gather(ticket('No AWS resource is named.'), BUDGET), []);
  assert.equal(asked, 1, 'the CLI is not even looked up without a ref');
  assert.equal(f.calls.length + f.whoCalls(), 0);
});

test('a named lambda: one read in its region, the account block first, environment variable names only', async () => {
  const f = fakeAws();
  const src = createAwsSource({ aws: () => f.aws, report: () => assert.fail('no report'), now: () => NOW });
  const blocks = await src.gather(ticket('It breaks in arn:aws:lambda:eu-central-1:123456789012:function:order-sync.'), BUDGET);
  assert.deepEqual(f.calls, [{ args: ['lambda', 'get-function-configuration', '--function-name', 'arn:aws:lambda:eu-central-1:123456789012:function:order-sync'], region: 'eu-central-1' }]);
  assert.deepEqual(blocks.map((b) => b.title), ['AWS account 123456789012 as arn:aws:sts::123456789012:assumed-role/dev/me', 'AWS: lambda order-sync (eu-central-1)']);
  assert.ok(blocks.every((b) => b.source === 'aws'));
  assert.match(blocks[1]!.text, /Runtime: nodejs20\.x/);
  assert.match(blocks[1]!.text, /DB_PASSWORD, STAGE/);
  assert.ok(!blocks[1]!.text.includes('hunter2'));
});

test('an expired SSO sign-in: nothing, and one trace line that says how to sign in (never a prompt)', async () => {
  const f = fakeAws({ who: { ok: false, kind: 'sso-expired', text: 'expired' }, answer: () => ({ ok: false, kind: 'sso-expired', message: 'expired' }) });
  const lines: string[] = [];
  const src = createAwsSource({ aws: () => f.aws, report: () => assert.fail('no report'), trace: (l) => lines.push(l) });
  assert.deepEqual(await src.gather(ticket('/aws/lambda/order-sync and arn:aws:dynamodb:eu-central-1:123456789012:table/Orders'), BUDGET), []);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /AWS: sign-in expired; run aws sso login --profile dev/);
});

test('a ref research does not read is skipped with a trace and no call; a failed read leaves no block and no account block', async () => {
  const f = fakeAws({ answer: () => ({ ok: false, kind: 'denied', message: 'AWS refused it' }) });
  const lines: string[] = [];
  const src = createAwsSource({ aws: () => f.aws, report: () => assert.fail('no report'), trace: (l) => lines.push(l) });
  assert.deepEqual(await src.gather(ticket('arn:aws:s3:::my-bucket'), BUDGET), []);
  assert.equal(f.calls.length + f.whoCalls(), 0);
  assert.match(lines.join('\n'), /skipped s3/);
  assert.deepEqual(await src.gather(ticket('arn:aws:sns:eu-central-1:123456789012:alerts'), BUDGET), []);
  assert.match(lines.at(-1)!, /1 read failed: sns alerts \(denied\)/);
});

test('a port that throws: [] and one report', async () => {
  const reports: string[] = [];
  const src = createAwsSource({ aws: () => { throw new Error('boom'); }, report: (w) => reports.push(w) });
  assert.deepEqual(await src.gather(ticket('/aws/lambda/order-sync'), BUDGET), []);
  assert.deepEqual(await src.gather(ticket('/aws/lambda/order-sync'), BUDGET), []);
  assert.equal(reports.length, 1);
});

test('Several environments: an ARN is read in the environment of its account (learnt from whoAmI), a log group in the default one', async () => {
  const calls: { args: readonly string[]; env?: string | undefined }[] = [];
  const accounts: Record<string, string> = { 'non-prod': '111111111111', prod: '222222222222' };
  const aws: AwsLike = {
    profile: 'np',
    envs: [{ name: 'non-prod', profile: 'np' }, { name: 'prod', profile: 'pp' }],
    defaultEnv: 'non-prod',
    async run(args, opts) {
      calls.push({ args, env: opts.env });
      return { ok: true, text: '{}', json: { Runtime: 'nodejs20.x', events: [] } };
    },
    async whoAmI() {
      return assert.fail('the per-environment identity is used');
    },
    async whoAmIEnv(name) {
      return { ok: true, account: accounts[name], arn: `arn:aws:sts::${accounts[name]}:assumed-role/x/me`, text: 'Signed in' };
    },
  };
  const src = createAwsSource({ aws: () => aws, report: () => assert.fail('no report'), now: () => NOW });
  const blocks = await src.gather(ticket('Prod breaks: arn:aws:lambda:eu-central-1:222222222222:function:order-sync, see /aws/lambda/order-sync; also arn:aws:lambda:eu-central-1:999999999999:function:other'), BUDGET);
  assert.deepEqual(calls.map((c) => [c.args[0], c.env]), [['lambda', 'prod'], ['logs', 'non-prod'], ['lambda', 'non-prod']]);
  assert.deepEqual(blocks.filter((b) => b.title.startsWith('AWS account')).map((b) => b.title), ['AWS account 111111111111 as arn:aws:sts::111111111111:assumed-role/x/me (environment non-prod)', 'AWS account 222222222222 as arn:aws:sts::222222222222:assumed-role/x/me (environment prod)']);
  assert.ok(blocks.some((b) => b.title === 'AWS (prod): lambda order-sync (eu-central-1)'));
});
