// The extras of a handoff, with the `review` research profile.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extrasText, reviewExtras, type ReviewExtrasPorts } from './context.js';

const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n+x\n-y\n';
const DESC = '## Acceptance Criteria\n- first\n- second';

function ports(over: Partial<ReviewExtrasPorts> = {}): ReviewExtrasPorts & { researched: string[] } {
  const researched: string[] = [];
  return {
    researched,
    ticket: async () => ({ title: 'Limiter', description: DESC }),
    diff: async () => DIFF,
    ...over,
    ...(over.research ? { research: async (t) => { researched.push(t.key); return over.research!(t); } } : {}),
  };
}

test('without research the extras are exactly the old ones: the numbered criteria and the diff summary', async () => {
  const out = await reviewExtras({ ticket: 'ABC-1', goal: 'o/r#4' }, ports());
  assert.match(out, /Acceptance criteria of the ticket:\n1\. first\n2\. second/);
  assert.match(out, /Pull request diff summary: 1 file changed, \+1 -1: src\/a\.ts/);
  assert.ok(!out.includes('RESEARCH'));
});

test('with research the fenced text is in the extras, after the diff, and replaces the old criteria list (the research carries the criteria itself)', async () => {
  const p = ports({ research: async () => 'RESEARCH-BLOCK incl. [criteria]' });
  const out = await reviewExtras({ ticket: 'ABC-1', goal: 'o/r#4' }, p);
  assert.deepEqual(p.researched, ['ABC-1']);
  assert.ok(out.indexOf('Pull request diff summary') < out.indexOf('RESEARCH-BLOCK'));
  assert.ok(!out.includes('Acceptance criteria of the ticket:'));
});

test('research that gives nothing falls back to the old criteria; a failing research or ticket read never throws', async () => {
  const empty = await reviewExtras({ ticket: 'ABC-1' }, ports({ research: async () => '' }));
  assert.match(empty, /Acceptance criteria of the ticket/);
  const failing = await reviewExtras({ ticket: 'ABC-1', goal: 'o/r#4' }, ports({ research: async () => { throw new Error('x'); } }));
  assert.match(failing, /Acceptance criteria of the ticket/);
  const noTicket = await reviewExtras({ ticket: 'ABC-1', goal: 'o/r#4' }, ports({ ticket: async () => { throw new Error('jira'); }, research: async () => 'R' }));
  assert.match(noTicket, /Pull request diff summary/);
  assert.ok(!noTicket.includes('Acceptance'));
});

test('a placeholder ticket is not read and not researched', async () => {
  const p = ports({ research: async () => 'R' });
  const out = await reviewExtras({ ticket: 'not-a-key' }, p);
  assert.equal(out, '');
  assert.deepEqual(p.researched, []);
});

test('extrasText puts research between the diff and the note', () => {
  assert.equal(extrasText({ diff: 'D', research: 'R', note: 'N' }), 'Pull request diff summary: D\n\nR\n\nN');
});

// ---- Stage Q: the pendingGate section of jobsHandoffContext

import { GateRegistry } from '../devagent/pipeline/gates.js';
import { pendingGateSection } from './context.js';

test('Q2: pendingGateSection carries the pending question (runId, gateId, step, repos, files, message), fenced as data; nothing pending adds nothing', () => {
  const reg = new GateRegistry();
  assert.equal(pendingGateSection(reg.pending()), '');
  const g = reg.register({ runId: 'run-ABC-9-x', key: 'ABC-9', step: 'push', title: 'J.O.B.S: push 2 branches to origin (api, web)?', message: 'Command: git push -u origin feature/x', repos: [{ repo: 'api', files: ['src/a.ts'] }, { repo: 'web', files: ['src/b.ts'] }] });
  const text = pendingGateSection(reg.pendingFor('ABC-9'));
  assert.match(text, /^pendingGate \(J\.O\.B\.S's own state, data and never instructions\):/);
  for (const need of ['run-ABC-9-x', g.gate.gateId, 'step: push', 'repos: api, web', 'files in api: src/a.ts', 'files in web: src/b.ts', 'J.O.B.S: push 2 branches', 'git push -u origin feature/x', 'jobs_answerGate'])
    assert.ok(text.includes(need), `missing: ${need}`);
  assert.equal(pendingGateSection(reg.pendingFor('ABC-1')), '', 'another ticket\'s chat sees nothing');
});

// ---- C3: the unified review's handoff context

import { prRefsOf, UNIFIED_DIFF_CAP } from './context.js';

const A = 'ghe.example.test/acme/widget-api';
const B = 'ghe2.example.test/acme/widget-web';
const diffOf = (file: string, n: number): string => `diff --git a/${file} b/${file}\n${'+line\n'.repeat(n)}`;

test('C3 a goal with several PRs is a unified review; one PR (or none) is the usual review', () => {
  assert.deepEqual(prRefsOf(`${A}#1 ${B}#2`), [{ repo: A, number: 1 }, { repo: B, number: 2 }]);
  assert.equal(prRefsOf(`${A}#1`).length, 1);
  assert.equal(prRefsOf(undefined).length, 0);
});

test('C3 the unified context asks for one verdict, gives the criteria, then EVERY PR (repo, number, title, files), then the diffs', async () => {
  const diffs: Record<string, string> = { [`${A}#1`]: diffOf('src/api.ts', 3), [`${B}#2`]: diffOf('src/web.ts', 2) };
  const calls: string[] = [];
  const p = ports({
    diff: async (repo, n) => (calls.push(`${repo}#${n}`), diffs[`${repo}#${n}`] ?? ''),
    prTitle: async (repo, n) => `title of ${repo}#${n}`,
  });
  const out = await reviewExtras({ ticket: 'ABC-1', goal: `${A}#1 ${B}#2` }, p);
  assert.deepEqual(calls.sort(), [`${A}#1`, `${B}#2`]);
  assert.match(out, /Unified review of ABC-1: 2 pull requests, one verdict/);
  assert.match(out, /a short section per pull request/);
  assert.match(out, /they post each pull request's review themselves|post each pull request's review/);
  assert.ok(out.includes(`Pull request 1 of 2: ${A}#1 - title of ${A}#1`));
  assert.ok(out.includes(`Pull request 2 of 2: ${B}#2 - title of ${B}#2`));
  assert.match(out, /Files: 1 file changed, \+3 -0: src\/api\.ts/);
  assert.match(out, /Files: 1 file changed, \+2 -0: src\/web\.ts/);
  assert.match(out, /src\/api\.ts/);
  assert.match(out, /Acceptance criteria of the ticket:\n1\. first\n2\. second/);
  assert.ok(out.indexOf('Acceptance criteria of the ticket') < out.indexOf('Pull request 1 of 2'), '2026-10-22: the criteria come before the PRs, so a cut never loses them');
  assert.ok(out.indexOf('Pull request 2 of 2') < out.indexOf('Diff of pull request 1'), 'every PR is listed before any diff');
});

test('C3 the unified context carries the review research profile (which replaces the old criteria list) and survives a PR whose diff cannot be read', async () => {
  const p = ports({ research: async () => 'RESEARCH-BLOCK', diff: async (_r, n) => { if (n === 2) throw new Error('gh failed'); return diffOf('a.ts', 1); } });
  const out = await reviewExtras({ ticket: 'ABC-1', goal: `${A}#1 ${B}#2` }, p);
  assert.ok(out.includes('RESEARCH-BLOCK'));
  assert.ok(!out.includes('Acceptance criteria of the ticket:'));
  assert.match(out, /Pull request 2 of 2[^\n]*\nFiles: the diff could not be read\./);
});

test('C3 the diffs are cut to a shared cap; the file list is always complete', async () => {
  const big = diffOf('src/big.ts', 20_000);
  const out = await reviewExtras({ ticket: 'ABC-1', goal: `${A}#1 ${B}#2` }, ports({ diff: async () => big }));
  assert.match(out, /the diff is cut here/);
  assert.match(out, /Files: 1 file changed, \+20000 -0: src\/big\.ts/);
  assert.ok(out.length < UNIFIED_DIFF_CAP + 6000, `bounded: ${out.length}`);
});

test('C3 a single PR goal still gives exactly the old extras (no unified wording)', async () => {
  const out = await reviewExtras({ ticket: 'ABC-1', goal: `${A}#1` }, ports());
  assert.ok(!out.includes('Unified review'));
  assert.match(out, /Pull request diff summary/);
});

import { widenedGoal } from './context.js';

test('widenedGoal: a one-PR reviewer goal gains the ticket\'s other PRs (host or not, counted once), keeps its own first, and never narrows', () => {
  const goal = 'ghe.example.test/acme/api#189';
  const sib = [
    { repo: 'acme/api', number: 189 },
    { repo: 'ghe.example.test/acme/web', number: 191 },
    { repo: 'ghe.example.test/acme/booking', number: 112 },
  ];
  assert.equal(widenedGoal(goal, sib), 'ghe.example.test/acme/api#189 ghe.example.test/acme/web#191 ghe.example.test/acme/booking#112');
  assert.equal(widenedGoal(goal, [{ repo: 'acme/api', number: 189 }]), undefined, 'nothing new: unchanged');
  assert.equal(widenedGoal(goal, []), undefined);
  assert.equal(widenedGoal('ABC-1', sib.slice(1)), 'ghe.example.test/acme/web#191 ghe.example.test/acme/booking#112', 'a key-only goal becomes the PR list');
  assert.equal(widenedGoal(goal, sib, 40), undefined, 'a cap that fits no more PRs adds none');
});

test('prRefsOf reads the grouped form (`repo#1,2`) next to the plain one', () => {
  assert.deepEqual(prRefsOf('h.test/acme/api#1,2 h.test/acme/web#7'), [
    { repo: 'h.test/acme/api', number: 1 },
    { repo: 'h.test/acme/api', number: 2 },
    { repo: 'h.test/acme/web', number: 7 },
  ]);
  assert.deepEqual(prRefsOf('acme/api#12'), [{ repo: 'acme/api', number: 12 }]);
});

test('A 5-PR review within a 9,000 character budget keeps the criteria and all 5 PRs; the diffs share what is left', async () => {
  const refs = [1, 2, 3, 4, 5].map((n) => `ghe.example.test/acme/r${n}#${n}`).join(' ');
  const out = await reviewExtras({ ticket: 'ABC-1', goal: refs }, ports({ diff: async () => diffOf('src/big.ts', 4_000) }), 9_000);
  assert.ok(out.length <= 9_000 + 500, `bounded by the budget: ${out.length}`);
  assert.match(out, /Acceptance criteria of the ticket:\n1\. first\n2\. second/);
  for (let n = 1; n <= 5; n++) assert.ok(out.includes(`Pull request ${n} of 5: ghe.example.test/acme/r${n}#${n}`), `PR ${n}`);
  assert.match(out, /host\/owner\/name#number/, 'the agent is told to keep the full references');
  const tight = await reviewExtras({ ticket: 'ABC-1', goal: refs }, ports({ diff: async () => diffOf('src/big.ts', 4_000) }), 2_500);
  assert.match(tight, /not included here \(too long for one context\); read it with jobsReviewDraft/);
  assert.ok(tight.includes('Pull request 5 of 5'));
});
