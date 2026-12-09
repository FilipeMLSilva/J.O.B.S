// The touch-up dispatch in cockpit/panel.ts needs `vscode`, so its two guards are pinned in the source (the repo's way for editor-only wiring).
// The records it makes end as failed when `jobs.dispatchInChat` THROWS (not only when it answers `error`); the end loop empties only the memory of the agent it ended.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

const panel = fs.readFileSync(path.join(__dirname, 'panel.ts'), 'utf8');

test('a throw from jobs.dispatchInChat finishes the touch-up records as failed, one finish per record', () => {
  const at = panel.indexOf("ledger.dispatch('touchup'");
  assert.ok(at > 0);
  const block = panel.slice(at, at + 1600);
  assert.match(block, /try \{\s*sent = \(await vscode\.commands\.executeCommand\('jobs\.dispatchInChat', \{ kind: 'touchup'/);
  assert.match(block, /\} catch \(err\) \{\s*sent = \{ status: 'error', message: msg\(err\) \};/);
  assert.equal((block.match(/finishDispatch\(id, sent\.message \?\? 'the chat did not take it', false\)/g) ?? []).length, 1);
});

test('the end loop empties the fix or address memory of the agent it ended, never the address memory for a touch-up or merge', () => {
  const at = panel.indexOf('for (const over of listing ? ledger.chatRunsOver(rows)');
  assert.ok(at > 0);
  const block = panel.slice(at, at + 700);
  assert.match(block, /if \(over\.agent === 'fix'\) fixing\.delete\(/);
  assert.match(block, /else if \(over\.agent === 'address'\) addressing\.delete\(/);
  assert.doesNotMatch(block, /\? fixing : addressing/);
});

test('the verdict call (jobsMarkCriteria) writes review step 3 (Verdict); only the deep review `done` and a posted PR write step 4', () => {
  const lm = fs.readFileSync(path.join(__dirname, '..', 'lmtools', 'register.ts'), 'utf8');
  assert.match(lm, /noteReviewStep\(ticketKey, 3, `verdict on /);
  assert.doesNotMatch(lm, /noteReviewStep\([^)]*, 4,/);
  const viewers = fs.readFileSync(path.join(__dirname, '..', 'viewers', 'panel.ts'), 'utf8');
  assert.deepEqual((viewers.match(/noteReviewStep\([^,]+, 4,/g) ?? []).length, 2, 'exactly done and onPosted reach the last step');
});
