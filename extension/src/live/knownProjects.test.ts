//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isKnownProject, keysInText, resetKnownProjects, setKnownProjects } from './knownProjects.js';
import { ticketKeyOfPr } from '../viewers/prActions.js';
import { prTicketKey } from '../queue/states.js';

test('a version is not a key: a Dependabot branch names no ticket', () => {
  resetKnownProjects();
  assert.equal(ticketKeyOfPr('Bump ip-address from 10.4.0 to 10.7.4', 'dependabot/npm_and_yarn/ip-address-10.7.4'), undefined);
  assert.equal(prTicketKey('Bump ip-address from 10.4.0 to 10.7.4', 'dependabot/npm_and_yarn/ip-address-10.7.4'), undefined);
  assert.equal(ticketKeyOfPr('[ABC-12] x', 'feature/ABC-12-y'), 'ABC-12');
  assert.deepEqual(keysInText('feature/abc-99-branch and v-1.2'), ['ABC-99']);
});

test('once Jira listed its projects, only their keys count; before, every prefix does', () => {
  resetKnownProjects();
  assert.equal(isKnownProject('FOO-18'), true);
  setKnownProjects(['ABC', 'demo']);
  assert.equal(ticketKeyOfPr('Bump foo-18 image', 'chore/foo-18'), undefined);
  assert.equal(ticketKeyOfPr('DEMO-4 fix', 'x'), 'DEMO-4');
  setKnownProjects([]);
  assert.equal(isKnownProject('ABC-1'), true, 'an empty list changes nothing');
  assert.equal(isKnownProject('FOO-18'), false);
  resetKnownProjects();
});

test('Each Jira instance keeps its own list; a Beta read never drops the Alpha projects (ACME-2067 PRs stayed keyless)', () => {
  resetKnownProjects();
  setKnownProjects(['ACME', 'ORG'], 'https://alpha.example.net/jira');
  setKnownProjects(['WIDG'], 'https://jira.beta.example.net');
  assert.deepEqual(keysInText('[ACME-2067] - ARM64 (Graviton) for svc-auth'), ['ACME-2067']);
  assert.deepEqual(keysInText('WIDG-7 fix'), ['WIDG-7']);
  setKnownProjects(['WIDG', 'XYZ'], 'https://jira.beta.example.net');
  assert.deepEqual(keysInText('ACME-1 and XYZ-2'), ['ACME-1', 'XYZ-2'], 'a second read of one instance replaces only its own list');
  assert.deepEqual(keysInText('ip-address-10.7.4 QQQ-1'), [], 'still: a project no instance lists is no key');
  resetKnownProjects();
});
