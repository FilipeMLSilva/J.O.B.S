// Caveat 4: the criteria marks tool.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { markCriteria, verdictState } from './core.js';

test('Caveat 4: jobs_markCriteria passes the judged criteria on; unclear ones and bad input are left out', async () => {
  assert.deepEqual(['met', 'Not met', 'partly', 'unclear', 'NOT_MET', 'partially met'].map(verdictState), ['met', 'not', 'partial', undefined, 'not', 'partial']);
  const seen: unknown[] = [];
  const deps = { markCriteria: async (k: string, v: unknown) => (seen.push([k, v]), 'ok') } as never;
  assert.equal(await markCriteria.run({ ticketKey: 'abc-1', criteria: [{ criterion: 'ACC-1', verdict: 'met', note: ' fine ' }, { criterion: 'ACC-2', verdict: 'unclear' }, { criterion: 3, verdict: 'partly' }] }, deps), 'ok');
  assert.deepEqual(seen, [['ABC-1', [{ acc: 'ACC-1', state: 'met', note: 'fine' }, { acc: '3', state: 'partial' }]]]);
  assert.match(await markCriteria.run({ criteria: [] }, deps), /Needs ticketKey/);
  assert.match(await markCriteria.run({ ticketKey: 'ABC-1', criteria: [{ criterion: 'ACC-1', verdict: 'unclear' }] }, deps), /Needs criteria/);
});

import { adhocStatus, CHAT_ID_INPUT } from './core.js';

test('Caveat 9: jobs_adhocStatus moves the calling chat (the host names it) to Needs you with one question, or back to working', async () => {
  const calls: unknown[] = [];
  const deps = { adhocStatus: async (...a: unknown[]) => (calls.push(a), 'ok') } as never;
  assert.equal(await adhocStatus.run({ state: 'needs-you', kind: 'validation', question: 'Check it', [CHAT_ID_INPUT]: 'chat-x' }, deps), 'ok');
  assert.equal(await adhocStatus.run({ state: 'working', [CHAT_ID_INPUT]: 'chat-x' }, deps), 'ok');
  await adhocStatus.run({ state: 'working', chat: 'chat-59820f33a2' }, deps);
  assert.deepEqual(calls, [['chat-x', 'needs-you', 'validation', 'Check it', undefined], ['chat-x', 'working', 'decision', '', undefined], [undefined, 'working', 'decision', '', 'chat-59820f33a2']], 'the chat id the model was given goes to the host as a hint');
  assert.match(await adhocStatus.run({ state: 'needs-you' }, deps), /Needs question/);
  assert.match(await adhocStatus.run({ state: 'later' }, deps), /Needs state/);
});

import { updateDocs } from './core.js';

test('jobs_updateDocs needs the folder about to be committed and hands it to the host (Dev mode; it asks with its own cost quote)', async () => {
  const deps = { trace: () => undefined } as unknown as Parameters<typeof updateDocs.run>[1];
  assert.match(await updateDocs.run({}, deps), /Needs path/);
  assert.match(await updateDocs.run({ path: '/w/app' }, deps), /not available/);
  const asked: string[] = [];
  assert.equal(await updateDocs.run({ path: '/w/app' }, { ...deps, updateDocs: async (p: string) => (asked.push(p), 'Updated: docs/a.md') }), 'Updated: docs/a.md');
  assert.deepEqual(asked, ['/w/app']);
  assert.deepEqual([updateDocs.mode, updateDocs.costsModelCall], ['dev', false]);
});

import { adhocCreateTicket } from './core.js';

test('jobs_adhocCreateTicket (Dev) shows the exact ticket on its card and hands ONE ticket for the calling chat to the host', async () => {
  const calls: unknown[] = [];
  const deps = { adhocCreateTicket: async (...a: unknown[]) => (calls.push(a), 'Created ACME-9') } as never;
  const input = { title: 'Fix the login crash', story: 'Riders cannot sign in on Android 15.', why: 'Support tickets pile up.', what: ['The sign-in no longer crashes'], criteria: ['Sign-in works on Android 15', ' '], project: 'acme', [CHAT_ID_INPUT]: 'chat-x' };
  const card = adhocCreateTicket.confirmation!(input);
  assert.match(card.title, /Create the ticket "Fix the login crash" in Jira\?/);
  assert.match(card.message, /ONE ticket in ACME[\s\S]*Riders cannot sign in[\s\S]*Acceptance criteria \(the checklist\):\n- Sign-in works on Android 15/);
  assert.equal(await adhocCreateTicket.run(input, deps), 'Created ACME-9');
  assert.deepEqual(calls, [['chat-x', undefined, { title: 'Fix the login crash', story: 'Riders cannot sign in on Android 15.', why: 'Support tickets pile up.', what: ['The sign-in no longer crashes'], criteria: ['Sign-in works on Android 15'], edgeCases: [], project: 'ACME', assignToMe: true, startNow: true }]]);
  // The card says the ticket follows the work (assigned to the person, In Progress); either can be turned off
  assert.match(card.message, /It is assigned to you, put in the active sprint and moved to In Progress/);
  assert.match(adhocCreateTicket.confirmation!({ ...input, assignToMe: false, startNow: false }).message, /It stays unassigned, left in its first status\./);
  assert.match(await adhocCreateTicket.run({ title: 'x', story: 'y' }, deps), /Needs criteria/);
  assert.match(await adhocCreateTicket.run({ title: 'x', story: 'y', criteria: ['c'], project: 'bad key!' }, deps), /not a Jira project key/);
  assert.match(adhocCreateTicket.confirmation!({ story: 'y' }).message, /Nothing will be written/);
  assert.deepEqual([adhocCreateTicket.mode, adhocCreateTicket.costsModelCall], ['dev', false]);
});
