// B8b M6: the consent wording at push time (pipeline Commit and Push gate, and the chat push of adhoc/chatPush.ts) for a change that touches workflows
// (workflow-change-asks) or a destructive database migration (destructive-db-change-asks). Autonomy never answers them: they are Enforce rules.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pushConsent } from './pushConsent.js';
import type { StructuredPlan } from './planContract.js';
import { configureHardlines, resetHardlines } from '../../hardlines/index.js';

const T = { timeout: 20_000 };

const plan = (items: StructuredPlan['items']): StructuredPlan => ({ plan: 'p', items, criteriaMapping: [], capabilities: [], risks: [] });
const WF = { id: 'w', criterion: 1, files: [{ path: '.github/workflows/ci.yml' }], playbook: { secrets: 'NPM_TOKEN', permissions: 'contents: read', triggers: 'pull_request on main' } };
const MIG = { id: 'm', criterion: 1, files: [{ path: 'db/migrations/0042_drop_legacy.sql' }], playbook: { backup: 'snapshot', reversible: 'no', downMigration: 'none', dataLoss: 'yes: the legacy_users table is dropped', stagedRollout: 'x', verification: 'y' } };
const SAFE_MIG = { id: 'm2', criterion: 1, files: [{ path: 'db/migrations/0043_add_col.sql' }], playbook: { reversible: 'yes', dataLoss: 'no' } };

test('B8b M6: nothing to ask when no workflow and no destructive migration is touched', T, () => {
  resetHardlines();
  assert.equal(pushConsent(plan([{ id: 'a', criterion: 1, files: [{ path: 'src/a.ts' }] }]), ['src/a.ts']), undefined);
  assert.equal(pushConsent(undefined, ['src/a.ts']), undefined);
  assert.equal(pushConsent(plan([SAFE_MIG]), ['db/migrations/0043_add_col.sql']), undefined, 'a reversible migration with no data loss needs no extra consent');
});

test('B8b M6: a workflow change names the workflow files and the secrets, permissions and triggers from the playbook', T, () => {
  resetHardlines();
  const c = pushConsent(plan([WF]), ['src/a.ts', '.github/workflows/ci.yml'])!;
  assert.match(c.text, /GitHub workflow/);
  assert.match(c.text, /\.github\/workflows\/ci\.yml/);
  assert.match(c.text, /secrets: NPM_TOKEN/);
  assert.match(c.text, /permissions: contents: read/);
  assert.match(c.text, /pull_request on main/);
  assert.equal(c.enforced, true);
  assert.match(c.guard, /workflow/);
  assert.deepEqual(c.rules, ['workflow-change-asks']);
});

test('B8b M6: a workflow changed with no plan (by hand in a chat) is still named, and the missing playbook is said', T, () => {
  resetHardlines();
  const c = pushConsent(undefined, ['.github/actions/setup/action.yml'])!;
  assert.match(c.text, /\.github\/actions\/setup\/action\.yml/);
  assert.match(c.text, /no plan names its secrets or permissions/);
});

test('B8b M6: a destructive migration names each migration, its data-loss statement and its reversibility', T, () => {
  resetHardlines();
  const c = pushConsent(plan([MIG, SAFE_MIG]), ['db/migrations/0042_drop_legacy.sql', 'db/migrations/0043_add_col.sql'])!;
  assert.match(c.text, /db\/migrations\/0042_drop_legacy\.sql/);
  assert.match(c.text, /data loss: yes: the legacy_users table is dropped/);
  assert.match(c.text, /reversible: no/);
  assert.doesNotMatch(c.text, /0043_add_col/, 'the safe migration is not listed');
  assert.deepEqual(c.rules, ['destructive-db-change-asks']);
  assert.match(c.guard, /destructive database change/);
  assert.equal(c.enforced, true, 'an automatic yes must be refused for a destructive migration too');
});

test('B8b M6: both at once carry both blocks and both rules', T, () => {
  resetHardlines();
  const c = pushConsent(plan([WF, MIG]), ['.github/workflows/ci.yml', 'db/migrations/0042_drop_legacy.sql'])!;
  assert.deepEqual(c.rules, ['workflow-change-asks', 'destructive-db-change-asks']);
  assert.match(c.text, /workflow[\s\S]*destructive/i);
});

test('B8b M6: set to Warn, the wording is still shown but no guard stops autonomy from answering', T, () => {
  configureHardlines({ warn: () => ['workflow-change-asks', 'destructive-db-change-asks'], trace: () => undefined });
  try {
    const c = pushConsent(plan([WF, MIG]), ['.github/workflows/ci.yml', 'db/migrations/0042_drop_legacy.sql'])!;
    assert.equal(c.enforced, false);
    assert.equal(c.guard, '');
    assert.match(c.text, /NPM_TOKEN/);
  } finally {
    resetHardlines();
  }
});

// A workflow change that no plan covers is REFUSED at push (workflow-change-asks, Enforce). The way out is Back to Planning.
test('D4: a workflow change no plan covers is refused: the message names the files and offers Back to Planning; a covered one, and Warn, are not refused', T, () => {
  resetHardlines();
  const none = pushConsent(undefined, ['.github/workflows/deploy.yml', 'src/a.ts'])!;
  assert.ok(none.refusal, 'no plan at all');
  assert.match(none.refusal!, /\.github\/workflows\/deploy\.yml/);
  assert.match(none.refusal!, /Back to Planning/);
  assert.doesNotMatch(none.refusal!, /src\/a\.ts/, 'only the uncovered workflow files are named');
  const other = pushConsent(plan([{ id: 'a', criterion: 1, files: [{ path: 'src/a.ts' }] }]), ['.github/workflows/deploy.yml'])!;
  assert.ok(other.refusal, 'a plan that names other files only');
  const covered = pushConsent(plan([WF]), ['.github/workflows/ci.yml'])!;
  assert.equal(covered.refusal, undefined, 'the plan names it: the ordinary consent (the person answers), no refusal');
  assert.equal(pushConsent(plan([WF]), ['src/a.ts']), undefined);
  configureHardlines({ warn: () => ['workflow-change-asks'], trace: () => undefined });
  try {
    assert.equal(pushConsent(undefined, ['.github/workflows/deploy.yml'])!.refusal, undefined, 'Warn: wording only');
  } finally {
    resetHardlines();
  }
});

test('A workflow the job plan or a confirmed decision names is asked, guard kept; an unnamed one is still refused', T, () => {
  const files = ['.github/workflows/bump_version_tag_and_increment_ios.yml'];
  const named = pushConsent(undefined, files, ['Add the OpenSSL step to `.github/workflows/bump_version_tag_and_increment_ios.yml`, job increment-ios.']);
  assert.ok(named && !named.refusal);
  assert.equal(named.enforced, true, 'autonomy still never answers it');
  assert.match(named.text, /named in the plan or a decision you approved for this job/);
  assert.ok(!pushConsent(undefined, files, ['In bump_version_tag_and_increment_ios.yml add the step'])!.refusal, 'the file name alone names it');
  assert.ok(pushConsent(undefined, files, ['Fix build-ipa.yml'])!.refusal, 'another workflow named: still refused');
  assert.ok(pushConsent(undefined, files)!.refusal, 'nothing named: refused as before');
});

test('a plan that says to leave a workflow alone does not cover a change to it', T, () => {
  const files = ['.github/workflows/ci.yml'];
  for (const s of ['Fix the login. Do not touch ci.yml.', 'Work without changing .github/workflows/ci.yml', 'Leave ci.yml as it is']) assert.ok(pushConsent(undefined, files, [s])!.refusal, s);
  for (const s of ['Do not touch the docs. Add the cache step to ci.yml', 'In ci.yml never cache node_modules: add the npm step']) assert.ok(!pushConsent(undefined, files, [s])!.refusal, s);
});
