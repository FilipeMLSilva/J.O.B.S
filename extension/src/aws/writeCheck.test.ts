// The hard checks of an AWS change, before the Planner is asked anything. Both ways: what passes (and how local paths are made absolute), and
// what is refused (reads, the CLI's own setup, IAM/Organizations/Account/STS, credentials and secrets, J.O.B.S's own options, files outside the workspace).

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkAwsWrite } from './writeCheck.js';

// Windows resolves '/w/app' to 'C:/w/app': compare the paths without a drive letter and with forward slashes.
const norm = (a: string[]): string[] => a.map((x) => x.split('\\').join('/').replace(/(^|[=/])[A-Za-z]:(?=\/)/, '$1'));

const W = { roots: ['/w/app', '/w/wt'] };
const ok = (args: string[]) => {
  const r = checkAwsWrite(args, W);
  assert.ok(r.ok, `${args.join(' ')}: ${r.ok ? '' : r.reason}`);
  return r.args;
};
const no = (args: unknown, re: RegExp) => {
  const r = checkAwsWrite(args, W);
  assert.ok(!r.ok, `${JSON.stringify(args)} should be refused`);
  assert.match(r.reason, re, JSON.stringify(args));
  return r;
};

test('changes pass, with their words as given', () => {
  assert.deepEqual(ok(['lambda', 'update-function-configuration', '--function-name', 'api', '--timeout', '60']), ['lambda', 'update-function-configuration', '--function-name', 'api', '--timeout', '60']);
  ok(['ecs', 'update-service', '--cluster', 'c', '--service', 's', '--desired-count', '2']);
  ok(['logs', 'put-retention-policy', '--log-group-name', '/aws/lambda/api', '--retention-in-days', '30']);
  ok(['s3', 'rm', 's3://bucket/key']);
  ok(['ssm', 'put-parameter', '--name', 'n', '--type', 'String', '--value', 'v']);
});

test('local files inside the workspace pass and are made absolute; s3 transfers check both sides', () => {
  assert.deepEqual(norm(ok(['s3', 'cp', 'dist/app.zip', 's3://b/app.zip'])), norm(['s3', 'cp', '/w/app/dist/app.zip', 's3://b/app.zip']));
  assert.deepEqual(norm(ok(['s3', 'sync', '--exclude', '*.tmp', '/w/wt/build', 's3://b/build', '--delete'])), norm(['s3', 'sync', '--exclude', '*.tmp', '/w/wt/build', 's3://b/build', '--delete']));
  assert.deepEqual(norm(ok(['lambda', 'update-function-code', '--function-name', 'api', '--zip-file', 'fileb://out/api.zip'])), norm(['lambda', 'update-function-code', '--function-name', 'api', '--zip-file', 'fileb:///w/app/out/api.zip']));
  assert.deepEqual(norm(ok(['cloudformation', 'deploy', '--template-file=infra/t.yaml', '--stack-name', 's'])), norm(['cloudformation', 'deploy', '--template-file=/w/app/infra/t.yaml', '--stack-name', 's']));
  ok(['s3api', 'put-object', '--bucket', 'b', '--key', 'k', '--body', '/w/app/x.json']);
});

test('a read goes to jobs_awsRun', () => {
  const r = no(['ec2', 'describe-instances'], /is a read: use jobs_awsRun/);
  assert.equal(!r.ok && r.read, true);
});

test('the CLI setup, IAM, Organizations, Account and STS are refused', () => {
  for (const s of ['configure', 'sso', 'login']) no([s, 'set'], /CLI's own setup or sign-in/);
  for (const s of ['iam', 'organizations', 'account', 'sts']) no([s, 'create-thing'], /never changed from a chat/);
});

test('operations creating or handing out credentials, keys or secrets are refused', () => {
  for (const args of [
    ['secretsmanager', 'put-secret-value', '--secret-id', 'x'],
    ['secretsmanager', 'create-secret', '--name', 'x'],
    ['ec2', 'create-key-pair', '--key-name', 'k'],
    ['kms', 'decrypt', '--ciphertext-blob', 'x'],
    ['kms', 'generate-data-key', '--key-id', 'k'],
    ['rds', 'generate-db-auth-token', '--hostname', 'h'],
    ['cognito-idp', 'admin-initiate-auth', '--user-pool-id', 'p'],
    ['ecr', 'get-login-password'],
    ['s3', 'presign', 's3://b/k'],
  ]) no(args, /credential, a key or a secret/);
  no(['ssm', 'put-parameter', '--name', 'n', '--type', 'SecureString', '--value', 'v'], /SecureString/);
});

test("J.O.B.S's own options and the ones that change where a request goes are refused", () => {
  for (const o of ['--profile', '--region', '--endpoint-url', '--debug', '--no-verify-ssl', '--output']) no(['lambda', 'update-function-configuration', o, 'x'], new RegExp(`option ${o} is not allowed`));
  no(['lambda', 'update-function-configuration', '--endpoint-url=https://endpoint.example.test'], /option --endpoint-url is not allowed/);
});

test('local files outside the workspace, ~, .., a stream and no workspace at all are refused', () => {
  no(['s3', 'cp', '/etc/passwd', 's3://b/k'], /outside the open workspace/);
  no(['s3', 'cp', 's3://b/k', '/tmp/out.txt'], /outside the open workspace/);
  no(['s3', 'cp', '../secrets', 's3://b/k'], /climbs out with "\.\."/);
  no(['s3', 'cp', '~/.aws/credentials', 's3://b/k'], /starts with ~/);
  no(['s3', 'cp', '-', 's3://b/k'], /stream/);
  no(['lambda', 'update-function-code', '--function-name', 'f', '--zip-file', 'fileb:///tmp/code.zip'], /outside the open workspace/);
  no(['cloudformation', 'create-stack', '--stack-name', 's', '--template-body', 'file://../../t.yaml'], /climbs out/);
  no(['s3api', 'put-object', '--bucket', 'b', '--key', 'k', '--body', '/etc/hosts'], /outside the open workspace/);
  no(['lambda', 'invoke', '--function-name', 'f', '/etc/out.json'], /outside the open workspace/);
  assert.match((checkAwsWrite(['s3', 'cp', 'a', 's3://b/a'], { roots: [] }) as { reason: string }).reason, /No workspace folder is open/);
  no(['s3', 'cp', 's3://b/a'], /source and a destination/);
  no('lambda update', /list of words/);
  no(['lambda', 'update-function-configuration', 'a\nb'], /control character/);
});

test('a symlink inside the workspace that leads out is refused', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'jobs-writecheck-'));
  try {
    const ws = path.join(base, 'ws');
    const outside = path.join(base, 'outside');
    mkdirSync(ws);
    mkdirSync(outside);
    symlinkSync(outside, path.join(ws, 'link'));
    const where = { roots: [ws], realpath: (p: string) => realpathSync.native(p) };
    const bad = checkAwsWrite(['s3', 'cp', 'link/secret.txt', 's3://b/k'], where);
    assert.ok(!bad.ok);
    assert.match(bad.reason, /through a link/);
    assert.ok(checkAwsWrite(['s3', 'cp', 'real/new.txt', 's3://b/k'], where).ok, 'a file that does not exist yet, inside: fine');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
