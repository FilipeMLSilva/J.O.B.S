// "Attach PR": a pull request that was delivered outside the pipeline is attached to its ticket so it shows as delivered.
//
// WHY the ledger's delivered-outside path (WorkLedger.deliveredOutside) did not fire for the field PR, from the code and pinned below:
//   1. It only SYNCS an existing run record: with no run record for the ticket (J.O.B.S never ran it, or the record was removed) it returns false, so a PR for
//      work done wholly by hand never becomes "delivered" (test: "cause 1").
//   2. A record that is live (running and updated within two hours, or waiting at a gate other than `stopped`) is left alone by design (test: "cause 2").
//   3. The cockpit only offers it for a PR of the signed-in GitHub account that is in the PR listing and whose title or branch names the ticket key (panel.ts).
// Attach PR is the explicit act that covers 1 and 2 (a live run excepted), through IDs the button carries, never free text.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachPr, parseAttachData, type AttachPorts } from './attachPr.js';
import { MemoryLedgerStore, WorkLedger } from './ledger.js';

const PR = { url: 'https://github.com/acme/api/pull/7', title: 'ABC-5 fix the thing', mine: true, state: 'open' as const };

function rig(over: Partial<AttachPorts> = {}) {
  const clock = { now: 1_000 };
  const ledger = new WorkLedger(new MemoryLedgerStore(), () => clock.now);
  const comments: Array<{ key: string; text: string }> = [];
  const asked: string[] = [];
  const ports: AttachPorts = {
    ledger,
    lookup: (repo, number) => (repo === 'acme/api' && number === 7 ? PR : undefined),
    jiraComment: async (key, text) => void comments.push({ key, text }),
    consent: async (text) => (asked.push(text), true),
    trace: () => undefined,
    ...over,
  };
  return { ledger, ports, comments, asked, clock };
}

test('cause 1: with no run record the delivered-outside sync does nothing, so the PR never shows as delivered', { timeout: 20_000 }, () => {
  const { ledger } = rig();
  assert.equal(ledger.deliveredOutside('ABC-5', { repo: 'acme/api', number: 7 }), false);
  assert.equal(ledger.get('run:ABC-5'), undefined);
});

test('cause 2: a live run is left alone by the sync (running, recently updated)', { timeout: 20_000 }, () => {
  const { ledger } = rig();
  ledger.startRun('ABC-5', 'Thing');
  assert.equal(ledger.deliveredOutside('ABC-5', { repo: 'acme/api', number: 7 }), false);
  assert.equal(ledger.get('run:ABC-5')!.status, 'running');
});

test('Attach PR on a ticket with no run record creates a delivered record: done, at the PR milestone, with one Activity line saying it was attached by hand', { timeout: 20_000 }, async () => {
  const { ledger, ports } = rig();
  const out = await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7 }, ports);
  assert.equal(out.ok, true, out.message);
  const r = ledger.get('run:ABC-5')!;
  assert.deepEqual([r.status, r.stage, r.result], ['done', 'PR', 'PR acme/api#7 is open']);
  assert.match(r.log ?? '', /acme\/api#7 was attached to ABC-5 by hand/);
  assert.equal(out.linked, false, 'no Jira link unless the person agreed');
});

test('Attach PR settles a stopped or failed run, and is refused for a run that is working right now', { timeout: 20_000 }, async () => {
  const { ledger, ports } = rig();
  ledger.startRun('ABC-5', 'Thing');
  const busy = await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7 }, ports);
  assert.equal(busy.ok, false);
  assert.match(busy.message, /working on ABC-5 right now/);
  assert.equal(ledger.get('run:ABC-5')!.status, 'running');
  ledger.stopped('ABC-5', 'The model proposed no edits.');
  assert.equal((await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7 }, ports)).ok, true);
  assert.equal(ledger.get('run:ABC-5')!.status, 'done');
});

test('Attach PR twice is harmless: the second says it is already attached and changes nothing', { timeout: 20_000 }, async () => {
  const { ledger, ports } = rig();
  await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7 }, ports);
  const log = ledger.get('run:ABC-5')!.log;
  const again = await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7 }, ports);
  assert.equal(again.ok, true);
  assert.match(again.message, /already/i);
  assert.equal(ledger.get('run:ABC-5')!.log, log);
});

test('the button carries IDs: a malformed key, repo or number is refused, and so is a PR that is not found, not mine, or closed unmerged', { timeout: 20_000 }, async () => {
  const { ports, ledger } = rig({ lookup: (repo, number) => (number === 8 ? { ...PR, mine: false } : number === 9 ? { ...PR, state: 'closed' as const } : repo === 'acme/api' && number === 7 ? PR : undefined) });
  for (const bad of [{ key: 'abc 5', repo: 'acme/api', number: 7 }, { key: 'ABC-5', repo: '', number: 7 }, { key: 'ABC-5', repo: 'acme/api', number: 0 }, { key: 'ABC-5', repo: 'acme/api', number: 1.5 }, { key: 'ABC-5; rm', repo: 'acme/api', number: 7 }]) {
    assert.equal((await attachPr(bad, ports)).ok, false, JSON.stringify(bad));
  }
  assert.match((await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 99 }, ports)).message, /not found/i);
  assert.match((await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 8 }, ports)).message, /your own|yours/i);
  assert.match((await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 9 }, ports)).message, /closed/i);
  assert.equal(ledger.get('run:ABC-5'), undefined, 'nothing was attached');
});

test('parseAttachData reads the button\'s IDs (KEY repo#number) and nothing else', { timeout: 20_000 }, () => {
  assert.deepEqual(parseAttachData('ABC-5 acme/api#7'), { key: 'ABC-5', repo: 'acme/api', number: 7 });
  assert.deepEqual(parseAttachData('ABC-5 github.com/acme/api#12'), { key: 'ABC-5', repo: 'github.com/acme/api', number: 12 });
  for (const bad of [undefined, '', 'ABC-5', 'acme/api#7', 'ABC-5 acme/api', 'ABC-5 acme/api#x', 'ABC-5 acme/api#7 extra']) assert.equal(parseAttachData(bad), undefined, String(bad));
});

test('the Jira link: asked with the exact text first (consent), written through the one funnel only after a yes; a no attaches without it', { timeout: 20_000 }, async () => {
  const yes = rig();
  const out = await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7, linkInJira: true }, yes.ports);
  assert.equal(out.ok, true);
  assert.equal(out.linked, true);
  assert.equal(yes.asked.length, 1);
  assert.match(yes.asked[0]!, /ABC-5/);
  assert.match(yes.asked[0]!, /https:\/\/github\.com\/acme\/api\/pull\/7/);
  assert.equal(yes.comments.length, 1);
  assert.equal(yes.comments[0]!.key, 'ABC-5');
  assert.ok(yes.asked[0]!.includes(yes.comments[0]!.text), 'the consent shows exactly what is written');

  const no = rig({ consent: async () => false });
  const declined = await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7, linkInJira: true }, no.ports);
  assert.equal(declined.ok, true);
  assert.equal(declined.linked, false);
  assert.equal(no.comments.length, 0, 'no consent, no write');
  assert.equal(no.ledger.get('run:ABC-5')!.status, 'done', 'the attach itself stays');

  const off = rig();
  await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7 }, off.ports);
  assert.equal(off.comments.length, 0);
  assert.equal(off.asked.length, 0, 'not asked when no link was requested');
});

test('the Jira link failing does not undo the attach, and is said', { timeout: 20_000 }, async () => {
  const { ports, ledger } = rig({ jiraComment: async () => { throw new Error('403 forbidden'); } });
  const out = await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7, linkInJira: true }, ports);
  assert.equal(out.ok, true);
  assert.equal(out.linked, false);
  assert.match(out.message, /Jira.*(could not|failed)/i);
  assert.equal(ledger.get('run:ABC-5')!.status, 'done');
});

test('the Jira link without a Jira connection is skipped and said, never an error', { timeout: 20_000 }, async () => {
  const { ports } = rig();
  const noJira: AttachPorts = { ...ports };
  delete noJira.jiraComment;
  const out = await attachPr({ key: 'ABC-5', repo: 'acme/api', number: 7, linkInJira: true }, noJira);
  assert.equal(out.ok, true);
  assert.equal(out.linked, false);
  assert.match(out.message, /Jira is not connected/i);
});

test('the Attach PR button is drawn on my own PR with its IDs as data, the router handles it, and it is a catalogued command', { timeout: 20_000 }, () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { readFileSync } = require('node:fs') as typeof import('node:fs');
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { join } = require('node:path') as typeof import('node:path');
  const focus = readFileSync(join(__dirname, 'focus.ts'), 'utf8');
  assert.match(focus, /id: 'attach-pr', label: 'Attach PR', data: `\$\{key\} \$\{item\.ref\.repo\}#\$\{item\.ref\.number\}`/);
  assert.match(readFileSync(join(__dirname, 'panel.ts'), 'utf8'), /case 'attach-pr':/);
  const table = readFileSync(join(__dirname, '..', 'contract', 'capabilityTable.ts'), 'utf8');
  assert.match(table, /'jobs\.cockpit\.attachPr': 'jira\.write'/);
});
