// Mutant-killing tests for pipeline/branchGuard.ts (mutation/REPORT.md): whitespace and blank patterns, the empty defaults, the
// conventional default names when git cannot say the default, and the exact hint text of every refusal.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PipelineGitPort } from '../../src/devagent/pipeline/gitOps';
import { branchMatches, checkTicketBranch, protectedBy } from '../../src/devagent/pipeline/branchGuard';

type Head = { kind: 'branch'; name: string } | { kind: 'detached' };

function fakeGit(head: Head, base: string | undefined | Error): PipelineGitPort {
  return {
    currentBranch: async () => head,
    defaultBranch: async () => {
      if (base instanceof Error) throw base;
      return base;
    },
  } as unknown as PipelineGitPort;
}
const on = (name: string): Head => ({ kind: 'branch', name });
const reason = (r: Awaited<ReturnType<typeof checkTicketBranch>>): string => (r.ok ? '' : r.reason);

const PLAIN_HINT = " Switch to the ticket's branch first, then run it again.";

test('a pattern is trimmed before it is matched', () => {
  assert.equal(branchMatches('  staging  ', 'staging'), true);
  assert.equal(branchMatches('\thotfix/*\n', 'hotfix/ABC-1'), true);
  assert.equal(protectedBy('staging', ['  staging ']), '  staging ');
});

test('a blank pattern protects nothing, even for an empty branch name', () => {
  assert.equal(protectedBy('', ['']), undefined);
  assert.equal(protectedBy('', ['   ']), undefined);
  assert.equal(protectedBy('', []), undefined);
});

test('with no extra patterns only the built-in list protects; an unlisted name is free', () => {
  assert.equal(protectedBy('Stryker was here'), undefined);
  assert.equal(protectedBy('feature/x'), undefined);
});

test('no protectedBranches argument means no extra protection', async () => {
  const r = await checkTicketBranch(fakeGit(on('Stryker was here'), 'main'));
  assert.deepEqual(r, { ok: true, branch: 'Stryker was here' });
});

test('git cannot say the default: each conventional default name is refused as the default branch', async () => {
  for (const name of ['main', 'master', 'develop', 'trunk']) {
    const r = await checkTicketBranch(fakeGit(on(name), undefined));
    assert.equal(r.ok, false, name);
    assert.ok(reason(r).includes(`on the default branch (${name})`), name);
  }
  const failing = await checkTicketBranch(fakeGit(on('trunk'), new Error('no remote')));
  assert.match(reason(failing), /default branch \(trunk\)/);
});

test('git cannot say the default: an ordinary branch is fine', async () => {
  assert.deepEqual(await checkTicketBranch(fakeGit(on('feature/ABC-1-x'), undefined)), { ok: true, branch: 'feature/ABC-1-x' });
  assert.deepEqual(await checkTicketBranch(fakeGit(on('trunk-fix'), undefined)), { ok: true, branch: 'trunk-fix' });
});

test('every refusal ends with the plain hint when there is no suggestion', async () => {
  const detached = await checkTicketBranch(fakeGit({ kind: 'detached' }, 'main'));
  assert.equal(reason(detached), `The checkout is on a detached HEAD, so nothing was written: a commit there belongs to no branch.${PLAIN_HINT}`);
  const dflt = await checkTicketBranch(fakeGit(on('trunk'), 'trunk'));
  assert.equal(reason(dflt), `The checkout is on the default branch (trunk), so nothing was written: the next ticket's checkout would carry these changes along.${PLAIN_HINT}`);
  const prot = await checkTicketBranch(fakeGit(on('staging'), 'trunk'), undefined, ['staging']);
  assert.equal(reason(prot), `The checkout is on staging, a protected branch (staging), so nothing was written: work lands there only through review.${PLAIN_HINT}`);
});

test('a suggestion becomes the git switch hint; a missing or failing one falls back to the plain hint', async () => {
  const named = await checkTicketBranch(fakeGit({ kind: 'detached' }, 'main'), async () => 'feature/ABC-1-x');
  assert.ok(reason(named).endsWith(" Switch to the ticket's branch first (for example `git switch -c feature/ABC-1-x`), then run it again."));
  const empty = await checkTicketBranch(fakeGit({ kind: 'detached' }, 'main'), async () => undefined);
  assert.ok(reason(empty).endsWith(PLAIN_HINT));
  const failing = await checkTicketBranch(fakeGit({ kind: 'detached' }, 'main'), async () => Promise.reject(new Error('sidecar down')));
  assert.ok(reason(failing).endsWith(PLAIN_HINT));
});
