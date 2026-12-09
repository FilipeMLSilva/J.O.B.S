import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { exposedSkip, labOnlyPath } from '../testLabOnly.js';
import { containsProbableSecret, maskSecrets } from './masking.js';

test('a full-shape GitHub token is masked', () => {
  const token = `ghp_${'A'.repeat(36)}`;
  const masked = maskSecrets(`git push https://${token}@github.com/example/repo.git`);
  assert.ok(!masked.includes(token));
  assert.ok(masked.includes('[REDACTED]'));
});

test('a bare prefix alone is not treated as a secret', () => {
  assert.equal(containsProbableSecret('ghp_'), false);
  assert.equal(maskSecrets('just the word ghp_ on its own'), 'just the word ghp_ on its own');
});

test('an AWS access key id is masked', () => {
  const key = `AKIA${'B'.repeat(16)}`;
  assert.ok(!maskSecrets(`export AWS_ACCESS_KEY_ID=${key}`).includes(key));
});

test('a Slack token is masked', () => {
  const token = `xoxb-${'1'.repeat(12)}`;
  assert.ok(!maskSecrets(`SLACK_TOKEN=${token}`).includes(token));
});

test('clean text is untouched', () => {
  const text = 'npm test -- --watch';
  assert.equal(maskSecrets(text), text);
});

test('a multiline PEM block is masked', () => {
  const text = '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJB\n-----END RSA PRIVATE KEY-----';
  assert.ok(containsProbableSecret(text));
  const masked = maskSecrets(text);
  assert.ok(!masked.includes('MIIBOgIBAAJB'));
  assert.ok(masked.includes('[REDACTED]'));
});

test('PEM markers with no body between them are not a match', () => {
  const text = '-----BEGIN RSA PRIVATE KEY----------END RSA PRIVATE KEY-----';
  assert.equal(containsProbableSecret(text), false);
  assert.equal(maskSecrets(text), text);
});

test('a lone PEM begin marker is not a match', () => {
  assert.equal(containsProbableSecret('-----BEGIN RSA PRIVATE KEY-----'), false);
});

test('multiple distinct secrets in one line are all masked', () => {
  const gh = `ghp_${'C'.repeat(36)}`;
  const aws = `AKIA${'D'.repeat(16)}`;
  const masked = maskSecrets(`${gh} and also ${aws}`);
  assert.ok(!masked.includes(gh));
  assert.ok(!masked.includes(aws));
});

test('masking is stateless across repeated calls (no shared regex lastIndex bug)', () => {
  const token = `ghp_${'E'.repeat(36)}`;
  const first = maskSecrets(`a ${token}`);
  const second = maskSecrets(`a ${token}`);
  assert.equal(first, second);
  assert.ok(!first.includes(token));
  assert.ok(!second.includes(token));
});

// M0b (J.O.B.S A7 cleanup): the secret shapes exist twice — this module and
// the Rust mirror at jobs-guard/src/secrets.rs — so both sides run against
// one shared vector file instead of each keeping its own examples. If a
// pattern changes on one side without the other, this test (and
// secrets.rs's matching `matches_the_shared_secret_vectors`) is what catches
// the drift.
interface SecretVector {
  label: string;
  text: string;
}
interface SecretVectorFile {
  matches: SecretVector[];
  not_matches: SecretVector[];
}

const vectorsPath = labOnlyPath('guardVectors');
// `guard-fixtures` is left out of the shipped source copy by design (its planted secrets cannot pass the package scan,
// SOURCE-NOTES.md): there these two tests are skipped and say why, instead of failing the whole file on a missing file.
const NO_VECTORS = exposedSkip('guardVectors');
const vectors: SecretVectorFile = NO_VECTORS ? { matches: [], not_matches: [] } : JSON.parse(fs.readFileSync(vectorsPath, 'utf8'));

test('shared secret vectors: every "matches" row is detected', { skip: NO_VECTORS }, () => {
  assert.ok(vectors.matches.length > 0, 'the shared vector file must not be empty');
  for (const { label, text } of vectors.matches) {
    assert.ok(containsProbableSecret(text), `expected a secret to be detected in vector '${label}': ${text}`);
  }
  console.log(`masking.ts shared secret vectors: ${vectors.matches.length} matches checked (from ${vectorsPath})`);
});

test('shared secret vectors: every "not_matches" row is left alone', { skip: NO_VECTORS }, () => {
  assert.ok(vectors.not_matches.length > 0, 'the shared vector file must not be empty');
  for (const { label, text } of vectors.not_matches) {
    assert.ok(!containsProbableSecret(text), `expected no secret to be detected in vector '${label}': ${text}`);
  }
  console.log(`masking.ts shared secret vectors: ${vectors.not_matches.length} not_matches checked (from ${vectorsPath})`);
});
