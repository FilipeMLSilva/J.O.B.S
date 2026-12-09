//

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Engaged, FileEngagedStore, MemoryEngagedStore } from './engaged.js';

test('join a branch or a ticket, take a ticket over (which supersedes joining it), forget a ticket; the file keeps it across a reload', () => {
  const e = new Engaged(new MemoryEngagedStore());
  e.joinBranch('abc-1', 'ghe.example.test/acme/api', 'feature/ABC-1-x');
  assert.equal(e.branchJoined('acme/api', 'feature/ABC-1-x'), true, 'the repo is matched by owner/name');
  e.joinTicket('ABC-1');
  assert.equal(e.ticketJoined('abc-1'), true);
  e.tookOver('ABC-1');
  assert.deepEqual([e.takenOver('ABC-1'), e.ticketJoined('ABC-1'), e.branchJoined('acme/api', 'feature/ABC-1-x')], [true, false, false]);
  e.forget('ABC-1');
  assert.equal(e.takenOver('ABC-1'), false);

  const dir = mkdtempSync(join(tmpdir(), 'jobs-engaged-'));
  try {
    new Engaged(new FileEngagedStore(dir)).joinTicket('ABC-2');
    assert.equal(new Engaged(new FileEngagedStore(dir)).ticketJoined('ABC-2'), true);
    assert.equal(new Engaged(new FileEngagedStore(join(dir, 'missing'))).ticketJoined('ABC-2'), false, 'nothing recorded: nothing joined');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
