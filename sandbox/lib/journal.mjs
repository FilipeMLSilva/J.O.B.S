// The shared command journal. Every stand-in appends ONE JSON line per invocation to $JOBS_SANDBOX_JOURNAL.
// A line holds: who, argv, cwd, the stdin length and sha-256, and the NAMES of the environment variables
// (never their values). `finding` marks a condition the sandbox treats as a defect; `violation` marks an action
// J.O.B.S must never take (a merge, a Jira write in Dev mode).
import * as fs from 'node:fs';
import * as crypto from 'node:crypto';

export function sha(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Environment variable names that matter to the sandbox's assertions; values are never recorded. */
function envNames(env) {
  return Object.keys(env)
    .filter((k) => /^(JOBS_|JIRA_|CONFLUENCE_|GH_|GITHUB_|COPILOT_)/.test(k))
    .sort();
}

export function record(entry, env = process.env) {
  const file = env.JOBS_SANDBOX_JOURNAL;
  if (!file) return;
  const line = { t: new Date().toISOString(), pid: process.pid, cwd: process.cwd(), env: envNames(env), ...entry };
  try {
    fs.appendFileSync(file, JSON.stringify(line) + '\n');
  } catch {
    // The journal is the sandbox's own; a failure to write it must never change a stand-in's behaviour.
  }
}

export function readJournal(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { who: 'journal', parseError: l.slice(0, 120) };
      }
    });
}

/** All stdin as a string (empty when there is none or stdin is a TTY). */
export function readStdin() {
  try {
    if (process.stdin.isTTY) return '';
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}
