// E2 M2 static guard: the developer agent edits the working tree and nothing else.
// No commit, push, staging, PR or tracker write anywhere in its code, in its sidecar half,
// or in its registration, and the live allow-list gained nothing for it.

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FORBIDDEN_OP_OWNERS } from '../hardlines/registry.js';
import { refusalFor as allowListRefusal } from '../live/allowList.js';
import { invokeGuarded, LM_TOOLS, type LmToolDeps } from '../lmtools/core.js';

const FORBIDDEN: [string, RegExp][] = [
  ['git commit', /git\s+commit|['"]commit['"]/],
  ['git push', /git\s+push|['"]push['"]/],
  ['git add / staging', /git\s+add|['"]add['"]|['"]stage['"]|git\.stage/],
  ['git reset / checkout / restore / stash / revert', /['"](reset|checkout|restore|stash|revert|clean|rebase|merge|cherry-pick|apply)['"]/],
  ['gh pr create / review / merge', /gh\s+pr\s+(create|review|merge)|['"]pr['"],\s*['"](create|review|merge)['"]/],
  ['gh issue create', /gh\s+issue\s+create|['"]issue['"],\s*['"]create['"]/],
  ['the live allow-list or its runner', /allowList|GuardedRunner/],
  ['markWrite / provenance writer', /markWrite|ProvenanceMcpCaller/],
  ['Jira/Confluence write', /createJiraIssue|editJiraIssue|addCommentToJiraIssue|createConfluence|updateConfluence|addWorklog/],
  ['vscode.git extension API', /vscode\.git|getExtension\(['"]vscode\.git/],
  ['a shell', /child_process|\bexec(Sync)?\(|\bspawn(Sync)?\(|shell:\s*true/],
];

function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

test('static: no devagent implementation file can commit, push, stage, open a PR or write to a tracker', () => {
  const files = readdirSync(__dirname).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  assert.ok(files.includes('engine.ts') && files.includes('vscodeHost.ts') && files.includes('gitStatus.ts'));
  for (const f of files) {
    const text = code(join(__dirname, f));
    for (const [name, re] of FORBIDDEN) assert.ok(!re.test(text), `${f} reaches: ${name}`);
  }
});

test('static: the only process started is a read-only status, through the narrow runner', () => {
  const host = code(join(__dirname, 'vscodeHost.ts'));
  assert.match(host, /new PorcelainStatus\(/);
  assert.ok(!/\.run\(\s*['"]/.test(host), 'the host starts no process itself');
  assert.match(code(join(__dirname, 'gitStatus.ts')), /STATUS_ARGS = \['status', '--porcelain', '-uall'\]/);
});

test('static: the sidecar half has no git, no gh and no file write', () => {
  const rs = code(join(__dirname, '..', '..', '..', 'jobs-core', 'src', 'devagent_rpc.rs'));
  for (const re of [/git\s+(commit|push|add)/, /gh\s+pr/, /"(commit|push)"/, /std::fs/, /Command::new/, /std::process/, /fs::write/])
    assert.ok(!re.test(rs.split('#[cfg(test)]')[0]), `devagent_rpc.rs matches ${re}`);
});

test('the live allow-list still refuses commit and push-to-main shapes (it gained nothing)', () => {
  for (const args of [['commit', '-m', 'x'], ['commit', '-am', 'x'], ['add', '.'], ['push'], ['push', 'origin', 'main'], ['push', '--force'], ['reset', '--hard'], ['stash']]) {
    assert.ok(allowListRefusal('git', args), `git ${args.join(' ')} must be refused`);
  }
});

test('the tool is Dev only and an LM-tool call is gated: PO mode and the kill switch run nothing', async () => {
  const def = LM_TOOLS.find((t) => t.name === 'jobs_devAgent')!;
  assert.equal(def.mode, 'dev');
  assert.equal(def.costsModelCall, true);
  assert.equal(def.confirmation, undefined);
  let ran = 0;
  const mk = (mode: string, stopped: boolean): LmToolDeps =>
    ({
      sidecar: {
        async request<T>(method: string): Promise<T> {
          if (method === 'control/status') return { stopped } as T;
          if (method === 'mode/get') return { mode } as T;
          throw new Error(`should not be reached: ${method}`);
        },
      },
      degraded: () => undefined,
      storagePath: '/s',
      workspaceRoot: () => '/w',
      devAgent: async () => {
        ran++;
        return 'ran';
      },
      trace: () => undefined,
    }) as unknown as LmToolDeps;
  assert.match(await invokeGuarded(def, { task: 't' }, mk('po', false)), /PO mode and this tool is Dev only/);
  assert.match(await invokeGuarded(def, { task: 't' }, mk('dev', true)), /kill switch/);
  assert.equal(ran, 0);
  assert.equal(await invokeGuarded(def, { task: 't' }, mk('dev', false)), 'ran');
  assert.equal(ran, 1);
});

// `devagent/**`, subfolders included. Each forbidden operation may appear only in the
// file(s) the hardlines registry names as its owner (FORBIDDEN_OP_OWNERS): the file that IS the gate for it, behind its own approval and floor checks
// (pipeline/gitOps.ts holds the floor-2 push checks). Any other file, at any depth, fails. The top-folder test above is unchanged and stays the strict one.
// Two of the patterns are refined for the deep scan only, because the originals read innocent code as the operation: `'push'` is also a gate-step NAME
// (gates.ts, session.ts, publish.ts: `step: 'push' | 'pr'`) and `.exec(` is also `RegExp.exec`. The refined ones keep every real shape (the two-way test below).
function implementationFilesDeep(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...implementationFilesDeep(dir, rel));
    else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts')) out.push(rel);
  }
  return out;
}

const DEEP_REFINED: Record<string, RegExp> = {
  'git push': /git\s+push|\[\s*['"]push['"]\s*,|===\s*['"]push['"]\s*&&/,
  'a shell': /child_process|\bspawn(Sync)?\(|shell:\s*true/,
  // `'add'` is also a package manager's `add` and `git worktree add` (a throwaway worktree for the base typecheck). Staging is `git add`, `['add', ...]` as the argument list, or `=== 'add'`.
  'git add / staging': /git\s+add|\[\s*['"]add['"]\s*[,\]]|===\s*['"]add['"]|['"]stage['"]|git\.stage/,
};
const DEEP_FORBIDDEN: [string, RegExp][] = FORBIDDEN.map(([name, re]) => [name, DEEP_REFINED[name] ?? re]);

/** The forbidden operations a file reaches that its path does not own. */
function ownerViolations(rel: string, text: string): string[] {
  return DEEP_FORBIDDEN.filter(([name, re]) => re.test(text) && !(FORBIDDEN_OP_OWNERS[name] ?? []).includes(rel)).map(([name]) => name);
}

test('static (recursive, devagent/**): a forbidden operation appears only in the owner file(s) the hardlines registry names', () => {
  const files = implementationFilesDeep(__dirname);
  assert.ok(files.some((f) => f.startsWith('pipeline/')), 'the scan reaches the pipeline/ folder');
  const reached: string[] = [];
  for (const f of files) for (const name of ownerViolations(f, code(join(__dirname, f)))) reached.push(`${f} reaches: ${name} (owners: ${(FORBIDDEN_OP_OWNERS[name] ?? []).join(', ') || 'none'})`);
  assert.deepEqual(reached, [], 'a devagent file outside the owner list reaches something it must not');
});

test('owner list: it names exactly the forbidden operations, every owner exists and really holds its operation (no stale owner)', () => {
  assert.deepEqual(Object.keys(FORBIDDEN_OP_OWNERS).sort(), FORBIDDEN.map(([n]) => n).sort());
  for (const [name, re] of DEEP_FORBIDDEN) {
    for (const owner of FORBIDDEN_OP_OWNERS[name] ?? []) {
      const file = join(__dirname, owner);
      assert.ok(existsSync(file), `${name}: owner ${owner} does not exist`);
      assert.ok(re.test(code(file)), `${name}: owner ${owner} no longer holds it: drop it from the owner list`);
    }
  }
});

test('owner list, two ways: the refined patterns still catch the real shapes and skip the look-alikes', () => {
  const hit = (name: string, s: string): boolean => DEEP_FORBIDDEN.find(([n]) => n === name)![1].test(s);
  for (const s of ["run('git push origin x')", "const a = ['push', '-u', 'origin', b];", "if (args[0] === 'push' && x) {}"]) assert.ok(hit('git push', s), s);
  for (const s of ["step: 'push' | 'pr'", "['commit-push', 'pr', 'repo', 'git-commit', 'push', 'docs-commit']", 'const m = /x/.exec(line);']) assert.ok(!hit('git push', s) && !hit('a shell', s), s);
  for (const s of ["import { spawn } from 'node:child_process';", 'spawnSync(cmd, args)', 'run(x, { shell: true })']) assert.ok(hit('a shell', s), s);
  for (const s of ["git('git add .')", "args[0] === 'add'", "const a = ['add', '.'];"]) assert.ok(hit('git add / staging', s), s);
  for (const s of ["const wt = ['worktree', 'add', '--detach', p];", "new Set(['install', 'i', 'ci', 'add', 'remove'])"]) assert.ok(!hit('git add / staging', s), s);
  // a file that is not an owner is a violation, the owner is not
  assert.deepEqual(ownerViolations('pipeline/other.ts', "run('git push origin x')"), ['git push']);
  assert.deepEqual(ownerViolations('pipeline/gitOps.ts', "run('git push origin x')"), []);
});
