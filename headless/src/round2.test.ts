// integration, M3 (J18): the headless client reads the connector's time limits from the same `jobs.atlassian.*`
// keys, through the same function, as the wizard probe. The editor-side halves are in extension/src/wizard/fieldRound2.test.ts.

import '../../extension/src/testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { atlassianOptionsFrom } from '../../extension/src/wizard/mcpStages.js';
import { loadConfig } from './config.js';

const base = { JOBS_HEADLESS_STORAGEPATH: '/s', JOBS_HEADLESS_WORKSPACEROOT: '/w' };

test('J18: the headless client reads the same keys through the same function as the wizard probe', () => {
  assert.deepEqual(loadConfig({ env: base, cwd: '/w' }).atlassianOptions, atlassianOptionsFrom(() => undefined));
  const tuned = loadConfig({ env: { ...base, JOBS_ATLASSIAN_INITIALIZETIMEOUTSECONDS: '45', JOBS_ATLASSIAN_INDEXURL: 'https://mirror.example.com/simple' }, cwd: '/w' });
  assert.equal(tuned.atlassianOptions.timeouts.initializeMs, 45_000);
  assert.equal(tuned.atlassianOptions.indexUrl, 'https://mirror.example.com/simple');
  assert.ok(loadConfig({ env: base, cwd: '/w' }).atlassianOptions.timeouts.initializeMs > 13_000, 'the default is above a cold start (about 13 s)');
});

test('headless: after an approval was asked, the CLI process exits by itself even though stdin stays open (as in a terminal)', async () => {
  const { spawn } = await import('node:child_process');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-approvals-'));
  const file = path.join(dir, 'ask.mts');
  const approvals = pathToFileURL(path.join(__dirname, 'approvals.ts')).href;
  fs.writeFileSync(
    file,
    `import { TerminalApprovals } from ${JSON.stringify(approvals)};\nconst a = new TerminalApprovals(() => {});\nconst yes = await a.confirm('t', 'd', 'Go');\nprocess.stdout.write(String(yes));\na.dispose();\n`,
  );
  const child = spawn(process.execPath, ['--import', 'tsx', file], { stdio: ['pipe', 'pipe', 'pipe'], cwd: __dirname });
  let out = '';
  child.stdout.on('data', (c) => (out += c));
  child.stdin.write('y\n'); // the answer; stdin is then left open, never ended
  const code = await new Promise<number | null | 'hung'>((resolve) => {
    const timer = setTimeout(() => {
      child.kill();
      resolve('hung');
    }, 15_000);
    child.on('exit', (c) => {
      clearTimeout(timer);
      resolve(c);
    });
  });
  assert.equal(out, 'true');
  assert.equal(code, 0, 'the process must exit on its own once the approval surface is disposed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('headless: `node bin/jobs.mjs` starts from source (the version is read from extension/package.json, not a build define)', async () => {
  const { spawnSync } = await import('node:child_process');
  const path = await import('node:path');
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'jobs.mjs'), 'run', 'no-such-behaviour'], { encoding: 'utf8', timeout: 60_000 });
  assert.doesNotMatch(`${r.stdout}${r.stderr}`, /version unavailable/);
  assert.match(`${r.stdout}${r.stderr}`, /unknown behaviour 'no-such-behaviour'/);
});
