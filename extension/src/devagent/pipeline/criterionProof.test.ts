import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CriteriaMarks, MemoryMarksStore } from '../../acceptance/marks.js';
import { autoProofs, checkProof, type ProofPorts } from './criterionProof.js';
import { GateRegistry, NO_FURTHER_CHANGE } from './gates.js';
import { gateOptions } from './gateOptions.js';
import { recordProof } from './proofRecord.js';
import { readJournal, RunJournal } from './runJournal.js';

const KEY = 'ABC-2056';
const ACC2 = 'The Cypress test for the orders error runs (it is no longer skipped)';

function record(code = 0, command = 'yarn test:e2e', output = '✔  orders.cy.ts   11/11') {
  const dir = mkdtempSync(join(tmpdir(), 'proof-'));
  const j = new RunJournal(dir, () => Date.UTC(2026, 11, 3, 12, 2, 37));
  const path = j.begin(KEY, `${KEY}-run1`);
  j.append(KEY, 'line', { text: 'tests' });
  j.append(KEY, 'command', { command, cwd: '/w', code, ms: 1000, timedOut: false, output });
  return { path, read: readJournal(path), dir };
}

const ports = (r: ReturnType<typeof record>, ci?: ProofPorts['ci']): ProofPorts => ({ journals: () => [{ path: r.path, read: r.read }], ...(ci ? { ci } : {}), file: async () => ({ sha256: 'ab'.repeat(32), bytes: 2048 }), now: () => 1 });

test('J.O.B.S proves it from its own run record', () => {
  const r = record();
  const unmet = [{ acc: 'ACC-2', text: ACC2, reason: 'The checker cannot see the Cypress result, so it cannot confirm the test ran.' }];
  const spec = { path: 'cypress/e2e/orders.cy.ts', content: "describe('orders errors', () => { it('shows the error', () => {}); });" };
  const [p] = autoProofs({ unmet, tests: [spec], record: r, since: 0, now: 5 });
  assert.equal(p!.acc, 'ACC-2');
  assert.equal(p!.proof.by, 'jobs');
  assert.equal(p!.proof.ref, `${KEY}-run1#2`);
  assert.match(p!.proof.checked, /`yarn test:e2e` exited 0 at 12:02:37.*its output names orders\.cy\.ts.*no skip, only or pending left.*hash chain holds/);
  // nothing is proven when the test is still skipped, the suite failed, the checker's reason is about the code, or the run is older than the change
  assert.equal(autoProofs({ unmet, tests: [{ ...spec, content: "describe.skip('x', () => {})" }], record: r, since: 0, now: 5 }).length, 0);
  assert.equal(autoProofs({ unmet, tests: [spec], record: record(1), since: 0, now: 5 }).length, 0);
  assert.equal(autoProofs({ unmet: [{ ...unmet[0]!, reason: 'The test asserts the wrong message.' }], tests: [spec], record: r, since: 0, now: 5 }).length, 0);
  assert.equal(autoProofs({ unmet, tests: [spec], record: r, since: Date.UTC(2026, 11, 3, 13), now: 5 }).length, 0);
  // a broken chain proves nothing
  const lines = readFileSync(r.path, 'utf8').replace('"code":0', '"code":0 ').split('\n');
  writeFileSync(r.path, lines.join('\n').replace('11/11', '12/12'));
  assert.equal(autoProofs({ unmet, tests: [spec], record: { path: r.path, read: readJournal(r.path) }, since: 0, now: 5 }).length, 0);
});

test('An AI proves only with evidence J.O.B.S checks (a run record command that exited 0, a CI run that succeeded); the person may also give a file, a link or their account', async () => {
  const r = record();
  const ai = { key: KEY, by: 'ai' as const, who: 'the Dev chat (AI)', what: 'the orders spec ran and passed' };
  const ok = await checkProof({ ...ai, kind: 'run', ref: `${KEY}-run1#2` }, ports(r));
  assert.ok(ok.ok && /entry #2: `yarn test:e2e` exited 0/.test(ok.proof.checked));
  const failed = await checkProof({ ...ai, kind: 'run', ref: '#2' }, ports(record(1)));
  assert.ok(!failed.ok && /exited 1/.test(failed.reason));
  assert.ok(!(await checkProof({ ...ai, kind: 'run', ref: `${KEY}-run1#1` }, ports(r))).ok, 'a line is not a command');
  for (const kind of ['file', 'link', 'note'] as const) {
    const out = await checkProof({ ...ai, kind, ref: 'https://ci.example.test/run/7' }, ports(r));
    assert.ok(!out.ok && /evidence J\.O\.B\.S can check itself/.test(out.reason), kind);
  }
  const ci = (conclusion: string): ProofPorts['ci'] => async () => ({ conclusion, name: 'e2e', headSha: 'abcdef1234567', url: 'https://ghe.example.test/acme/web/actions/runs/7' });
  const green = await checkProof({ ...ai, kind: 'ci', ref: 'https://ghe.example.test/acme/web/actions/runs/7' }, ports(r, ci('success')));
  assert.ok(green.ok && /CI run "e2e" concluded success on commit abcdef1234/.test(green.proof.checked));
  const red = await checkProof({ ...ai, kind: 'ci', ref: 'https://ghe.example.test/acme/web/actions/runs/7' }, ports(r, ci('failure')));
  assert.ok(!red.ok && /concluded failure/.test(red.reason));
  const person = { key: KEY, by: 'person' as const, who: 'you (fs)' };
  const file = await checkProof({ ...person, kind: 'file', ref: 'report.html', what: 'Cypress report of the staging run' }, ports(r));
  assert.ok(file.ok && file.proof.sha256 === 'ab'.repeat(32) && /attested by the person/.test(file.proof.checked));
  assert.ok(!(await checkProof({ ...person, kind: 'note', ref: '', what: 'tested it' }, ports(r))).ok, 'an account says what, where and the result');
});

test('A recorded proof is the criterion\'s mark (you > proof > agent), says AI or human, and checks again once every failing criterion of the question is verified', async () => {
  const r = record();
  const marks = new CriteriaMarks(new MemoryMarksStore(), () => 10);
  const rows = [{ text: 'A failed load shows the error' }, { text: ACC2 }, { text: 'Nothing else changes' }];
  marks.fromAgent(KEY, rows, [{ acc: 'ACC-2', state: 'not', note: 'cannot see the result' }], 'checker');
  const gates = new GateRegistry(() => 1);
  const asked = gates.register({ runId: 'r1', step: 'tests', repos: [], key: KEY, title: `${NO_FURTHER_CHANGE} for the failing validation check of ${KEY}`, message: 'ACC-2 is not met: cannot see the Cypress result' });
  const out = await recordProof({ key: KEY, criterion: 'ACC-2', by: 'ai', who: 'the Dev chat (AI)', kind: 'run', ref: `${KEY}-run1#2`, what: 'the orders spec ran and passed' }, { rows, marks, ports: ports(r), gates, via: 'the chat (AI proof)' });
  assert.ok(out.ok && out.rechecked);
  assert.deepEqual(await asked.answer, { action: 'recheck' });
  const m = marks.marksFor(KEY, rows)[1]!;
  assert.equal(m.state, 'met');
  assert.equal(m.by, 'proof');
  assert.match(m.note!, /^Verified by AI, checked by J\.O\.B\.S \(the Dev chat \(AI\)\)/);
  marks.toggle(KEY, rows, 1);
  assert.equal(marks.marksFor(KEY, rows)[1]!.by, 'you', 'your own mark still wins');
  assert.ok(!(await recordProof({ key: KEY, criterion: 'ACC-9', by: 'ai', who: 'x', kind: 'run', ref: '#2', what: 'the orders spec ran' }, { rows, marks, ports: ports(r), via: 'the chat' })).ok);
});

test('The "nothing more to change" question has its own options; recheck answers only it', () => {
  const opts = gateOptions('tests', 1, `${NO_FURTHER_CHANGE} for the failing validation check of ${KEY}`);
  assert.deepEqual(opts.map((o) => `${o.label}=${o.action}`), ['Verified externally=recheck', 'Check again=recheck', 'Go on, not verified=approve', 'Stop=decline', 'Send back with instructions=revise'], 'the answers, then Stop, then the words');
  assert.equal(gateOptions('tests')[0]!.label, 'Run the tests again', 'the suites question keeps its own');
  const gates = new GateRegistry(() => 1);
  const other = gates.register({ runId: 'r1', step: 'validation', repos: [], key: KEY, title: 'validate?', message: '' });
  assert.equal(gates.answer('r1', other.gate.gateId, { action: 'recheck' }).ok, false);
});

test('The suites that passed in this checkout after the change was last written, from every intact run record', async () => {
  const { passedSince } = await import('./criterionProof.js');
  const dir = mkdtempSync(join(tmpdir(), 'passed-'));
  let now = Date.UTC(2026, 11, 3, 12, 0);
  const j = new RunJournal(dir, () => now);
  j.begin(KEY, 'early');
  j.append(KEY, 'command', { command: 'yarn test:e2e', cwd: '/wt', code: 0, ms: 1, timedOut: false });
  now += 60_000;
  j.append(KEY, 'command', { command: 'npx tsc --noEmit', cwd: '/wt', code: 0, ms: 1, timedOut: false });
  j.append(KEY, 'command', { command: 'yarn test', cwd: '/other', code: 0, ms: 1, timedOut: false });
  j.append(KEY, 'command', { command: 'yarn test', cwd: '/wt', code: 1, ms: 1, timedOut: false });
  const recs = j.list(KEY).map((path) => ({ path, read: readJournal(path) }));
  assert.deepEqual(passedSince(recs, '/wt', 0).map((p) => p.command), ['yarn test:e2e'], 'a test command, in this checkout, that passed');
  assert.deepEqual(passedSince(recs, '/wt/', Date.UTC(2026, 11, 3, 12, 0, 30)), [], 'written since: not this change');
});

test('Review A-02: an AI run proof must be a test command (a git status or a lint proves no criterion); it keeps when and where the command ran', async () => {
  const ai = { key: KEY, by: 'ai' as const, who: 'the Dev chat (AI)', what: 'the orders spec ran and passed', kind: 'run' as const };
  const lint = await checkProof({ ...ai, ref: `${KEY}-run1#2` }, ports(record(0, 'git status')));
  assert.ok(!lint.ok && /not a test command/.test(lint.reason));
  const ok = await checkProof({ ...ai, ref: `${KEY}-run1#2` }, ports(record()));
  assert.ok(ok.ok && ok.proof.cwd === '/w' && ok.proof.evidenceAt === Date.UTC(2026, 11, 3, 12, 2, 37));
  const person = await checkProof({ ...ai, by: 'person', who: 'you', ref: `${KEY}-run1#2` }, ports(record(0, 'git status')));
  assert.ok(person.ok, 'a person attests their own run proof');
});
