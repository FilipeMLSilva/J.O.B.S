// The run journal (runJournal.ts): one hash-chained record per run, written by code; tampering is found; secrets never land in it.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { GateRegistry } from './gates.js';
import { journaledRunner, journalMarkdown, journalSection, readJournal, resultWords, RunJournal, verifyJournal, watchGatesForJournal } from './runJournal.js';

const clock = () => {
  let t = Date.parse('2026-12-03T09:14:00Z');
  return () => (t += 1000);
};

test('a run\'s journal is one hash-chained file: every entry links to the one before; a changed, removed or inserted entry breaks it', () => {
  const j = new RunJournal(mkdtempSync(join(tmpdir(), 'jobs-journal-')), clock());
  const path = j.begin('abc-1', 'ABC-1-x1', { ticket: 'ABC-1' });
  j.append('ABC-1', 'line', { text: '[jobs-devagent] step research' });
  j.append('ABC-1', 'command', { command: 'yarn test', cwd: '/w', code: 0, ms: 1200, timedOut: false, output: 'ok' });
  j.append('ABC-9', 'line', { text: 'no run of ABC-9 is open: nothing written' });
  j.end('ABC-1', { kind: 'delivered', text: 'PR #7' });
  j.append('ABC-1', 'line', { text: 'after the end: nothing written' });
  const read = readJournal(path);
  assert.equal(read.intact, true);
  assert.deepEqual(read.entries.map((e) => [e.seq, e.kind]), [[0, 'run'], [1, 'line'], [2, 'command'], [3, 'end']]);
  const lines = readFileSync(path, 'utf8').trim().split('\n');
  const edited = lines.map((l, n) => (n === 2 ? l.replace('"code":0', '"code":1') : l));
  assert.deepEqual([verifyJournal(edited).intact, verifyJournal(edited).brokenAt], [false, 2]);
  assert.equal(verifyJournal(lines.filter((_, n) => n !== 1)).intact, false, 'a removed entry');
  assert.equal(verifyJournal([lines[0]!, lines[0]!, ...lines.slice(1)]).intact, false, 'an inserted entry');
  writeFileSync(path, `${edited.join('\n')}\n`);
  assert.match(journalMarkdown(readJournal(path), path), /BROKEN at line 3/);
});

test('secrets are masked, a command keeps the end of its output, and a second run of the ticket gets its own file', () => {
  const j = new RunJournal(mkdtempSync(join(tmpdir(), 'jobs-journal-')), clock());
  const first = j.begin('ABC-2', 'r1');
  j.append('ABC-2', 'command', { command: 'yarn test', cwd: '/w', code: 1, ms: 10, timedOut: false, output: `${'x'.repeat(9000)}\nGITHUB_TOKEN=ghp_${'a'.repeat(36)}\nthe end` });
  j.end('ABC-2', { kind: 'refused' });
  const second = j.begin('ABC-2', 'r1');
  assert.notEqual(first, second);
  const out = String(readJournal(first).entries[1]!.data.output);
  assert.ok(out.endsWith('the end') && out.length < 4100, 'the end of the output is kept');
  assert.ok(!out.includes(`ghp_${'a'.repeat(36)}`), 'the token is masked');
  assert.deepEqual(j.list('abc-2').length, 2);
});

test('commands, questions and tool results reach the journal through the runner and the gate registry; the handoff section says where it is', async () => {
  const j = new RunJournal(mkdtempSync(join(tmpdir(), 'jobs-journal-')), clock());
  const path = j.begin('ABC-3', 'r');
  const runner = journaledRunner({ run: async () => ({ code: 1, output: 'Could not find Cypress test run results', timedOut: false, ms: 48_000 }) }, 'ABC-3', () => j);
  await runner.run('yarn test:e2e', '/w', 60_000);
  const gates = new GateRegistry();
  const off = watchGatesForJournal(gates, () => j);
  const asked = gates.register({ runId: 'run-ABC-3-1', key: 'ABC-3', step: 'tests', repos: [{ repo: 'acme/web', files: [] }], title: 'J.O.B.S: 1 test suite could not run', message: 'e2e could not run' } as never).answer;
  const pending = gates.pendingFor('ABC-3')[0]!;
  gates.answer(pending.runId, pending.gateId, { action: 'decline' }, 'the chat');
  await asked;
  off();
  const read = readJournal(path);
  assert.equal(read.intact, true);
  const cmd = read.entries.find((e) => e.kind === 'command')!;
  assert.deepEqual([cmd.data.command, cmd.data.code, cmd.data.ms], ['yarn test:e2e', 1, 48_000]);
  const g = read.entries.filter((e) => e.kind === 'gate').map((e) => [e.data.event, e.data.step, e.data.action ?? '', e.data.via ?? '', e.data.byPerson ?? false]);
  assert.deepEqual(g, [['asked', 'tests', '', '', false], ['answered', 'tests', 'decline', 'the chat', true]]);
  const md = journalMarkdown(read, path);
  assert.match(md, /\*\*command\*\* `yarn test:e2e` in `\/w`: exit 1 after 48 s/);
  assert.match(md, /\*\*question answered\*\* \(tests, g\d+\): decline via the chat/);
  assert.match(journalSection([path]), /latest: .*\.jsonl[\s\S]*hash-chained[\s\S]*Never write to it/);
  assert.equal(journalSection([]), '');
  assert.equal(resultWords({ kind: 'refused', reason: 'a hook refused it' }), 'a hook refused it');
});

import { recentRunEnd } from './runJournal.js';

test('The run that ended lately is found (so following it never starts a new one); an older end, or none, is not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-rj-end-'));
  const j = new RunJournal(dir);
  j.begin('ABC-1', 'run-1', {});
  j.end('ABC-1', { kind: 'failed', text: 'pipeline push rejected' });
  const at = Date.parse(readJournal(j.list('ABC-1')[0]!).entries.at(-1)!.at);
  const ended = recentRunEnd(j, 'ABC-1', at + 60_000, 3_600_000);
  assert.equal(ended?.kind, 'failed');
  assert.match(ended!.text, /push rejected/);
  assert.equal(recentRunEnd(j, 'ABC-1', at + 7_200_000, 3_600_000), undefined, 'ended too long ago');
  assert.equal(recentRunEnd(j, 'ABC-2', at, 3_600_000), undefined, 'no run of that ticket');
});
