//

import '../../extension/src/testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from './config.js';

const base = { JOBS_HEADLESS_STORAGEPATH: '/s', JOBS_HEADLESS_WORKSPACEROOT: '/w' };

test('jobs.dev.allowPushAndPrWithoutAsking defaults to false in the headless config, and so does a stray value', () => {
  assert.equal(loadConfig({ env: base, cwd: '/w' }).allowPushAndPrWithoutAsking, false);
  assert.equal(loadConfig({ env: { ...base, JOBS_DEV_ALLOWPUSHANDPRWITHOUTASKING: 'no' }, cwd: '/w' }).allowPushAndPrWithoutAsking, false);
  assert.equal(loadConfig({ env: { ...base, JOBS_DEV_ALLOWPUSHANDPRWITHOUTASKING: '1' }, cwd: '/w' }).allowPushAndPrWithoutAsking, true);
});

test('the setting and jobs.git.prTitle come from a config file, flat or nested', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-pub-cfg-'));
  try {
    const flat = path.join(dir, 'flat.json');
    fs.writeFileSync(flat, JSON.stringify({ 'jobs.dev.allowPushAndPrWithoutAsking': true, 'jobs.git.prTitle': '{ticket}: {title}' }));
    const a = loadConfig({ file: flat, env: base, cwd: '/w' });
    assert.equal(a.allowPushAndPrWithoutAsking, true);
    assert.equal(a.gitPrTitle, '{ticket}: {title}');
    const nested = path.join(dir, 'nested.json');
    fs.writeFileSync(nested, JSON.stringify({ jobs: { dev: { allowPushAndPrWithoutAsking: true } } }));
    assert.equal(loadConfig({ file: nested, env: base, cwd: '/w' }).allowPushAndPrWithoutAsking, true);
    assert.equal(loadConfig({ env: base, cwd: '/w' }).gitPrTitle, undefined, 'unset: the host falls back to [{TICKET}] - {title}');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('package.json declares the setting false by default, machine-wide only (a repo cannot switch it on), and the PR title default', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { default?: unknown; scope?: string; type?: string }> } | { properties: Record<string, { default?: unknown; scope?: string; type?: string }> }[] } };
  const sections = Array.isArray(pkg.contributes.configuration) ? pkg.contributes.configuration : [pkg.contributes.configuration];
  const props = Object.assign({}, ...sections.map((s) => s.properties)) as Record<string, { default?: unknown; scope?: string; type?: string }>;
  const allow = props['jobs.dev.allowPushAndPrWithoutAsking'];
  assert.ok(allow, 'declared');
  assert.equal(allow.type, 'boolean');
  assert.equal(allow.default, false);
  assert.equal(allow.scope, 'application', 'a workspace or a repo cannot enable it');
  assert.equal(props['jobs.git.prTitle']?.default, '[{TICKET}] - {title}');
});
