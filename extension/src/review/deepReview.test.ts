//the one in-depth review engine, with fakes.
import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryLedgerStore, WorkLedger } from '../cockpit/ledger.js';
import { agentJobQuery } from '../handoff/dispatch.js';
import { chatText, DeepReviews, metEvidence, parsePass, partsOf, passPrompt, proposedOf, type DeepReviewPorts } from './deepReview.js';
import type { IntegrationEvidence } from './integration.js';

const NOW = Date.parse('2026-11-17T12:00:00Z');
const REPO = 'ghe.example.test/acme/widget-api';
const DIFF = 'diff --git a/src/export.ts b/src/export.ts\n--- a/src/export.ts\n+++ b/src/export.ts\n@@ -1 +1,2 @@\n-old\n+export function toCsv() {}\n+// empty rows\n';
const CRITERIA = ['ACC-1: The report exports as CSV', 'ACC-2: An empty report exports a header only'];
const MET = JSON.stringify({
  criteria: [
    { acc: 'ACC-1', verdict: 'met', evidence: 'src/export.ts:1 toCsv writes the rows' },
    { acc: 'ACC-2', verdict: 'met', evidence: 'src/export.ts:2 the empty case writes the header' },
  ],
  findings: [{ severity: 'minor', file: 'src/export.ts', line: 1, problem: 'No doc comment.', impact: 'Readers guess.', fix: 'Add one.' }],
  intent: { match: 'yes', summary: 'Exports the report as the ticket asks.' },
  edgeCases: ['an empty report: header only'],
});

function evidence(over: Partial<IntegrationEvidence> = {}): IntegrationEvidence {
  return { checkoutRoots: ['acme/widget-api at abc1234'], checkoutFiles: [{ path: 'src/export.ts', content: 'export function toCsv() {}\n' }], integration: [{ title: 'Checks: passed', text: 'ok' }], summary: '1 file(s), checks passed (1)', checks: { ok: true }, ...over };
}

function rig(opts: { answer?: (prompt: string, n: number) => string | Error | Promise<string>; evidence?: IntegrationEvidence; noIntegration?: boolean; extra?: Partial<DeepReviewPorts> } = {}) {
  const ledger = new WorkLedger(new MemoryLedgerStore(), () => NOW);
  const steps: number[] = [];
  const asked: string[] = [];
  const held: { repo: string; number: number; body: string; proposed: { verdict: string; why: string } }[] = [];
  const marks: { acc: string; state: string }[][] = [];
  const ports: DeepReviewPorts = {
    ticket: async () => ({ title: 'Export the report', description: 'Export it as CSV.' }),
    criteria: async () => CRITERIA,
    research: async () => '',
    siblings: async () => [],
    diff: async () => DIFF,
    ...(opts.noIntegration ? {} : { integration: async () => opts.evidence ?? evidence() }),
    ask: async (prompt) => {
      asked.push(prompt);
      const a = opts.answer ? await opts.answer(prompt, asked.length) : MET;
      if (a instanceof Error) throw a;
      return a;
    },
    hold: async (d) => void held.push(d),
    mark: (_k, _c, v) => void marks.push(v),
    ledger: {
      began: (key) => void ledger.dispatch('review', { key }, key),
      step: (key, step, line) => {
        ledger.noteReviewStep(key, step, line);
        const at = ledger.openReview(key)?.reviewStep;
        if (at !== undefined && steps[steps.length - 1] !== at) steps.push(at);
      },
      done: (key, line, result) => {
        ledger.noteReviewStep(key, 4, line, result);
        steps.push(4);
      },
      stopped: (key, _step, reason) => ledger.reviewStopped(ledger.agentId('review', { key }), reason),
    },
    trace: () => undefined,
    now: () => NOW,
    ...opts.extra,
  };
  return { deep: new DeepReviews(ports), ledger, steps, asked, held, marks };
}

test('the five review milestones move in order, and the verdict is held as a draft with J.O.B.S\'s proposal', async () => {
  const r = rig();
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  const s = (await r.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'done');
  assert.deepEqual(r.steps, [0, 1, 2, 3, 4]);
  const rec = r.ledger.openReview('ABC-1')!;
  assert.equal(rec.status, 'done');
  assert.match(rec.result ?? '', /Verdict card/);
  assert.equal(r.held.length, 1);
  assert.equal(r.held[0]!.proposed.verdict, 'approve');
  assert.match(r.held[0]!.body, /\*\*Met\*\* ACC-1/);
  assert.match(r.held[0]!.body, /### Minor\n1\. `src\/export\.ts:1`/);
  assert.deepEqual(r.marks[0]!.map((m) => [m.acc, m.state]), [['ACC-1', 'met'], ['ACC-2', 'met']]);
  assert.match(r.asked[0]!, /<<<CHANGED_FILES[\s\S]*the whole file as it is in the pull request/);
});

test('"unclear" is a verdict on ONE criterion with its reason, never the whole review; met without file:line evidence is unclear; 2.5.6: it is listed to verify by hand and does not block', async () => {
  const answer = JSON.stringify({ criteria: [{ acc: 'ACC-1', verdict: 'met', evidence: 'it looks fine' }, { acc: 'ACC-2', verdict: 'unclear' }], findings: [], intent: { match: 'partly', summary: 's' }, edgeCases: [] });
  const r = rig({ answer: () => answer });
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  const s = (await r.deep.wait('ABC-1'))!;
  assert.equal(s.status, 'done', 'the review concludes');
  assert.deepEqual(s.verdicts!.map((c) => [c.acc, c.verdict, c.reason]), [['ACC-1', 'unclear', 'judged met, but with no file:line, test or check as evidence'], ['ACC-2', 'unclear', 'the change does not show it']]);
  // approve, with what to verify by hand
  assert.equal(r.held[0]!.proposed.verdict, 'approve');
  assert.match(r.held[0]!.proposed.why, /0 of 2 criteria verified, 2 to verify by hand/);
  assert.match(r.held[0]!.body, /\*\*Unverified\*\* ACC-2: [^\n]*Not verified here: the change does not show it/);
  assert.match(r.held[0]!.body, /### To verify by hand\n- \[ \] ACC-1: [\s\S]*- \[ \] ACC-2: /);
  assert.deepEqual(r.marks[0], [], 'unclear criteria are left unmarked');
});

test('a failed model step is tried once more, then the review STOPS there with the reason (Needs you); no verdict is made up', async () => {
  const r = rig({ answer: () => new Error('the model timed out') });
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  const s = (await r.deep.wait('ABC-1'))!;
  assert.equal(r.asked.length, 2, 'once, and once more');
  assert.equal(s.status, 'stopped');
  assert.equal(s.step, 2);
  assert.match(s.reason!, /the code review of acme\/widget-api#7 failed twice: the model timed out/);
  assert.equal(r.held.length, 0);
  const rec = r.ledger.openReview('ABC-1')!;
  assert.equal(rec.gate, 'stopped');
  assert.match(rec.result!, /stopped at Code, quality, intent, edge cases/);
  assert.equal(r.ledger.toRuns().find((x) => x.key === 'ABC-1')!.dispatch!.stopped, true, 'Needs you: Stopped');
  // Unreadable once, then readable: the retry carries it on.
  const again = rig({ answer: (_p, n) => (n === 1 ? 'no json here' : MET) });
  again.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  assert.equal((await again.deep.wait('ABC-1'))!.status, 'done');
});

test('no checkout possible ends the review at Check out the repos with the reason, before any model call', async () => {
  const r = rig({ evidence: evidence({ checkoutRoots: [], checkoutFiles: [], summary: 'not checked out (there is no local checkout of acme/widget-api on this machine)' }) });
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  const s = (await r.deep.wait('ABC-1'))!;
  assert.deepEqual([s.status, s.step], ['stopped', 1]);
  assert.match(s.reason!, /could not be checked out \(not checked out \(there is no local checkout/);
  assert.equal(r.asked.length, 0);
});

test('a failing configured check is a blocking finding: changes are requested even with every criterion met', async () => {
  const r = rig({ evidence: evidence({ checks: { ok: false, label: 'npm test', detail: '2 failing' } }) });
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  await r.deep.wait('ABC-1');
  assert.equal(r.held[0]!.proposed.verdict, 'request-changes');
  assert.match(r.held[0]!.proposed.why, /1 blocking finding/);
  assert.match(r.held[0]!.body, /### Blocking\n1\. `\(configured checks\)`: The configured check npm test fails/);
});

test('one review per ticket: a second start while it runs starts nothing, and the chat follows the same review', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const r = rig({ answer: async () => (await gate, MET) });
  assert.equal(r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]).started, true);
  assert.equal(r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]).started, false);
  const following = r.deep.forChat('ABC-1', { repo: 'acme/widget-api', number: 7 });
  release();
  const text = await following;
  assert.match(text, /\[x\] Code, quality, intent, edge cases\n\[x\] Verdict\n\[waiting for the person\] Validate & post/);
  assert.match(text, /ACC-1 Met \(src\/export\.ts:1/);
  assert.equal(r.held.length, 1, 'one review, one draft');
});

test('Open the review chat loads the review so far into the chat\'s first message, and says not to start another', () => {
  const r = rig();
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  const state = chatText(r.deep.state('ABC-1')!, undefined, 6_000);
  const q = agentJobQuery({ kind: 'review', role: 'reviewer', key: 'ABC-1', id: 'h-1', state });
  assert.match(q, /\(handoff h-1\): load it with the jobs handoff tool/);
  assert.match(q, /do not start another review: call jobsReviewDraft/);
  assert.match(q, /<<<BACKGROUND_REVIEW\nThe review of ABC-1 is running in the background, at Description & criteria/);
  assert.doesNotMatch(agentJobQuery({ kind: 'review', role: 'reviewer', key: 'ABC-1', id: 'h-1' }), /BACKGROUND_REVIEW/, 'without a state: the review as before');
});

test('a large pull request is read in parts within the cap; a file that does not fit is named, never dropped silently', () => {
  const big = 'x'.repeat(9_000);
  const diff = ['a.ts', 'b.ts', 'c.ts'].map((f) => `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1 +1 @@\n+${f === 'c.ts' ? big : 'y'}\n`).join('');
  const files = [{ path: 'a.ts', content: 'a'.repeat(5_000) }, { path: 'b.ts', content: 'b'.repeat(5_000) }];
  const { parts, notRead } = partsOf(diff, files, 8_000);
  assert.deepEqual(parts.map((p) => p.files.map((f) => f.path)), [['a.ts'], ['b.ts']]);
  assert.deepEqual(notRead.map((n) => n.split(':')[0]), ['c.ts', 'c.ts']);
  assert.match(notRead.join('\n'), /c\.ts: not read \(\d+ characters, larger than one model call\)/);
});

test('the model answer is read strictly: not the review JSON is a failure (tried again), a criterion left out is unclear', () => {
  assert.throws(() => parsePass('I think it is fine.', CRITERIA), /did not answer with the review JSON/);
  const p = parsePass(JSON.stringify({ criteria: [{ acc: 'ACC-2', verdict: 'not met', evidence: 'src/export.ts:2 writes nothing' }], findings: [] }), CRITERIA);
  assert.deepEqual(p.criteria.map((c) => [c.acc, c.verdict]), [['ACC-1', 'unclear'], ['ACC-2', 'not met']]);
  assert.equal(p.criteria[0]!.reason, 'the review did not judge it');
});

test('Stop on one review\'s row ends that review at its next step (stopped by you, nothing posted); a review of another ticket goes on', async () => {
  let release!: () => void;
  const hold = new Promise<void>((res) => (release = res));
  const r = rig({ answer: async (prompt) => (/ABC-1/.test(prompt) ? (await hold, MET) : MET) });
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  r.deep.start('ABC-2', [{ repo: REPO, number: 8 }]);
  await new Promise((res) => setTimeout(res, 5));
  assert.equal(r.deep.stop('abc-1'), true);
  assert.equal(r.deep.stop('ABC-9'), false, 'nothing running there: nothing stopped');
  release();
  const [one, two] = [await r.deep.wait('ABC-1'), await r.deep.wait('ABC-2')];
  assert.equal(one?.status, 'stopped');
  assert.match(one?.reason ?? '', /^Stopped by you/);
  assert.equal(two?.status, 'done');
  assert.deepEqual(r.held.map((h) => h.number), [8], 'only the review that went on held its verdict');
  assert.equal(r.ledger.openReview('ABC-1')?.gate, 'stopped');
  // a new review of the stopped ticket runs again
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  assert.equal((await r.deep.wait('ABC-1'))?.status, 'done');
});

test('The ticket\'s already-reviewed pull requests and this one\'s description are part of the review, and criteria they carry do not block it', async () => {
  const UNCLEAR = JSON.stringify({ criteria: [{ acc: 'ACC-1', verdict: 'met', evidence: 'src/export.ts:1' }, { acc: 'ACC-2', verdict: 'unclear', reason: 'the change does not show the empty case' }], findings: [], intent: { match: 'yes', summary: 'A follow-up fix.' }, edgeCases: [] });
  const r = rig({ answer: () => UNCLEAR, extra: { delivered: async () => [{ repo: REPO, number: 6, title: 'The export', state: 'already reviewed by you, no commit since' }], describe: async () => 'Fixes the deploy after #6 merged.' } });
  r.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  await r.deep.wait('ABC-1');
  assert.match(r.asked[0]!, /THIS PULL REQUEST'S DESCRIPTION \(acme\/widget-api#7[^)]*\):\nFixes the deploy after #6 merged\./);
  assert.match(r.asked[0]!, /acme\/widget-api#6 "The export" \(already reviewed by you, no commit since\)/);
  assert.equal(r.held[0]!.proposed.verdict, 'approve');
  assert.match(r.held[0]!.proposed.why, /the other 1 carried by the ticket's other pull requests/);
  const alone = rig({ answer: () => UNCLEAR });
  alone.deep.start('ABC-1', [{ repo: REPO, number: 7 }]);
  await alone.deep.wait('ABC-1');
  // alone, an unverified criterion is listed for the person to verify; it does not request changes
  assert.equal(alone.held[0]!.proposed.verdict, 'approve');
  assert.match(alone.held[0]!.proposed.why, /1 to verify by hand/);
});

test('The review verifies before it judges: a test or a passing check is evidence for "met"; an unverified criterion says how to check it', () => {
  assert.ok(metEvidence('src/cart.ts:42 rounds each line'));
  assert.ok(metEvidence('covered by src/cart.test.ts: rounds each line'));
  assert.ok(metEvidence('the CI check unit-tests passed on this head'));
  assert.ok(!metEvidence('it looks fine'));
  const p = parsePass(JSON.stringify({ criteria: [{ acc: 'ACC-1', verdict: 'unclear', reason: 'needs a device', verify: 'open the app on iOS and pay by card' }], findings: [] }), ['ACC-1: pay by card']);
  assert.deepEqual([p.criteria[0]!.verdict, p.criteria[0]!.verify], ['unclear', 'open the app on iOS and pay by card']);
  assert.deepEqual(proposedOf(p.criteria, []), { verdict: 'approve', why: 'nothing blocks; 0 of 1 criteria verified, 1 to verify by hand (listed)' });
  assert.equal(proposedOf([{ ...p.criteria[0]!, verdict: 'partly' }, p.criteria[0]!], []).verdict, 'request-changes', 'what the change gets wrong still blocks');
  assert.equal(proposedOf(p.criteria, [{ severity: 'blocking', file: 'a.ts', line: 1, problem: 'x', impact: '', fix: '' }]).verdict, 'request-changes');
  assert.match(passPrompt({ key: 'ABC-1', ticket: { title: 't', description: '' }, criteria: ['ACC-1: pay by card'], research: '', pr: { repo: 'acme/app', number: 1 } as never, others: [], part: { files: [] } as never, index: 0, total: 1, elsewhere: [] }), /Verify each criterion before you judge it[\s\S]*Being unable to run something is no reason to fail a criterion/);
});

import { concreteGap } from './deepReview.js';

test('"partly" is never final: with a named gap it is not met for exactly that, with nothing named it is for the person to verify', () => {
  const answer = (verdict: string, extra: Record<string, string>): string => JSON.stringify({ criteria: [{ acc: 'ACC-1', verdict, evidence: 'src/a.ts:3', ...extra }], findings: [], intent: { match: 'yes', summary: 's' }, edgeCases: [] });
  const gap = parsePass(answer('partly', { missing: 'the reminder is never sent for orders created inside the 5 minute window (src/cron.ts)' }), ['ACC-1: reminder']);
  assert.equal(gap.criteria[0]!.verdict, 'not met');
  assert.match(gap.criteria[0]!.reason!, /^missing: the reminder is never sent/);
  const vague = parsePass(answer('partly', { reason: 'not fully robust' }), ['ACC-1: reminder']);
  assert.equal(vague.criteria[0]!.verdict, 'unclear');
  assert.equal(concreteGap('could be more robust'), false);
  assert.match(passPrompt({ key: 'ABC-1', ticket: { title: 't', description: 'd' }, criteria: ['ACC-1: x'], research: '', pr: { repo: 'o/r', number: 1 } as never, others: [], part: { files: [] } as never, index: 0, total: 1, elsewhere: [] }), /Be conclusive/);
});
