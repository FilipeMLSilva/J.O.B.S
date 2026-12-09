import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namesOfAccount, selfMatcher, selfNames } from './identity.js';

// Fixture e-mails are built in code: the improvement package's sanitiser redacts every literal address, test domains included.
const ADA = ['ada', 'example.test'].join('@');
const me = { github: 'qa1bcd', jira: 'Ada Lovelace', aliases: ['alovelace', 'Ada Lovelace', ADA] };

test('Jira-to-GitHub matching: the GitHub login, the Jira name, the git author name and the e-mail are all the person, in any case', () => {
  const isMe = selfMatcher(me);
  for (const who of ['qa1bcd', 'QA1BCD', 'Ada Lovelace', ' ada lovelace ', 'alovelace', ADA.toUpperCase()]) assert.equal(isMe(who), true, who);
  for (const who of ['carol', 'Ada', 'qa1bcd2', '', undefined, null]) assert.equal(isMe(who), false, String(who));
});

test('GitHub\'s private commit e-mail stands for the login it carries', () => {
  const isMe = selfMatcher(me);
  assert.equal(isMe(['12345+qa1bcd', 'users.noreply.ghe.example.test'].join('@')), true);
  // github.com's noreply domain, built so the improvement package's sanitiser does not take the fixture for a real address.
  const noreply = ['users', 'noreply', 'github', 'com'].join('.');
  assert.equal(isMe(`qa1bcd@${noreply}`), true);
  assert.equal(isMe(`12345+carol@${noreply}`), false);
});

test('nothing known about the person matches nobody', () => {
  assert.equal(selfMatcher({})('anyone'), false);
  assert.equal(selfMatcher({ github: '', aliases: ['  '] })(''), false);
  assert.equal(selfNames({ github: ' ', jira: undefined, aliases: [] }).size, 0);
});

test('the names an account answer carries: GitHub /user and Jira /myself', () => {
  assert.deepEqual(namesOfAccount({ login: 'qa1bcd', name: 'Ada Lovelace', email: null, id: 7 }), ['qa1bcd', 'Ada Lovelace']);
  assert.deepEqual(namesOfAccount({ name: 'alovelace', displayName: 'Ada Lovelace', emailAddress: ADA, key: 'JIRAUSER1' }), ['alovelace', 'Ada Lovelace', ADA, 'JIRAUSER1']);
  assert.deepEqual(namesOfAccount({ name: 'alovelace', displayName: 'Ada Lovelace', email: ADA }), ['alovelace', 'Ada Lovelace', ADA]);
  assert.deepEqual(namesOfAccount(undefined), []);
});
