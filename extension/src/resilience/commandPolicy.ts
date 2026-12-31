// What may be repeated, how long it may run, and what to tell the person, for the two programs J.O.B.S runs: `gh` and `git`
// (the design notes, F3, F10). Every `gh` and `git` call in the editor and the headless host goes through
// `NodeCommandRunner`, so this one policy covers them all. Pure; `vscode`-free.
//
// The rule that decides what is repeated: a command is repeated only when (1) the failure is TRANSIENT (a 5xx, a timeout, a
// dropped connection, a lock) and (2) repeating it cannot do harm. A read is always safe. `gh pr create` and `gh pr edit`
// are safe because gh itself refuses a second pull request for the same head. A comment, a review, an issue or an API write
// is never repeated: a 502 may have arrived after the write was applied.

import { splitGitGlobals } from '../live/gitCommandLine.js';
import { isTransientText } from './retry.js';
import type { TunableKey } from './tunables.js';

export interface CommandOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CommandPlan {
  program: 'gh' | 'git';
  /** A command word or two (`pr list`, `fetch`): never an argument that could carry a name. Safe to put in a report. */
  subject: string;
  /** May this exact command be repeated after a transient failure? */
  repeatable: boolean;
  /** `network` git verbs are repeated on network text; `hook` verbs run the repo's hooks; `local` ones only on a lock. */
  verb: 'gh' | 'network' | 'hook' | 'local';
  attemptsKey: TunableKey;
  timeoutKey: TunableKey;
}

const GH_READS = new Set(['pr list', 'pr view', 'pr diff', 'pr status', 'pr checks', 'repo view', 'issue view', 'issue list', 'auth status', 'run list', 'run view']);
const GH_IDEMPOTENT_WRITES = new Set(['pr create', 'pr edit', 'pr ready']);
const GIT_NETWORK = new Set(['fetch', 'pull', 'ls-remote', 'clone']);
const GIT_HOOK = new Set(['commit', 'push']);
/** Verbs that write a working tree or move history: hooks, LFS and antivirus run inside them and a large repository is slow, so they get the long limit. Reads keep the short one. */
const GIT_LONG = new Set(['commit', 'push', 'fetch', 'pull', 'clone', 'switch', 'checkout', 'merge', 'worktree add']);

function words(args: string[]): string[] {
  return args.filter((a) => !a.startsWith('-')).slice(0, 2);
}

/** `undefined` for any program that is not gh or git (uv, uvx...): those keep their old behaviour. */
export function planFor(command: string, args: string[]): CommandPlan | undefined {
  if (command === 'gh') {
    const w = words(args);
    const two = w.join(' ');
    const isApi = args[0] === 'api';
    const method = (() => {
      const i = args.findIndex((a) => a === '-X' || a === '--method');
      return i >= 0 ? (args[i + 1] ?? '').toUpperCase() : '';
    })();
    const mutation = args.some((a) => /\bmutation\b/i.test(a));
    const apiGraphqlRead = isApi && args[1] === 'graphql' && !mutation;
    const apiGetRead = isApi && (method === '' || method === 'GET') && !mutation && !args.some((a) => ['-f', '-F', '--field', '--raw-field'].includes(a));
    const apiRead = apiGetRead || apiGraphqlRead;
    const repeatable = apiRead || GH_READS.has(two) || GH_IDEMPOTENT_WRITES.has(two);
    return { program: 'gh', subject: isApi ? 'api' : two || 'gh', repeatable, verb: 'gh', attemptsKey: 'retry.gh.attempts', timeoutKey: 'timeout.gh.ms' };
  }
  if (command === 'git') {
    const rest = splitGitGlobals(args).args;
    const verb = rest.find((a) => !a.startsWith('-')) ?? 'git';
    const long = GIT_LONG.has(verb) || GIT_LONG.has(words(rest).join(' '));
    const hook = GIT_HOOK.has(verb);
    const network = GIT_NETWORK.has(verb) || verb === 'push';
    return {
      program: 'git',
      subject: /^[a-z-]{1,20}$/.test(verb) ? verb : 'git',
      // A lock error means the command did not run, so ANY git verb may be repeated for it; the network text only counts for network verbs.
      repeatable: true,
      verb: hook ? 'hook' : network ? 'network' : 'local',
      attemptsKey: 'retry.git.attempts',
      timeoutKey: long ? 'timeout.git.hookMs' : network ? 'timeout.git.networkMs' : 'timeout.git.localMs',
    };
  }
  return undefined;
}

/** The marker `NodeCommandRunner` puts in a result when it stopped a command that ran too long. */
export const TIMED_OUT_CODE = 124;

const GIT_NETWORK_TEXT = /could not resolve host|connection (timed out|reset|refused|was reset)|operation timed out|early eof|rpc failed|the remote end hung up unexpectedly|returned error:\s*5\d\d|ssl_error_syscall|gnutls_handshake|failed to connect to|unable to access .{0,200}(timed out|reset|resolve)|network is unreachable/i;
const GIT_LOCK_TEXT = /unable to create '[^']*\.lock'|another git process seems to be running|cannot lock ref|index\.lock/i;

export function isGitLock(result: CommandOutcome): boolean {
  return GIT_LOCK_TEXT.test(`${result.stderr}\n${result.stdout}`);
}

/** Is this failed result worth another try? (Only meaningful when `result.code !== 0`.) */
export function isTransientResult(plan: CommandPlan, result: CommandOutcome): boolean {
  if (result.code === 0 || result.code === 127) return false;
  if (plan.program === 'gh') {
    if (!plan.repeatable) return false;
    if (/rate limit|abuse detection|secondary rate/i.test(result.stderr)) return false; // waiting minutes inside a call is wrong
    return isTransientText(result.stderr) || result.code === TIMED_OUT_CODE;
  }
  if (isGitLock(result)) return true;
  // Only a short network read is repeated after a time limit: repeating a 30 minute one would be an hour's wait.
  if (plan.verb === 'network') return GIT_NETWORK_TEXT.test(result.stderr) || (result.code === TIMED_OUT_CODE && plan.timeoutKey === 'timeout.git.networkMs');
  if (plan.verb === 'hook') return plan.subject === 'push' && GIT_NETWORK_TEXT.test(result.stderr) && !/pre-push|hook/i.test(result.stderr);
  return false;
}

export type FailureClass = 'not-installed' | 'auth' | 'rate-limit' | 'timeout' | 'hook-timeout' | 'lock' | 'transient';

export function classifyFailure(plan: CommandPlan, result: CommandOutcome): FailureClass | undefined {
  if (result.code === 0) return undefined;
  if (result.code === 127) return 'not-installed';
  if (result.code === TIMED_OUT_CODE) return plan.verb === 'hook' ? 'hook-timeout' : 'timeout';
  if (plan.program === 'gh') {
    if (/rate limit|abuse detection|secondary rate/i.test(result.stderr)) return 'rate-limit';
    if (/not logged in|authentication required|HTTP 401|bad credentials|requires authentication|gh auth login/i.test(result.stderr)) return 'auth';
  }
  if (plan.program === 'git' && isGitLock(result)) return 'lock';
  return isTransientResult(plan, result) ? 'transient' : undefined;
}

/** The sentence that follows the cause: what to do next. */
export function nextStep(plan: CommandPlan, cls: FailureClass, tries: number, timeoutMs: number): string {
  const secs = Math.round(timeoutMs / 1000);
  switch (cls) {
    case 'not-installed':
      return plan.program === 'gh'
        ? 'Next step: install the GitHub CLI (https://cli.github.com), then run `gh auth login --hostname <your GitHub host>` in a terminal.'
        : 'Next step: install git (https://git-scm.com) and make sure it is on your PATH.';
    case 'auth':
      return 'Next step: run `gh auth login --hostname <your GitHub host>` in a terminal, then try again. J.O.B.S does not retry a sign-in problem.';
    case 'rate-limit':
      return 'Next step: wait for the rate limit to reset (GitHub\'s message says when), then try again. J.O.B.S does not retry this one.';
    case 'timeout':
      if (plan.program === 'git' && plan.verb === 'local') {
        return `Next step: run the command by hand to see where it waits. The repository's hooks or a large repository can be the reason. It was stopped after ${secs} s (tunable ${plan.timeoutKey}).`;
      }
      return `Next step: check the network and the host's status, then try again. The command was stopped after ${secs} s (tunable ${plan.timeoutKey}); it was tried ${tries} time${tries === 1 ? '' : 's'}.`;
    case 'hook-timeout':
      return `Next step: run the repository's hook by hand to see where it hangs; a large repository can be the reason too. The command was stopped after ${secs} s (tunable ${plan.timeoutKey}); nothing was repeated, because a hook that hangs once will hang again.`;
    case 'lock':
      return 'Next step: another git process holds a lock (an editor\'s git sync is the usual one); close it and try again. If none is running, delete the .lock file the message names.';
    case 'transient':
      return `Next step: check the network (VPN) and the host's status, then run it again. J.O.B.S tried ${tries} time${tries === 1 ? '' : 's'} (tunable ${plan.attemptsKey}).`;
  }
}

/** Which report kind a failure belongs to. */
export function kindFor(plan: CommandPlan, cls: FailureClass | undefined): 'gh_transient' | 'git_transient' | 'hook_timeout' {
  if (cls === 'hook-timeout') return 'hook_timeout';
  return plan.program === 'gh' ? 'gh_transient' : 'git_transient';
}
