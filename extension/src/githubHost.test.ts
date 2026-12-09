// the host a bare owner/name belongs to, when gh is signed in to several hosts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DefaultHost } from './githubHost.js';

test('the setting, then GH_HOST, then the host jobs.repo names, then detection (gh signed in to two hosts detects none)', async () => {
  const h = (setting?: string, env?: string, repo?: string) => new DefaultHost({ setting: () => setting, env: () => env, repo: () => repo, detect: async () => undefined });
  assert.equal(await h(undefined, undefined, 'ghe.example.test/acme/api').resolve(), 'ghe.example.test');
  assert.equal(h(undefined, undefined, 'ghe.example.test/acme/api').current(), 'ghe.example.test');
  assert.equal(await h('ghe2.example.test', undefined, 'ghe.example.test/acme/api').resolve(), 'ghe2.example.test', 'the setting wins');
  assert.equal(await h(undefined, 'ghe3.example.test', 'ghe.example.test/acme/api').resolve(), 'ghe3.example.test', 'GH_HOST before jobs.repo');
  assert.equal(await h(undefined, undefined, 'acme/api').resolve(), undefined, 'a bare jobs.repo names no host');
  assert.equal(await h(undefined, undefined, 'github.com/acme/api').resolve(), undefined, 'github.com is the default anyway');
});
