import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noticeDecision, staleReason, type BuildStamp } from './staleness.js';

const a: BuildStamp = { version: '0.1.0', path: '/x/jobs-0.1.0', builtAt: 100 };

test('staleness: identical build is not stale', () => assert.equal(staleReason(a, { ...a }), undefined));
test('staleness: unreadable installed build says nothing', () => assert.equal(staleReason(a, undefined), undefined));
test('staleness: new version', () => assert.match(staleReason(a, { ...a, version: '0.2.0' }) ?? '', /0\.2\.0/));
test('staleness: same version, new folder', () => assert.ok(staleReason(a, { ...a, path: '/x/other' })));
test('staleness: same version, rebuilt file', () => assert.ok(staleReason(a, { ...a, builtAt: 200 })));

test('first activation of a brand-new install is silent, even when the folder differs ("reinstalled")', () => {
  const reason = staleReason(a, { ...a, path: '/x/jobs-0.1.0-universal' });
  assert.equal(reason, 'the extension was reinstalled');
  const first = noticeDecision(reason, '', true);
  assert.equal(first.show, false);
  // The same reason on the next focus check stays silent: it was adopted as the baseline.
  assert.equal(noticeDecision(reason, first.told, false).show, false);
});

test('a later, different reason after a silent first activation does show the notice, once', () => {
  const baseline = noticeDecision('the extension was reinstalled', '', true);
  const real = noticeDecision('version 0.1.0 is running, 0.2.0 is installed', baseline.told, false);
  assert.equal(real.show, true);
  assert.equal(noticeDecision('version 0.1.0 is running, 0.2.0 is installed', real.told, false).show, false);
});

test('not a first activation: a stale build shows the notice as before', () => {
  assert.equal(noticeDecision('the extension was rebuilt', '', false).show, true);
  assert.equal(noticeDecision(undefined, '', false).show, false);
});
