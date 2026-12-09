// Every field finding J1 to J19 (the design notes) keeps a pinned test.
// This file does two things: it pins J3, which had no test of its own, and it holds the REGISTRY of where each finding is
// pinned, so a finding whose test is deleted or renamed away fails here instead of silently losing its guard.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { PipelineGit } from '../../src/devagent/pipeline/gitOps';
import type { CommandResult } from '../../src/wizard/types';
import type { CommandRunner } from '../../src/wizard/ports';
import { NodeCommandRunner } from '../../src/wizard/nodePorts';
import { git, rmDir, seedRepo, write, WORKSPACE_ROOT } from './support';

/** Where each finding is pinned (paths relative to the JOBS folder). Each file must mention the finding's tag, for example "J12". */
export const PINNED: Record<string, string[]> = {
  J1: ['extension/src/live/codingAgentProbe.test.ts'],
  J2: ['extension/src/live/codingAgentProbe.test.ts', 'sandbox/standins.test.mjs'],
  J3: ['extension/test/regression/findings.test.ts'],
  J4: ['extension/src/devagent/pipeline/session.test.ts', 'jobs-pipeline/tests/regression/names.rs'],
  J5: ['extension/src/devagent/pipeline/session.test.ts', 'extension/src/devagent/pipeline/multiRepo.test.ts'],
  J6: ['extension/src/devagent/pipeline/postCommit.test.ts', 'headless/src/postCommit.test.ts'],
  J7: ['extension/src/docs/noRepoWrite.test.ts'],
  J8: ['extension/src/devagent/pipeline/hardening.test.ts', 'extension/src/devagent/pipeline/session.test.ts'],
  J9: ['extension/src/wizard/nodePorts.test.ts', 'headless/src/transport.test.ts', 'headless/test/regression/model_output.test.ts'],
  J10: ['extension/src/live/issueShape.test.ts', 'extension/src/contracts/dcShapes.test.ts'],
  J11: ['extension/src/wizard/atlassianConfluence.test.ts', 'sandbox/scenarios/s05-no-token/expect.json'],
  J12: ['headless/src/transport.test.ts', 'sandbox/standins.test.mjs'],
  J13: ['extension/src/wizard/fieldRound2.test.ts', 'headless/src/transport.test.ts', 'headless/test/regression/model_output.test.ts'],
  J14: ['extension/src/wizard/fieldRound2.test.ts', 'extension/src/models/summarize.test.ts', 'extension/test/regression/model_output.test.ts'],
  J15: ['sandbox/scenarios/s14-no-repo-brief/expect.json', 'sandbox/scenarios/s13b-empty-output-fails/expect.json'],
  J16: ['headless/src/transport.test.ts', 'headless/src/host.test.ts', 'sandbox/standins.test.mjs'],
  J17: ['extension/src/wizard/fieldRound2.test.ts', 'extension/test/regression/atlassian.test.ts'],
  J18: ['extension/src/wizard/fieldRound2.test.ts', 'headless/src/round2.test.ts', 'sandbox/scenarios/s15-slow-jira/expect.json'],
  J19: ['extension/src/wizard/fieldRound2.test.ts', 'extension/test/regression/findings.test.ts'],
};

test('J1 to J19: each finding has a pinned test, each pinned file exists and still names the finding', () => {
  assert.deepEqual(Object.keys(PINNED), Array.from({ length: 19 }, (_, i) => `J${i + 1}`));
  const lost: string[] = [];
  // a pinned file inside a top-level folder the shipped source copy leaves out as a whole (the lab's `sandbox`) cannot be
  // there; it is not counted as lost in that copy. Every other pinned file is still checked, in the lab and in the copy alike.
  const leftOut = (f: string): boolean => !fs.existsSync(path.join(WORKSPACE_ROOT, f.split(/[\\/]/)[0]!));
  for (const [tag, files] of Object.entries(PINNED)) {
    assert.ok(files.length > 0, `${tag} has no pinned test`);
    for (const f of files) {
      if (leftOut(f)) continue;
      const full = path.join(WORKSPACE_ROOT, f);
      if (!fs.existsSync(full)) lost.push(`${tag}: ${f} is missing`);
      else if (!new RegExp(`\\b${tag}\\b`).test(fs.readFileSync(full, 'utf8'))) lost.push(`${tag}: ${f} no longer mentions ${tag}`);
    }
  }
  assert.deepEqual(lost, []);
});

// ---- J3: a local build matches a local pipeline -------------------------------------------------------------------------------

const NETWORK_VERBS = ['fetch', 'pull', 'push', 'clone', 'ls-remote', 'remote', 'submodule'];

test('J3: the verify stage reads the LOCAL checkout only (status, diff and log against local refs), never the remote', async () => {
  const dir = seedRepo();
  try {
    git(dir, ['switch', '-q', '-c', 'feature/ABC-3-local-only']);
    write(dir, 'src/new.ts', 'export const a = 1;\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'ABC-3 add']);
    write(dir, 'src/uncommitted.ts', 'export const b = 2;\n');
    const seen: string[][] = [];
    const real = new NodeCommandRunner();
    const spy: CommandRunner = {
      resolve: real.resolve.bind(real),
      run: async (command, args, opts): Promise<CommandResult> => {
        seen.push([command, ...args]);
        return real.run(command, args, opts);
      },
    } as CommandRunner;
    const port = new PipelineGit(spy, dir);
    // There is no remote at all here: a pipeline that reached for one would fail.
    assert.deepEqual(await port.filesChanged(), ['src/new.ts', 'src/uncommitted.ts']);
    assert.match(await port.branchDiff(), /src\/new\.ts/);
    assert.match(await port.diffStat(), /src\/new\.ts/);
    assert.match(await port.pendingDiff(), /src\/uncommitted\.ts/);
    assert.deepEqual(await port.blockedFiles(), []);
    for (const argv of seen) {
      assert.equal(argv[0], 'git', argv.join(' '));
      assert.ok(!argv.some((a) => NETWORK_VERBS.includes(a)), `a network verb in: ${argv.join(' ')}`);
      assert.ok(!argv.includes('gh'), argv.join(' '));
    }
    assert.ok(seen.length >= 5);
  } finally {
    rmDir(dir);
  }
});

test('J3: files_changed is the whole branch (merge-base..HEAD plus the working tree), the same after a "resume" (a fresh port)', async () => {
  const dir = seedRepo();
  try {
    git(dir, ['switch', '-q', '-c', 'feature/ABC-3-resume']);
    write(dir, 'one.ts', '1\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'ABC-3 one']);
    write(dir, 'two.ts', '2\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'ABC-3 two']);
    write(dir, 'three.ts', '3\n');
    const first = await new PipelineGit(new NodeCommandRunner(), dir).filesChanged();
    const afterResume = await new PipelineGit(new NodeCommandRunner(), dir).filesChanged();
    assert.deepEqual(first, ['one.ts', 'three.ts', 'two.ts']);
    assert.deepEqual(afterResume, first, 'J8: it never reads [] after a resume');
  } finally {
    rmDir(dir);
  }
});

// ---- J19: this folder's own tests are clean of tracker tokens -----------------------------------------------------------------

test('J19: every regression test that launches a connector, a sidecar or the CLI imports testEnv (tracker tokens cleared)', () => {
  const offenders: string[] = [];
  for (const root of ['extension/test/regression', 'headless/test/regression']) {
    const folder = path.join(WORKSPACE_ROOT, root);
    for (const name of fs.readdirSync(folder).filter((n) => n.endsWith('.ts'))) {
      const text = fs.readFileSync(path.join(folder, name), 'utf8');
      const sensitive = /JIRA_PERSONAL_TOKEN|CONFLUENCE_PERSONAL_TOKEN|JOBS_ATLASSIAN_TOKEN|NodeMcpLauncher|startSidecar|HeadlessHost|bin', 'jobs\.mjs/.test(text);
      if (sensitive && !/testEnv/.test(text) && !/from '\.\/support'/.test(text)) offenders.push(`${root}/${name}`);
    }
  }
  assert.deepEqual(offenders, []);
  const support = fs.readFileSync(path.join(WORKSPACE_ROOT, 'extension/test/regression/support.ts'), 'utf8');
  assert.match(support, /src\/testEnv/, 'support.ts clears the tokens for everything that imports it');
});

after(() => undefined);
