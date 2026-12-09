// C2: the Merge panel as drawn in the Focus pane.
import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMerge } from './focus.js';
import type { MergeView } from './mergeControl.js';

const checks = (bad: string[] = []) => ['comments', 'ci', 'approval', 'branch', 'conflicts'].map((id) => ({ id: id as 'ci', ok: !bad.includes(id), text: `${id}${bad.includes(id) ? ' fails' : ' ok'}` }));
const base = (over: Partial<MergeView> = {}): MergeView => ({ id: 'h/o/r#7', checks: checks(), canMerge: true, phase: 'idle', headSha: 'a'.repeat(40), ...over });

test('C2 the panel lists each status; Merge carries the PR and the commit shown, and is disabled while any status fails', () => {
  const on = renderMerge(base());
  assert.equal((on.match(/<li class="ok tone-green">/g) ?? []).length, 5);
  assert.match(on, /data-act="merge" data-id="h\/o\/r#7" data-sha="a{40}"/);
  assert.doesNotMatch(on, /data-act="merge"[^>]*disabled/);
  const off = renderMerge(base({ checks: checks(['ci']), canMerge: false }));
  assert.match(off, /<li class="no tone-red">ci fails<\/li>/);
  assert.match(off, /data-act="merge"[^>]*disabled/);
});

test('C2 after the merge: Move to Done (only with a ticket), then the drafted note in a text box with Publish and Cancel; errors are shown', () => {
  const merged = renderMerge(base({ phase: 'merged', merged: 'Merged (squash).', moveToDone: { key: 'ABC-1' } }));
  assert.match(merged, /Merged \(squash\)/);
  assert.match(merged, /data-act="done-open"/);
  assert.doesNotMatch(merged, /data-act="merge"/);
  const none = renderMerge(base({ phase: 'merged', merged: 'Merged.', noTicket: 'No ticket key was found' }));
  assert.doesNotMatch(none, /done-open/);
  assert.match(none, /No ticket key was found/);
  const draft = renderMerge(base({ phase: 'draft', merged: 'Merged.', moveToDone: { key: 'ABC-1' }, draft: { key: 'ABC-1', text: 'Plain <b>note</b>.', source: 'model' } }));
  assert.match(draft, /<textarea id="merge-note"[^>]*>Plain &lt;b&gt;note&lt;\/b&gt;\.<\/textarea>/);
  assert.match(draft, /Publish and move to Done/);
  assert.match(draft, /data-act="done-cancel"/);
  assert.match(draft, /Nothing is posted until you press Publish/);
  const err = renderMerge(base({ error: 'GitHub did not merge it: <policy>' }));
  assert.match(err, /role="alert">GitHub did not merge it: &lt;policy&gt;/);
  assert.equal(renderMerge(undefined), '');
});
