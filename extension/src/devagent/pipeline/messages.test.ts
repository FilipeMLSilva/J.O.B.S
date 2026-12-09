//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commitExample, hookKind, commitHeadline, commitShapeOf, fitBranchName, fitCommitMessage, huskyBranchRules, huskyCommitPattern, renderCommitMessage } from './messages.js';

const HOOK = [
  'message="$(cat $1)"',
  'if [[ $message =~ ^Merge\\ .* ]]; then',
  '  exit 0',
  'fi',
  'versionBumpPattern="^version-bump .+$"',
  'requiredPattern="^ABC-[0-9]+ .*$"',
  'if ! [[ $message =~ $requiredPattern ]]; then',
  '  exit 1',
  'fi',
].join('\n');

test('the rule is read from the hook script: the commit-message pattern, not the version-bump exception', () => {
  assert.equal(huskyCommitPattern(HOOK)?.source, '^ABC-[0-9]+ .*$');
  assert.equal(huskyCommitPattern('#!/bin/sh\nnpx --no -- commitlint --edit $1\n'), undefined, 'commitlint: nothing to read, the hook decides');
  assert.equal(huskyCommitPattern(undefined), undefined);
  assert.equal(huskyCommitPattern('commitPattern="^[[:upper:]]+-[[:digit:]]+: .+$"')?.test('ABC-1: x'), true, 'POSIX classes');
});

test('a message that passes is kept; one that does not takes the first usual shape that passes; none passing keeps it', () => {
  const rule = huskyCommitPattern(HOOK);
  const ours = renderCommitMessage('{TICKET} {headline}', 'abc-12', 'Decouple the cache');
  assert.equal(fitCommitMessage(ours, 'ABC-12', 'Decouple the cache', rule), 'ABC-12 Decouple the cache');
  assert.equal(fitCommitMessage('[ABC-12] Decouple the cache', 'ABC-12', 'Decouple the cache', rule), 'ABC-12 Decouple the cache');
  assert.equal(fitCommitMessage('feat(ABC-12): x', 'ABC-12', 'x', /^feat\(ABC-\d+\): .+$/), 'feat(ABC-12): x');
  assert.equal(fitCommitMessage('[ABC-12] - x', 'ABC-12', 'x', /^chore\(ABC-\d+\): .+$/), 'chore(ABC-12): x');
  assert.equal(fitCommitMessage('ABC-12 x', 'ABC-12', 'x', /^NOPE/), 'ABC-12 x');
  assert.equal(fitCommitMessage('anything', 'ABC-12', 'x', undefined), 'anything');
});

test('The repo\'s own subject shape is learned from its ticket commits; too few, or no clear majority, learns nothing', () => {
  const log = ['[ABC-1] - [Cockpit] fix bulk actions', '[ABC-1] - Add the parking map', 'Merge branch main', '[ABC-1] - Bump deps', 'XYZ-1 a', 'ABC-1 old style'];
  assert.equal(commitShapeOf(log, 'ABC-1'), '[{TICKET}] - {headline}');
  assert.equal(commitShapeOf(['feat(ABC-1): a', 'feat(ABC-2): b', 'fix(ABC-3): c', 'feat(ABC-4): d'], 'ABC-9'), 'feat({TICKET}): {headline}');
  assert.equal(commitShapeOf(log.slice(0, 2), 'ABC-1'), undefined, 'two commits are not a convention');
  assert.equal(commitShapeOf(['ABC-1 a', '[ABC-2] b', 'ABC-3: c', '[ABC-4] - d'], 'ABC-9'), undefined, 'no shape holds 60%');
  assert.equal(commitShapeOf(log, 'XYZ-2'), undefined, 'another project\'s commits never decide');
});

test('A Bug\'s title is committed as its fix, after its [TAG]s; a Story, a title that says fix, or a fix(...) template is left alone', () => {
  const bug = '[SHOP] Back from the cart view leads to the home page instead of the item page';
  assert.equal(commitHeadline(bug, 'Bug'), '[SHOP] Fix: Back from the cart view leads to the home page instead of the item page');
  assert.equal(renderCommitMessage('[{TICKET}] - {headline}', 'ABC-1', commitHeadline(bug, 'Bug')), `[ABC-1] - [SHOP] Fix: Back from the cart view leads to the home page instead of the item page`);
  assert.equal(commitHeadline(bug, 'Story'), bug);
  assert.equal(commitHeadline(bug, undefined), bug);
  assert.equal(commitHeadline('Fix the crash on login', 'Bug'), 'Fix the crash on login');
  assert.equal(commitHeadline(bug, 'Bug', 'fix({TICKET}): {headline}'), bug);
});

test('An example subject that passes the hook, to tell an agent the rule', () => {
  assert.equal(commitExample(/^ABC-[0-9]+ .*$/), 'ABC-1234 describe the change');
  assert.equal(commitExample(/^\[ABC-\d+\] - .+$/), '[ABC-1234] - describe the change');
});

// The pattern comes from a file in the checkout: a length cap, and nested quantifiers (catastrophic backtracking) are refused, so the hook decides.
const hookWith = (p: string): string => `requiredPattern="${p}"\n`;

test('N9: a pattern with nested quantifiers (catastrophic backtracking) or over the length cap is not read: the hook decides, and no match can hang the run', { timeout: 20_000 }, () => {
  for (const evil of ['^(a+)+$', '^(.*a)*$', '^(a|a)+$', '^((a+)b)*$', '^([a-z]+[0-9]*)+: .+$', '^(a{2,})+$']) {
    assert.equal(huskyCommitPattern(hookWith(evil)), undefined, evil);
  }
  assert.equal(huskyCommitPattern(hookWith(`^${'a'.repeat(300)}`)), undefined, 'over the length cap');
  assert.ok(huskyCommitPattern(hookWith(`^${'a'.repeat(250)}$`)), 'under the cap is read');
  // The usual rules are still read.
  for (const ok of ['^ABC-[0-9]+ .*$', '^(feat|fix)(\\(.+\\))?: .+$', '^[A-Z]+-[0-9]+: .+$', '^(ABC|DEF)-[0-9]{1,5} .+$']) {
    assert.ok(huskyCommitPattern(hookWith(ok)), ok);
  }
  // Whatever it reads answers a long message at once.
  const rule = huskyCommitPattern(hookWith('^(feat|fix)(\\(.+\\))?: .+$'))!;
  const t0 = Date.now();
  rule.test(`feat(${'x'.repeat(5000)}!`);
  assert.ok(Date.now() - t0 < 1000);
});

test('The branch rule of a pre-commit hook is read, and a ticket branch is fitted to it', () => {
  const hook = 'branch=$(git rev-parse --abbrev-ref HEAD)\npattern="^(feature|bugfix|hotfix)/ABC-[0-9]+.*$"\nreleasePattern="^release/.+$"\n';
  const rules = huskyBranchRules(hook)!;
  assert.equal(rules.length, 2);
  assert.equal(huskyBranchRules('npx lint-staged\n'), undefined, 'a hook that does not read the branch has no branch rule');
  assert.equal(fitBranchName(rules, 'abc-2094', 'Fix the failed GitHub Actions job'), 'bugfix/ABC-2094-fix-the-failed-github-actions-job');
  assert.equal(fitBranchName(rules, 'ABC-1', 'Add a login button'), 'feature/ABC-1-add-a-login-button');
  assert.equal(fitBranchName([/^task\/.+$/], 'ABC-1', 'x'), undefined);
});

test('A rejecting hook is sorted: the branch name, the commit message, or the code', () => {
  assert.equal(hookKind('🚨 Invalid branch name: agents/dev-abc-2094\nBranch name must follow this format'), 'branch');
  assert.equal(hookKind('🚨 You should not be committing in this branch: main'), 'branch');
  assert.equal(hookKind('⧗ input: fix stuff\n✖ subject may not be empty [subject-empty]\n✖ type may not be empty [type-empty]'), 'message');
  assert.equal(hookKind('Commit message must match ^ABC-[0-9]+ .*$'), 'message');
  assert.equal(hookKind('✖ eslint --fix:\nsrc/a.ts 3:1 error no-unused-vars'), 'code');
  assert.equal(hookKind('FAIL src/app.test.ts'), 'code');
});
