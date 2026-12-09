//

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { refusalFor } from '../live/allowList.js';
import { chooseWorkRepo, countEdits, describeCandidate, hasWork, personMessages, readChatEdits, sdkSessionIdOf, sessionIdOf, type RepoCandidate } from './workRepo.js';

const C = (dir: string, branch = 'main', changes = 0, edits = 0): RepoCandidate => ({ dir, branch, changes, edits });

test('the chat edited one checkout: that one, with the reason, even when other checkouts carry work', () => {
  const choice = chooseWorkRepo([C('/ws/api', 'feature/x', 2), C('/ws/app', 'feature/y', 1, 32), C('/ws/web')]);
  assert.deepEqual(choice, { dir: '/ws/app', why: 'Working in app: the chat edited 32 files there.' });
  assert.equal((chooseWorkRepo([C('/ws/app', 'main', 0, 1)]) as { why: string }).why, 'Working in app: the chat edited 1 file there.');
});

test('the chat edited several checkouts: the person picks among those only, most edits first', () => {
  const choice = chooseWorkRepo([C('/ws/api', 'main', 0, 2), C('/ws/app', 'main', 0, 9), C('/ws/web', 'feature/z', 4)]);
  assert.ok('ask' in choice);
  assert.deepEqual(choice.ask.map((c) => c.dir), ['/ws/app', '/ws/api']);
});

test('no edits known: the only checkout is used without a question (the workspace that is a repository, as before)', () => {
  assert.deepEqual(chooseWorkRepo([C('/ws/app')]), { dir: '/ws/app' });
});

test('no edits known and several checkouts: those with work are offered (most changes first); with none, all of them', () => {
  const choice = chooseWorkRepo([C('/ws/a'), C('/ws/b', 'feature/x'), C('/ws/c', 'main', 3), C('/ws/d', 'HEAD')]);
  assert.ok('ask' in choice);
  assert.deepEqual(choice.ask.map((c) => c.dir), ['/ws/c', '/ws/b']);
  const idle = chooseWorkRepo([C('/ws/b'), C('/ws/a', 'master')]);
  assert.ok('ask' in idle);
  assert.deepEqual(idle.ask.map((c) => c.dir), ['/ws/a', '/ws/b']);
});

test('no checkout at all: refused with what to do', () => {
  const choice = chooseWorkRepo([]);
  assert.ok('none' in choice);
  assert.match(choice.none, /no git repository in this workspace/);
});

test('edits are counted per checkout, the deepest checkout winning, and a sibling with a shared prefix is not a match', () => {
  // Built with path.join: the code compares with the platform's separator (the lab runs on Windows, the field on macOS).
  const [app, lib, web] = [path.join('/ws', 'app'), path.join('/ws', 'app', 'vendor', 'lib'), path.join('/ws', 'app-web')];
  const counts = countEdits([app, lib, web], [path.join(app, 'src', 'a.ts'), path.join(app, 'src', 'a.ts'), path.join(lib, 'x.ts'), path.join(web, 'b.ts'), path.join('/elsewhere', 'c.ts')]);
  assert.deepEqual(Object.fromEntries(counts), { [app]: 1, [lib]: 1, [web]: 1 });
});

test('work, session ids and the picker line', () => {
  assert.equal(hasWork(C('/a')), false);
  assert.equal(hasWork(C('/a', 'main', 1)), true);
  assert.equal(hasWork(C('/a', 'feature/x')), true);
  assert.equal(hasWork(C('/a', 'HEAD')), false);
  assert.equal(sessionIdOf(['agent-host-copilotcli', '/80b1ebc9-1bdc-4214-9642-88f3edae2b33'].join(':')), '80b1ebc9-1bdc-4214-9642-88f3edae2b33');
  assert.equal(sessionIdOf(['vscode-chat-session', '//local/abc12345'].join(':')), undefined, 'not a plain session id: nothing known');
  assert.equal(sessionIdOf(undefined), undefined);
  assert.equal(sessionIdOf('../../etc'), undefined);
  assert.equal(describeCandidate(C('/a', 'feature/x', 2, 5)), 'feature/x · 2 uncommitted · 5 edited in this chat');
  assert.equal(describeCandidate(C('/a', 'HEAD')), 'detached HEAD');
});

test('readChatEdits reads file_edits read-only from a real SQLite file; a missing file or another layout is none known', async () => {
  const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
  const sqlite = get?.('node:sqlite') as { DatabaseSync: new (p: string) => { exec(s: string): void; prepare(s: string): { run(...a: unknown[]): void }; close(): void } } | undefined;
  if (!sqlite) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-chat-edits-'));
  try {
    const file = path.join(dir, 'session.db');
    const db = new sqlite.DatabaseSync(file);
    db.exec('CREATE TABLE file_edits (turn_id TEXT, tool_call_id TEXT, file_path TEXT, edit_type TEXT)');
    const add = db.prepare('INSERT INTO file_edits VALUES (?, ?, ?, ?)');
    add.run('t1', 'c1', '/ws/app/src/a.ts', 'edit');
    add.run('t2', 'c2', '/ws/app/src/a.ts', 'edit');
    add.run('t2', 'c3', '/ws/app/README.md', 'create');
    add.run('t3', 'c4', 'relative/ignored.ts', 'edit');
    db.close();
    assert.deepEqual((await readChatEdits(file)).sort(), ['/ws/app/README.md', '/ws/app/src/a.ts']);
    assert.deepEqual(await readChatEdits(path.join(dir, 'missing.db')), []);
    const other = path.join(dir, 'other.db');
    const odb = new sqlite.DatabaseSync(other);
    odb.exec('CREATE TABLE something_else (x TEXT)');
    odb.close();
    assert.deepEqual(await readChatEdits(other), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the allow-list takes `git status --porcelain` (read-only) and nothing longer', () => {
  assert.equal(refusalFor('git', ['status', '--porcelain']), undefined);
  assert.ok(refusalFor('git', ['status', '--porcelain', '--ignored']));
  assert.ok(refusalFor('git', ['status']));
});

test('The chat\'s Copilot session: a plain id only (it becomes a folder name); anything else is none', () => {
  assert.equal(sdkSessionIdOf('{"sdkSessionId":"5e4b01c0-d44d-4fbb-a225-fe0e9dcacb2b","model":{}}'), '5e4b01c0-d44d-4fbb-a225-fe0e9dcacb2b');
  assert.equal(sdkSessionIdOf('{"sdkSessionId":"../../etc"}'), undefined);
  assert.equal(sdkSessionIdOf('not json'), undefined);
  assert.equal(sdkSessionIdOf(undefined), undefined);
});

test('The person\'s messages: user.message content as typed, in order; other events and torn lines are skipped', () => {
  const lines = [
    JSON.stringify({ type: 'user.message', data: { content: 'Build a debug menu', transformedContent: '<current_datetime>x</current_datetime> Build a debug menu' } }),
    JSON.stringify({ type: 'assistant.message', data: { content: 'Sure, the "user.message" part' } }),
    '{"type":"user.message","data":{"content":"torn',
    JSON.stringify({ type: 'user.message', data: { content: '   ' } }),
    JSON.stringify({ type: 'user.message', data: { content: ' Also simulate the language \n\n<reminder>\nThe attached files are read-only\n</reminder>' } }),
    JSON.stringify({ type: 'user.message', data: { content: '<system_reminder>only a reminder</system_reminder>' } }),
  ];
  assert.deepEqual(personMessages(lines), ['Build a debug menu', 'Also simulate the language']);
});
