// Test support for the E5 dry run (workflowDryRun.test.ts): the CLI (cli.ts) with a FAKE model
// transport and FAKE ports (gh, Jira), so a template's step commands can run without a network.
// The dry run installs this file as `jobs.cjs` next to the real launcher, so the launcher's output
// cleaning and exit-code handling are the real ones. Not shipped in the artifact.
import * as fs from 'node:fs';
import { register } from 'tsx/esm/api';
import { register as registerCjs } from 'tsx/cjs/api';

// extension/src/version.ts has no __dirname under this ESM loader: hand it the version from package.json.
globalThis.__JOBS_VERSION__ = JSON.parse(fs.readFileSync(new URL('../../extension/package.json', import.meta.url), 'utf8')).version;
// Both of tsx's hooks, as bin/jobs.mjs: the sources are CommonJS, and on Node 25 only the CommonJS hook resolves `./x.js` to `x.ts`.
register();
registerCjs();
const { main } = await import('../src/cli.ts');
const { FakeModelTransport } = await import('../src/transport.ts');
const { RecordingRunner } = await import('../../extension/src/live/fakePorts.ts');
const { FakeJira } = await import('../../extension/src/jira/fakeJira.ts');

const runner = new RecordingRunner((_c, args) => {
  if (args[0] === 'repo' && args[1] === 'view') return { code: 0, stdout: 'o/r', stderr: '' };
  if (args[0] === 'pr' && args[1] === 'diff') return { code: 0, stdout: '+const a = 1;\n', stderr: '' };
  if (args[0] === 'pr' && args[1] === 'list') return { code: 0, stdout: JSON.stringify([{ number: 7, title: 'ABC-2 Tidy', url: 'https://github.com/o/r/pull/7', headRefName: 'abc-2', author: { login: 'someone' } }]), stderr: '' };
  return undefined;
});
const transport = new FakeModelTransport(() => JSON.stringify({ summary: 'a draft', criteria: [{ index: 1, verdict: 'met', evidence: 'line 1' }], comments: [], proposals: [] }));
const description = ['As a user I want a thing so that I can work.', '', 'Acceptance Criteria', '- it works', '- it is tested'].join('\n');
const issue = { key: 'ABC-1', fields: { summary: 'Add a thing', description, labels: [], status: { name: 'To Do' } } };
const jira = new FakeJira({ issues: { 'ABC-1': issue }, search: () => [issue] });

const code = await main(process.argv.slice(2), process.env, { transport, runner, jira });
if (process.env.JOBS_DRY_LOG) {
  fs.appendFileSync(process.env.JOBS_DRY_LOG, JSON.stringify({ argv: process.argv.slice(2), ghCalls: runner.lines, modelPrompts: transport.prompts.length, jiraCalls: jira.calls.map((c) => c.op) }) + '\n');
}
process.exitCode = code;
