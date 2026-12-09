// J.O.B.S's AWS connector: the read-only allow-list, the cleaning of what comes back, and how the person's AWS CLI is driven (fake process).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AwsCli, type AwsExec, type AwsExecResult } from './cli.js';
import { checkAwsCommand, classifyAwsError, redactAwsSecrets, validateAwsProfile, validateAwsRegion } from './readOnly.js';

const refused = (args: unknown): string => {
  const r = checkAwsCommand(args);
  assert.equal(r.ok, false, `expected a refusal for ${JSON.stringify(args)}`);
  return (r as { reason: string }).reason;
};

test('the allow-list lets reads through: describe-, list-, get-, lookup-, s3 ls, logs filter-log-events, logs tail, sts get-caller-identity', () => {
  for (const args of [
    ['ec2', 'describe-instances', '--query', 'Reservations[].Instances[].InstanceId'],
    ['lambda', 'list-functions', '--max-items', '20'],
    ['ssm', 'get-parameter', '--name', '/app/flag'],
    ['cloudtrail', 'lookup-events', '--max-results', '5'],
    ['s3', 'ls', 's3://bucket/prefix/'],
    ['logs', 'filter-log-events', '--log-group-name', '/aws/lambda/x', '--filter-pattern', 'ERROR'],
    ['logs', 'tail', '/aws/lambda/x', '--since', '10m'],
    ['sts', 'get-caller-identity'],
    ['sqs', 'get-queue-attributes', '--queue-url', 'https://sqs.eu-west-1.amazonaws.com/123456789012/orders'],
  ]) assert.deepEqual(checkAwsCommand(args), { ok: true, service: args[0], operation: args[1], args }, args.join(' '));
});

test('the allow-list refuses writes, the CLI\'s own setup and sign-in, and anything that is not service + operation', () => {
  assert.match(refused(['ec2', 'terminate-instances', '--instance-ids', 'i-1']), /not a read/);
  assert.match(refused(['s3', 'rm', 's3://b/k']), /not a read/);
  assert.match(refused(['s3', 'cp', 'a', 's3://b/k']), /not a read/);
  assert.match(refused(['s3', 'presign', 's3://b/k']), /not a read/);
  assert.match(refused(['emr', 'get', '--cluster-id', 'j-1', '--src', 'x']), /not a read/, 'get without a hyphen is not get-*');
  assert.match(refused(['ec2', 'wait', 'instance-running']), /not a read/);
  assert.match(refused(['configure', 'list-profiles']), /setup, sign-in or help/);
  assert.match(refused(['sso', 'login']), /setup, sign-in or help/);
  assert.match(refused(['--region', 'eu-west-1', 'ec2', 'describe-instances']), /must start with an AWS service name/);
  assert.match(refused(['ec2']), /list of words/);
  assert.match(refused('ec2 describe-instances'), /list of words/);
  assert.match(refused(['ec2', 'describe-instances', 'a\nb']), /control character/);
  assert.match(refused(['ec2', 'describe-instances', 7]), /must be text/);
});

test('the allow-list refuses reads that hand out a secret or save a file, and options that change the request', () => {
  for (const op of [['secretsmanager', 'get-secret-value'], ['ecr', 'get-login-password'], ['sts', 'get-session-token'], ['ec2', 'get-password-data'], ['eks', 'get-token'], ['cognito-identity', 'get-credentials-for-identity'], ['ecr', 'get-download-url-for-layer']]) {
    assert.match(refused([...op, '--x', 'y']), /secret, a credential or a signed link/, op.join(' '));
  }
  assert.match(refused(['s3api', 'get-object', '--bucket', 'b', '--key', 'k', 'out.bin']), /saves a file/);
  for (const opt of ['--profile', '--region', '--endpoint-url', '--debug', '--with-decryption', '--output', '--cli-input-json']) {
    assert.match(refused(['ec2', 'describe-instances', opt, 'x']), new RegExp(`option ${opt} is not allowed`), opt);
  }
  assert.match(refused(['logs', 'tail', '/g', '--follow']), /never ends/);
  assert.match(refused(['ec2', 'describe-instances', '--endpoint-url=https://evil.example.test']), /--endpoint-url is not allowed/, 'the = form too');
  assert.match(refused(['ec2', 'describe-instances', '--filters', 'file://f.json']), /local file/);
  assert.match(refused(['ec2', 'describe-instances', '--filters=fileb://f']), /local file/);
});

test('what comes back is cleaned of credentials; paging tokens stay', () => {
  const out = redactAwsSecrets(JSON.stringify({ Credentials: { AccessKeyId: 'AKIAIOSFODNN7EXAMPLE', SecretAccessKey: 'wJalrXUtnFEMI', SessionToken: 'IQoJb3JpZ2lu' }, Environment: { Variables: { DB_PASSWORD: 'hunter2', API_KEY: 'k-123', LOG_LEVEL: 'debug' } }, NextToken: 'page-2', nextForwardToken: 'f/123' }));
  assert.doesNotMatch(out, /wJalrXUtnFEMI|IQoJb3JpZ2lu|hunter2|k-123|AKIAIOSFODNN7EXAMPLE/);
  assert.match(out, /"LOG_LEVEL":"debug"/);
  assert.match(out, /"NextToken":"page-2"/);
  assert.match(out, /"nextForwardToken":"f\/123"/);
  assert.match(redactAwsSecrets('aws_secret_access_key = abc123'), /aws_secret_access_key = \[redacted\]/);
  assert.equal(redactAwsSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----'), '[redacted private key]');
});

test('the CLI\'s errors are classified: an expired SSO sign-in, a missing profile, no credentials, a refusal', () => {
  assert.equal(classifyAwsError('Error when retrieving token from sso: Token has expired and refresh failed'), 'sso-expired');
  assert.equal(classifyAwsError('The config profile (prod) could not be found'), 'no-profile');
  assert.equal(classifyAwsError('Unable to locate credentials. You can configure credentials by running "aws configure".'), 'no-credentials');
  assert.equal(classifyAwsError('An error occurred (AccessDenied) when calling the ListBuckets operation: Access Denied'), 'denied');
  assert.equal(classifyAwsError('something else'), 'error');
  assert.equal(validateAwsProfile('my-sso_profile.dev'), undefined);
  assert.ok(validateAwsProfile('a b; rm -rf'));
  assert.ok(validateAwsProfile('--debug'));
  assert.equal(validateAwsRegion('eu-west-1'), undefined);
  assert.equal(validateAwsRegion('us-gov-west-1'), undefined);
  assert.ok(validateAwsRegion('europe'));
});

function fakeExec(answer: (args: readonly string[]) => AwsExecResult): { exec: AwsExec; calls: { file: string; args: readonly string[]; env: Record<string, string>; timeoutMs: number }[] } {
  const calls: { file: string; args: readonly string[]; env: Record<string, string>; timeoutMs: number }[] = [];
  return {
    calls,
    exec: async (file, args, opts) => {
      calls.push({ file, args, env: opts.env, timeoutMs: opts.timeoutMs });
      return answer(args);
    },
  };
}

const ok = (stdout: string): AwsExecResult => ({ code: 0, stdout, stderr: '' });

test('a read runs the CLI without a shell, with JSON output, no pager, the profile and region, and a time limit', async () => {
  const f = fakeExec(() => ok('{"Functions": [], "NextToken": "x"}'));
  const aws = new AwsCli({ exec: f.exec, profile: 'dev', region: 'eu-west-1', resolve: async () => '/usr/local/bin/aws' });
  const out = await aws.run(['lambda', 'list-functions']);
  assert.deepEqual(out.ok && out.json, { Functions: [], NextToken: 'x' });
  assert.equal(f.calls[0]!.file, '/usr/local/bin/aws');
  assert.deepEqual(f.calls[0]!.args, ['lambda', 'list-functions', '--output', 'json', '--no-cli-pager', '--profile', 'dev', '--region', 'eu-west-1']);
  assert.equal(f.calls[0]!.env.AWS_PAGER, '');
  assert.ok(f.calls[0]!.timeoutMs > 0);
  await aws.run(['lambda', 'list-functions'], { region: 'us-east-1' });
  assert.deepEqual(f.calls[1]!.args.slice(-2), ['--region', 'us-east-1'], 'a region for one call');
});

test('a refused command never starts the CLI; failures say why and what to do', async () => {
  const f = fakeExec(() => ok('{}'));
  const aws = new AwsCli({ exec: f.exec, profile: 'dev' });
  const no = await aws.run(['ec2', 'run-instances']);
  assert.equal(no.ok, false);
  assert.equal(!no.ok && no.kind, 'refused');
  assert.equal(f.calls.length, 0);

  const sso = new AwsCli({ exec: fakeExec(() => ({ code: 255, stdout: '', stderr: 'Error loading SSO Token: Token for x does not exist' })).exec, profile: 'dev' });
  const expired = await sso.run(['ec2', 'describe-vpcs']);
  assert.equal(!expired.ok && expired.kind, 'sso-expired');
  assert.match(!expired.ok ? expired.message : '', /aws sso login --profile dev/);

  const missing = new AwsCli({ exec: fakeExec(() => ok('')).exec, resolve: async () => undefined });
  const gone = await missing.run(['ec2', 'describe-vpcs']);
  assert.equal(!gone.ok && gone.kind, 'not-installed');
  assert.match(!gone.ok ? gone.message : '', /getting-started-install/);

  const slow = await new AwsCli({ exec: fakeExec(() => ({ code: 124, stdout: '', stderr: '', timedOut: true })).exec }).run(['logs', 'filter-log-events', '--log-group-name', 'g']);
  assert.equal(!slow.ok && slow.kind, 'timeout');
  const big = await new AwsCli({ exec: fakeExec(() => ({ code: 1, stdout: '', stderr: '', overflow: true })).exec }).run(['s3', 'ls']);
  assert.equal(!big.ok && big.kind, 'too-large');
});

test('detect finds version 2 and the profiles; version 1 is said; whoAmI proves a profile without showing a secret', async () => {
  const f = fakeExec((args) => (args[0] === '--version' ? ok('aws-cli/2.17.3 Python/3.11.9 Darwin/24 source/arm64\n') : args[0] === 'configure' ? ok('default\ndev\nprod-sso\n') : ok('{"UserId":"AROA:me","Account":"123456789012","Arn":"arn:aws:sts::123456789012:assumed-role/dev/me"}')));
  const aws = new AwsCli({ exec: f.exec });
  assert.deepEqual(await aws.detect(), { installed: true, version: 'aws-cli/2.17.3', profiles: ['default', 'dev', 'prod-sso'] });
  const id = await aws.whoAmI('dev', 'eu-west-1');
  assert.equal(id.ok, true);
  assert.equal(id.account, '123456789012');
  assert.match(id.text, /account 123456789012 as arn:aws:sts::123456789012:assumed-role\/dev\/me \(profile dev, region eu-west-1\)/);
  assert.deepEqual(f.calls.at(-1)!.args, ['sts', 'get-caller-identity', '--output', 'json', '--no-cli-pager', '--profile', 'dev', '--region', 'eu-west-1']);

  const v1 = await new AwsCli({ exec: fakeExec(() => ok('aws-cli/1.29.0 Python/3.8')).exec }).detect();
  assert.equal(v1.installed, true);
  assert.match(v1.problem ?? '', /needs version 2/);
  assert.deepEqual(await new AwsCli({ exec: fakeExec(() => ({ code: 127, stdout: '', stderr: '', notFound: true })).exec }).detect(), { installed: false, profiles: [] });
});

// ---- several AWS environments (aws/profiles.ts) -------------------------------------------------------------------------------------

test('the environments: jobs.aws.profiles in order, invalid entries left out; empty, the older profile and region as one environment named default', async () => {
  const { awsEnvsFrom, defaultAwsEnv, guessAwsProd, validateAwsProfiles, envNameFromProfile } = await import('./profiles.js');
  const profiles = { 'non-prod': { profile: 'acme-non-prod', region: 'eu-central-1' }, prod: { profile: 'acme-prod', region: 'eu-central-1', prod: true }, 'bad name!': { profile: 'x' } };
  assert.deepEqual(awsEnvsFrom({ profiles, profile: 'old' }), [
    { name: 'non-prod', profile: 'acme-non-prod', region: 'eu-central-1', prod: false },
    { name: 'prod', profile: 'acme-prod', region: 'eu-central-1', prod: true },
  ]);
  assert.deepEqual(awsEnvsFrom({ profiles: {}, profile: 'dev', region: 'eu-west-1' }), [{ name: 'default', profile: 'dev', region: 'eu-west-1', prod: false }]);
  assert.deepEqual(awsEnvsFrom({}), [{ name: 'default', prod: false }]);
  const envs = awsEnvsFrom({ profiles: { prod: { profile: 'p', prod: true }, test: { profile: 't' } } });
  assert.equal(defaultAwsEnv(envs)?.name, 'test', 'the first non-prod one');
  assert.equal(defaultAwsEnv(envs, 'prod')?.name, 'prod', 'jobs.aws.defaultProfile wins when it is one of them');
  assert.equal(defaultAwsEnv(envs, 'gone')?.name, 'test');
  assert.equal(validateAwsProfiles(profiles), '"bad name!": An environment name is letters, digits and . _ - (at most 64), like non-prod or prod.');
  assert.match(validateAwsProfiles({ prod: { profile: 'p', owner: '1' } })!, /"owner" is not a field \(the fields are profile, region, prod and account\)/);
  assert.match(validateAwsProfiles({ prod: { profile: 'p', account: '1' } })!, /^prod: "account" is the 12-digit AWS account id/);
  assert.match(validateAwsProfiles({ prod: { profile: 'p', account: 123456789012 } })!, /account id as text in quotes/);
  assert.equal(validateAwsProfiles({ prod: { profile: 'p', account: '012345678901' } }), undefined);
  assert.deepEqual(awsEnvsFrom({ profiles: { a: { profile: 'p', account: ' 012345678901 ' } } }), [{ name: 'a', profile: 'p', prod: false, account: '012345678901' }]);
  assert.deepEqual(awsEnvsFrom({ profiles: { a: { profile: 'p', account: 'x' } } }).map((e) => [e.account, e.accountProblem]), [[undefined, 'a: "account" is the 12-digit AWS account id, like "123456789012" (not "x"). Fix it in jobs.aws.profiles.']]);
  assert.match(validateAwsProfiles({ prod: { region: 'eu-west-1' } })!, /needs "profile"/);
  assert.match(validateAwsProfiles({ prod: { profile: 'p', region: 'europe' } })!, /region looks like/);
  assert.match(validateAwsProfiles({ prod: { profile: 'p', prod: 'yes' } })!, /true or false/);
  assert.equal(validateAwsProfiles({ prod: { profile: 'p', region: 'eu-west-1', prod: true } }), undefined);
  assert.deepEqual(['acme-prod', 'acme-non-prod', 'unp-prod', 'nonprod', 'up', 'prod-sso'].map(guessAwsProd), [true, false, false, false, false, true]);
  assert.equal(envNameFromProfile('team@prod'), 'team-prod');
});

test('AwsCli: a call names its environment (else the default); its profile and region go to the CLI; an unknown one runs nothing', async () => {
  const calls: (readonly string[])[] = [];
  const cli = new AwsCli({
    envs: [
      { name: 'non-prod', profile: 'np', region: 'eu-central-1', prod: false },
      { name: 'prod', profile: 'pp', prod: true },
    ],
    exec: async (_f, args) => (calls.push(args), { code: 0, stdout: '{"Account":"1","Arn":"arn:aws:iam::1:user/me"}', stderr: '' }),
  });
  assert.equal(cli.defaultEnv, 'non-prod');
  assert.equal(cli.profile, 'np');
  await cli.run(['ec2', 'describe-vpcs']);
  assert.deepEqual(calls.at(-1)!.slice(-4), ['--profile', 'np', '--region', 'eu-central-1']);
  await cli.run(['ec2', 'describe-vpcs'], { env: 'PROD', region: 'us-east-1' });
  assert.deepEqual(calls.at(-1)!.slice(-4), ['--profile', 'pp', '--region', 'us-east-1']);
  const n = calls.length;
  assert.deepEqual(await cli.run(['ec2', 'describe-vpcs'], { env: 'qa' }), { ok: false, kind: 'refused', message: 'Refused: No AWS environment "qa" is configured. The environments are: non-prod, prod (jobs.aws.profiles).' });
  assert.equal((await cli.write(['lambda', 'delete-function', '--function-name', 'x'], { env: 'qa', roots: ['/w'] })).ok, false);
  assert.equal(calls.length, n);
  assert.deepEqual((await cli.whoAmIAll()).map((i) => [i.env.name, i.ok]), [['non-prod', true], ['prod', true]]);
});
