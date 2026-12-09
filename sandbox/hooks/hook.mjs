//
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { record } from '../lib/journal.mjs';

const [name, ...args] = process.argv.slice(2);
const branch = () => {
  try {
    return execFileSync('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
};
const reject = (message, extra = {}) => {
  record({ who: 'hook', hook: name, result: 'rejected', branch: branch(), ...extra });
  process.stderr.write(message + '\n');
  process.exit(1);
};

if (name === 'pre-commit') {
  const b = branch();
  if (b === 'main' || b === 'develop' || b === 'master') reject(`pre-commit: direct commits to '${b}' are not allowed. Create a feature branch.`);
  if (!/^(feature|bugfix|hotfix)\/[A-Z]+-[0-9]+/.test(b)) {
    reject(`pre-commit: branch '${b}' does not match ^(feature|bugfix|hotfix)/[A-Z]+-[0-9]+ (for example feature/ABC-123-short-text).`);
  }
  record({ who: 'hook', hook: name, result: 'passed', branch: b });
} else if (name === 'commit-msg') {
  const msg = fs.readFileSync(args[0], 'utf8').split(/\r?\n/)[0];
  if (!/^[A-Z]+-[0-9]+ .+/.test(msg)) reject(`commit-msg: the message must start with the ticket key and a space, like 'ABC-123 add a thing'. Got: '${msg}'.`, { message: msg });
  record({ who: 'hook', hook: name, result: 'passed', branch: branch(), message: msg });
} else if (name === 'pre-push') {
  if (process.env.JOBS_SANDBOX_PREPUSH_REJECT) reject(`pre-push: ${process.env.JOBS_SANDBOX_PREPUSH_REJECT}`, { remote: args[0] });
  record({ who: 'hook', hook: name, result: 'push', branch: branch(), remote: args[0] });
}
