// Autonomy per gate, the pure core. The five switches, the chip, which action each one answers, the one-time migration of the old single
// switch, and the rules that no switch can change.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APPROVAL_ACTIONS } from './approvals.js';
import { ALL_SKIPPED, allOn, autonomyChip, effectiveSkips, gateOfAction, migrateMaster, NONE_SKIPPED, readSkips, SKIP_GATES, skipChange, skippedLine, skipSettingKey, skipsAction } from './perGate.js';
import { autonomyChipState, isAutonomous, setSkipState, setSuspended, skipState } from './state.js';

test('the five settings are named jobs.autonomous.skip.<gate>, and a value that is not exactly true is off', () => {
  assert.deepEqual(SKIP_GATES.map(skipSettingKey), ['jobs.autonomous.skip.planning', 'jobs.autonomous.skip.validation', 'jobs.autonomous.skip.docs', 'jobs.autonomous.skip.commitPush', 'jobs.autonomous.skip.pr']);
  assert.deepEqual(readSkips((k) => (k === 'jobs.autonomous.skip.docs' ? true : k === 'jobs.autonomous.skip.pr' ? 'true' : undefined)), { ...NONE_SKIPPED, docs: true });
});

test('the chip is "Autonomous n of 8" with the eight switches; autonomous mode is on only when ALL are', () => {
  assert.deepEqual(autonomyChip(NONE_SKIPPED), { on: 0, of: 8, skips: NONE_SKIPPED });
  assert.deepEqual(autonomyChip({ ...NONE_SKIPPED, planning: true, pr: true }), { on: 2, of: 8, skips: { ...NONE_SKIPPED, planning: true, pr: true } });
  assert.equal(autonomyChip(ALL_SKIPPED).on, 8);
  assert.equal(allOn(ALL_SKIPPED), true);
  assert.equal(allOn({ ...ALL_SKIPPED, pr: false }), false);
  assert.equal(allOn({ ...ALL_SKIPPED, decisions: false }), false, 'the five pipeline questions alone are no longer autonomous mode');
  assert.equal(allOn({ ...ALL_SKIPPED, openOnClick: false }), false);
});

test('each pipeline question follows its own switch; the master meaning (ALL, 2.1.0) covers every other action; nothing else is covered by one switch', () => {
  assert.equal(gateOfAction('plan-approve'), 'planning');
  assert.equal(gateOfAction('validate'), 'validation');
  assert.equal(gateOfAction('docs-commit'), 'docs');
  assert.equal(gateOfAction('git-commit'), 'commitPush');
  assert.equal(gateOfAction('push'), 'commitPush');
  assert.equal(gateOfAction('pr'), 'pr');
  const onlyPlanning = { ...NONE_SKIPPED, planning: true };
  assert.equal(skipsAction(onlyPlanning, 'plan-approve'), true);
  for (const a of APPROVAL_ACTIONS.filter((x) => x !== 'plan-approve')) assert.equal(skipsAction(onlyPlanning, a), false, `${a} is not answered by the planning switch`);
  const fourOn = { ...ALL_SKIPPED, pr: false };
  assert.equal(skipsAction(fourOn, 'jira-transition'), false, 'a Jira write needs all of them (the master)');
  assert.equal(skipsAction(ALL_SKIPPED, 'jira-transition'), true);
  assert.equal(skipsAction({ ...ALL_SKIPPED, decisions: false }, 'jira-transition'), false, 'all five pipeline switches without the two new ones is not the master');
  assert.equal(skipsAction({ ...NONE_SKIPPED, validation: true }, 'git-commit'), false, 'skipping Validation does not skip the commit question');
});

// the old `jobs.autonomous: true` covered the FIVE pipeline questions (the two new switches did not exist), so that is what it migrates to:
// it never switches on the new decisions / open-on-click powers by itself, which also means a migrated person is not "fully autonomous" (all seven).
test('the old single switch migrates once: true becomes the five pipeline switches; anything else changes nothing; already on changes nothing', () => {
  const five = { ...NONE_SKIPPED, planning: true, validation: true, docs: true, commitPush: true, pr: true };
  assert.deepEqual(migrateMaster(true, NONE_SKIPPED), { changed: true, next: five });
  assert.deepEqual(migrateMaster(true, { ...NONE_SKIPPED, docs: true, decisions: true }), { changed: true, next: { ...five, decisions: true } });
  assert.equal(migrateMaster(false, NONE_SKIPPED).changed, false);
  assert.equal(migrateMaster(undefined, NONE_SKIPPED).changed, false);
  assert.equal(migrateMaster(true, ALL_SKIPPED).changed, false);
  assert.equal(migrateMaster(true, five).changed, false);
});

test('turning any switch on needs the accountable warning ONCE per "on" period; all off forgets it; unconfirmed switches do nothing', () => {
  assert.deepEqual(skipChange(NONE_SKIPPED, { ...NONE_SKIPPED, planning: true }, false), { newlyOn: ['planning'], needsWarning: true, clearAck: false });
  assert.deepEqual(skipChange({ ...NONE_SKIPPED, planning: true }, { ...NONE_SKIPPED, planning: true, pr: true }, true), { newlyOn: ['pr'], needsWarning: false, clearAck: false });
  assert.deepEqual(skipChange({ ...NONE_SKIPPED, planning: true }, NONE_SKIPPED, true), { newlyOn: [], needsWarning: false, clearAck: true });
  // the two switches added in 2.0.1 are part of the seven, so turning one on also needs the accountable warning.
  assert.deepEqual(skipChange(NONE_SKIPPED, { ...NONE_SKIPPED, decisions: true }, false), { newlyOn: ['decisions'], needsWarning: true, clearAck: false });
  assert.deepEqual(skipChange({ ...NONE_SKIPPED, planning: true }, { ...NONE_SKIPPED, planning: true, openOnClick: true }, true), { newlyOn: ['openOnClick'], needsWarning: false, clearAck: false });
  assert.deepEqual(effectiveSkips(ALL_SKIPPED, false), NONE_SKIPPED);
  assert.deepEqual(effectiveSkips(ALL_SKIPPED, true), ALL_SKIPPED);
});

test('the Activity line for a skipped gate', () => {
  assert.equal(skippedLine('planning'), 'Planning auto-approved (autonomous)');
  assert.equal(skippedLine('commitPush'), 'Commit & Push auto-approved (autonomous)');
});

test('the published state: the chip reads the confirmed switches, "all on" is the old autonomous flag, and the kill switch turns every one off', () => {
  setSkipState({ ...NONE_SKIPPED, planning: true, validation: true });
  assert.deepEqual(autonomyChipState(), { on: 2, of: 8, skips: { ...NONE_SKIPPED, planning: true, validation: true } });
  setSkipState(ALL_SKIPPED);
  assert.deepEqual(skipState(), ALL_SKIPPED);
  setSuspended('the kill switch is engaged');
  assert.equal(autonomyChipState().on, 0, 'while stopped nothing is answered autonomously');
  setSuspended(undefined);
  assert.equal(autonomyChipState().on, 8);
  assert.equal(isAutonomous(), true, 'the AUTONOMOUS flag is on when all are');
  setSkipState({ ...ALL_SKIPPED, openOnClick: false });
  assert.equal(isAutonomous(), false, 'all but one is not autonomous mode');
  setSkipState({ ...NONE_SKIPPED, planning: true, validation: true, docs: true, commitPush: true, pr: true });
  assert.equal(isAutonomous(), false, 'the five pipeline switches alone no longer switch the flag on (2026-10-26)');
  setSkipState(NONE_SKIPPED);
});

test('Posting a review follows its own switch, not the master; a merge is covered by none', () => {
  assert.equal(skipsAction({ ...NONE_SKIPPED, reviews: true }, 'review-post'), true);
  assert.equal(skipsAction({ ...ALL_SKIPPED, reviews: false }, 'review-post'), false);
  assert.equal(skipsAction({ ...ALL_SKIPPED, reviews: false }, 'jira-transition'), false, 'the master needs every switch');
});
