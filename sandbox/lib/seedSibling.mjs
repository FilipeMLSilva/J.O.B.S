// A second checkout for a scenario that touches two repos (S18). The runner builds one repo per scenario; a step
//   jobs-entry.mjs --config <file> seed-sibling <scenario>/<seed folder> <repo folder name> [branch]
// builds the other one next to it, the way buildWorld in run.mjs builds the first: a real git repo with a seed commit,
// a bare origin, and the same hooks in .git/hooks. The scenario's `jobs.routing.repos` then names it (searchRoots finds it).
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SANDBOX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fwd = (p) => p.split(path.sep).join('/');

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name);
    const b = path.join(to, e.name);
    if (e.isDirectory()) copyDir(a, b);
    else fs.copyFileSync(a, b);
  }
}

export function seedSibling(argv) {
  const rest = [...argv];
  const ci = rest.indexOf('--config');
  const config = JSON.parse(fs.readFileSync(rest[ci + 1], 'utf8'));
  rest.splice(ci, 2);
  const [, seedRel, name, branch] = rest; // [seed-sibling, <scenario>/<folder>, <name>, <branch to start on>]
  const root = config['jobs.headless.workspaceRoot'];
  // C1: the workspace folder may be the PARENT of the checkouts; then the main repo is the first routed one.
  const mainRepo = fs.existsSync(path.join(root, '.git')) ? root : (config['jobs.routing.repos']?.[0]?.path ?? root);
  const dest = path.join(path.dirname(mainRepo), name);
  const origin = path.join(path.dirname(path.dirname(mainRepo)), `origin-${name}.git`);
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  copyDir(path.join(SANDBOX, 'scenarios', seedRel), dest);
  git(dest, ['init', '-q', '-b', 'main']);
  git(dest, ['add', '-A']);
  git(dest, ['commit', '-q', '-m', 'ABC-1 initial seed']);
  git(path.dirname(dest), ['init', '-q', '--bare', '-b', 'main', origin]);
  git(dest, ['remote', 'add', 'origin', fwd(origin)]);
  git(dest, ['push', '-q', 'origin', 'main']);
  git(dest, ['remote', 'set-head', 'origin', 'main']);
  git(dest, ['fetch', '-q', 'origin']);
  for (const hook of ['pre-commit', 'commit-msg', 'pre-push']) {
    fs.copyFileSync(path.join(mainRepo, '.git', 'hooks', hook), path.join(dest, '.git', 'hooks', hook));
    fs.chmodSync(path.join(dest, '.git', 'hooks', hook), 0o755);
  }
  if (branch) git(dest, ['switch', '-q', '-c', branch]);
  console.log(JSON.stringify({ seeded: dest, branch: branch ?? 'main' }));
  return 0;
}
