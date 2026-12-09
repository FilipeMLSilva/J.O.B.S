import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ghRepoArg, hostMismatchMessage, normalizeRepo, parseRepoRef, repoProblem } from './repoRef.js';

const H = 'ghe.example.com';
const table: [string, string | undefined, string | undefined][] = [
  // input, host, "owner/repo" (undefined host = github.com)
  [`https://${H}/ExampleOrg/example-repo`, H, 'ExampleOrg/example-repo'],
  [`https://${H}/ExampleOrg/example-repo.git`, H, 'ExampleOrg/example-repo'],
  [`https://user@${H}/ExampleOrg/example-repo.git/`, H, 'ExampleOrg/example-repo'],
  [`git@${H}:ExampleOrg/example-repo.git`, H, 'ExampleOrg/example-repo'],
  [`git@${H}:ExampleOrg/example-repo`, H, 'ExampleOrg/example-repo'],
  [`ssh://git@${H}/ExampleOrg/example-repo.git`, H, 'ExampleOrg/example-repo'],
  [`ssh://git@${H}:2222/ExampleOrg/example-repo.git`, H, 'ExampleOrg/example-repo'],
  [`${H}/ExampleOrg/example-repo`, H, 'ExampleOrg/example-repo'],
  ['ExampleOrg/example-repo', undefined, 'ExampleOrg/example-repo'],
  ['https://github.com/acme/orders-api.git', undefined, 'acme/orders-api'],
  ['git@github.com:acme/orders-api.git', undefined, 'acme/orders-api'],
  ['github.com/acme/orders-api', undefined, 'acme/orders-api'],
  ['acme/orders.api', undefined, 'acme/orders.api'],
];
for (const [input, host, ownerRepo] of table) {
  test(`parseRepoRef: ${input}`, () => {
    const ref = parseRepoRef(input);
    assert.ok(ref, 'parses');
    assert.equal(`${ref.owner}/${ref.repo}`, ownerRepo);
    assert.equal(ref.host, host ?? 'github.com');
    assert.equal(ghRepoArg(ref), host ? `${host}/${ownerRepo}` : ownerRepo);
  });
}

for (const bad of ['', '   ', `${H}/example-repo`, 'justaname', '-rf/x', 'a/b/c/d', 'https://github.com/only', 'a b/c', '--repo/x', 'x/..']) {
  test(`parseRepoRef rejects ${JSON.stringify(bad)}`, () => {
    assert.equal(parseRepoRef(bad), undefined);
    assert.throws(() => normalizeRepo(bad), /refused/);
  });
}

test('the reported bug: host/repo with the org missing is explained, never used as owner', () => {
  assert.match(repoProblem(`${H}/example-repo`) ?? '', /host with no organisation/);
  assert.match(repoProblem(`${H}/example-repo`) ?? '', new RegExp(`${H}/<organisation>/example-repo`));
  assert.equal(repoProblem('ExampleOrg/example-repo'), undefined);
  assert.equal(repoProblem(''), undefined);
});

test('hostMismatchMessage names both hosts and the login command', () => {
  const ref = parseRepoRef(`https://${H}/ExampleOrg/example-repo`)!;
  assert.equal(hostMismatchMessage(ref, ['github.com']), `signed in to github.com, but this repo is on ${H}; run \`gh auth login --hostname ${H}\``);
  assert.equal(hostMismatchMessage(ref, ['github.com', H]), undefined);
  assert.equal(hostMismatchMessage(parseRepoRef('a/b')!, ['github.com']), undefined, 'a bare owner/repo carries no host to mismatch');
});

test('assertRepo (every gh --repo call site) routes through the same parser', async () => {
  const { assertRepo } = await import('./live/allowList.js');
  assert.equal(assertRepo(`git@${H}:ExampleOrg/example-repo.git`), `${H}/ExampleOrg/example-repo`);
  assert.equal(assertRepo('https://github.com/acme/orders-api.git'), 'acme/orders-api');
  assert.equal(assertRepo('acme/orders-api'), 'acme/orders-api');
  assert.throws(() => assertRepo(`${H}/example-repo`), /refused/);
  assert.throws(() => assertRepo('--repo'), /refused/);
});
