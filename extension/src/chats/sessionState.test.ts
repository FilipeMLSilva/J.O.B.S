// what VS Code knows about the chat sessions keeps J.O.B.S's chat links honest, and puts away archived ad-hoc work.
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { archivedTitles, archivedUris, newestTitled, contradicts, isOpenedTitle, parseSessions, readSessions, SESSIONS_KEY, wrongLinks } from './sessionState.js';

const S = (resource: string, label: string, archived = false) => ({ resource, label, archived });
const R = (title: string, uri: string) => ({ title, uri, lastSeen: 0 });

test('parseSessions reads the cache and leaves out what it cannot', () => {
  assert.deepEqual(parseSessions(JSON.stringify([{ resource: 'agent-host-copilotcli:/s1', label: 'Review - ABC-1', archived: true, other: 1 }, { label: 'no resource' }, 7])), [S('agent-host-copilotcli:/s1', 'Review - ABC-1', true)]);
  assert.deepEqual(parseSessions('not json'), []);
  assert.deepEqual(parseSessions(undefined), []);
});

test('a session titled as something else contradicts an item title J.O.B.S opens with an opener; an ad-hoc name or an unknown session never does', () => {
  assert.ok(isOpenedTitle('Review - ABC-1') && isOpenedTitle('Agentic Setup Wizard') && !isOpenedTitle('Ad-Hoc #2'));
  assert.equal(contradicts('Review - ABC-1', S('agent-host-copilotcli:/s1', 'J.O.B.S fixes and issues')), true);
  assert.equal(contradicts('Review - ABC-1', S('agent-host-copilotcli:/s1', 'Review - ABC-1 (handoff h-x)')), false);
  assert.equal(contradicts('Ad-Hoc #2', S('agent-host-copilotcli:/s1', 'test request')), false);
  assert.equal(contradicts('Review - ABC-1', undefined), false);
});

test('the field case: the review link pointing at another chat goes; of a chat filed twice, the title its session confirms stays', () => {
  const records = [R('Review - ABC-1', 'agent-host-copilotcli:/sthis'), R('Review - ABC-2', 'agent-host-copilotcli:/s14'), R('Agentic Setup Wizard', 'agent-host-copilotcli:/s14'), R('Dev - ABC-3', 'agent-host-copilotcli:/s60'), R('Ad-Hoc #1', 'agent-host-copilotcli:/s86')];
  const sessions = [S('agent-host-copilotcli:/sthis', 'J.O.B.S fixes and issues'), S('agent-host-copilotcli:/s14', 'Review - ABC-2'), S('agent-host-copilotcli:/s60', 'Dev - ABC-3'), S('agent-host-copilotcli:/s86', 'test request', true)];
  assert.deepEqual(wrongLinks(records, sessions).map((w) => w.title).sort(), ['Agentic Setup Wizard', 'Review - ABC-1']);
  // Filed twice and confirmed by neither: all but the ad-hoc name go.
  assert.deepEqual(wrongLinks([R('Ad-Hoc #4', 'agent-host-copilotcli:/sx'), R('Dev - ABC-9', 'agent-host-copilotcli:/sx')], []).map((w) => w.title), ['Dev - ABC-9']);
  assert.deepEqual([...archivedUris(sessions)], ['agent-host-copilotcli:/s86']);
});

test('readSessions reads the key read-only from a real SQLite file, and an unreadable file is nothing known', async () => {
  const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const sqlite = get?.('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } } | undefined;
  if (!sqlite) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-sessions-'));
  try {
    const file = path.join(dir, 'state.vscdb');
    const db = new sqlite.DatabaseSync(file);
    db.exec('CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run(SESSIONS_KEY, JSON.stringify([{ resource: 'agent-host-copilotcli:/s1', label: 'Dev - ABC-1', archived: false }]));
    db.close();
    assert.deepEqual(await readSessions(file), [S('agent-host-copilotcli:/s1', 'Dev - ABC-1')]);
    assert.equal(await readSessions(path.join(dir, 'missing.vscdb')), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('A title whose every listed session is archived is archived; one live session, or none listed, is not', () => {
  const ses = (label: string, archived: boolean, n: number) => ({ resource: `agent-host-copilotcli:/${n}`, label, archived });
  const sessions = [ses('Review - ABC-1', true, 1), ses('Review - ABC-1', true, 2), ses('Review - ABC-2', true, 3), ses('Review - ABC-2', false, 4)];
  assert.deepEqual([...archivedTitles(['Review - ABC-1', 'Review - ABC-2', 'Review - ABC-3'], sessions)], ['Review - ABC-1']);
});

test('The newest session of a title since a time; the creation time is read from VS Code\'s cache', () => {
  const u = (n: number): string => ['agent-host-copilotcli', `/s${n}`].join(':');
  const sessions = parseSessions(JSON.stringify([
    { resource: u(1), label: 'Review - ABC-1', archived: true, timing: { created: 100 } },
    { resource: u(2), label: 'Review - ABC-1', archived: true, timing: { created: 300 } },
    { resource: u(3), label: 'Review - ABC-2', archived: false, timing: { created: 400 } },
  ]));
  assert.equal(sessions[1]!.created, 300);
  assert.equal(newestTitled(sessions, 'Review - ABC-1', 0)!.resource, u(2));
  assert.equal(newestTitled(sessions, 'Review - ABC-1', 350), undefined);
});

test('The title matcher also accepts the Scaffold Agent chats and "Configure J.O.B.S", keeps "Agentic Setup Wizard", and still refuses near misses', () => {
  for (const t of ['Scaffold Agent - widget-api', 'Scaffold Agent - widget-api - Review', 'Scaffold Agent - widget-api - Commit & Push', 'Configure J.O.B.S', 'Agentic Setup Wizard']) assert.equal(isOpenedTitle(t), true, t);
  for (const t of ['Scaffold Agent', 'Scaffold Agent - ', 'Scaffold Agent -  - Review', 'Scaffold Agents - widget-api', 'Configure J.O.B.S now', 'configure j.o.b.s', 'Ad-Hoc #2']) assert.equal(isOpenedTitle(t), false, t);
  // so a session titled as something else contradicts them, and one titled after them does not
  assert.equal(contradicts('Scaffold Agent - widget-api - Review', S('agent-host-copilotcli:/s1', 'J.O.B.S fixes and issues')), true);
  assert.equal(contradicts('Scaffold Agent - widget-api - Review', S('agent-host-copilotcli:/s1', 'Scaffold Agent - widget-api - Review (handoff h-x)')), false);
  assert.equal(contradicts('Configure J.O.B.S', S('agent-host-copilotcli:/s2', 'something else')), true);
});
