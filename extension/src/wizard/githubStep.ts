// Step 4 — GitHub (the design notes A5). All GitHub work goes through the
// `gh` CLI; the extension never holds a GitHub token itself. Two proofs:
// `gh auth status` (signed in at all) and `gh repo view` on the open repo
// (a real call succeeds against a real repo, per A5's breakpoint —
// "a personal GitHub repo").

import type { CommandRunner } from './ports.js';
import { hostMismatchMessage, ghRepoArg, parseRepoRef, repoProblem } from '../repoRef.js';
import { describeGh, detectGh, parseAuthStatus, type GhState } from './ghStatus.js';
import type { Platform } from './toolResolver.js';
import type { ProofResult } from './types.js';

export function proofFromGhState(state: GhState): ProofResult {
  return {
    stepId: 'github',
    proofId: 'gh-auth-status',
    label: 'gh auth status',
    ok: state.kind === 'signed-in',
    detail: describeGh(state),
  };
}

export async function proveGhAuth(runner: CommandRunner, platform?: Platform): Promise<ProofResult> {
  return proofFromGhState(await detectGh(runner, platform));
}

/** `gh repo view <repo>` with the host carried inside the one argument, `[HOST/]OWNER/REPO` (gh's documented form,
 * `gh help repo view`), parsed by the shared `parseRepoRef`. `host` is the signed-in host, used when the repo
 * reference names none. With no repo, gh reads the open workspace's remote and `GH_HOST` picks the host. */
export async function proveGhRepoView(runner: CommandRunner, repo?: string, host?: string): Promise<ProofResult> {
  let args = ['repo', 'view'];
  let env: { env: Record<string, string> } | undefined;
  if (repo) {
    const ref = parseRepoRef(repo);
    if (!ref) {
      return { stepId: 'github', proofId: 'gh-repo-view', label: 'gh repo view', ok: false, detail: repoProblem(repo) ?? `'${repo}' is not a repository` };
    }
    args = ['repo', 'view', ghRepoArg(ref.explicitHost || !host ? ref : { ...ref, host })];
  } else if (host && host !== 'github.com') {
    env = { env: { GH_HOST: host } };
  }
  const result = await runner.run('gh', args, env);
  return {
    stepId: 'github',
    proofId: 'gh-repo-view',
    label: 'gh repo view',
    ok: result.code === 0,
    detail:
      result.code === 0
        ? `${firstNonEmptyLine(result.stdout) ?? 'repo'} ✓`
        : firstNonEmptyLine(result.stderr) ?? 'gh repo view failed',
  };
}

/** Combines both `gh` proofs into the single "GitHub" proof Verify counts
 * (the design notes A5 breakpoint: "5 / 5 proofs" — Copilot, Global
 * instructions, GitHub, Jira, Confluence). Both underlying calls still run
 * and both details are kept, so a failure says which one broke. */
export async function proveGithub(runner: CommandRunner, repo?: string, onState?: (state: GhState) => void): Promise<ProofResult> {
  const state = await detectGh(runner);
  onState?.(state);
  const auth = proofFromGhState(state);
  if (state.kind !== 'signed-in') {
    return { ...auth, proofId: 'github', label: 'GitHub' };
  }
  const ref = repo ? parseRepoRef(repo) : undefined;
  if (ref?.explicitHost) {
    // The first status call may have looked at github.com only: ask for every host before declaring a mismatch.
    let hosts = state.hosts ?? [state.host];
    let account = state.host.toLowerCase() === ref.host ? state.account : undefined;
    if (account === undefined) {
      const all = await runner.run('gh', ['auth', 'status']);
      const good = parseAuthStatus(`${all.stdout}\n${all.stderr}`).hosts.filter((h) => h.ok);
      hosts = [...new Set([...hosts, ...good.map((h) => h.host)])];
      account = good.find((h) => h.host.toLowerCase() === ref.host)?.account;
    }
    const mismatch = hostMismatchMessage(ref, hosts);
    if (mismatch) return { stepId: 'github', proofId: 'github', label: 'GitHub', ok: false, detail: mismatch };
    const view = await proveGhRepoView(runner, repo, ref.host);
    return { stepId: 'github', proofId: 'github', label: 'GitHub', ok: view.ok, detail: view.ok ? `signed in to ${ref.host}${account ? ` as ${account}` : ''}; ${view.detail}` : view.detail };
  }
  // With no repository named, `gh repo view` would read the extension host's own folder: the sign-in is all there is to prove.
  if (!repo) return { stepId: 'github', proofId: 'github', label: 'GitHub', ok: true, detail: `signed in to ${state.host} as ${state.account}; no repository chosen yet` };
  const view = await proveGhRepoView(runner, repo, state.host);
  return {
    stepId: 'github',
    proofId: 'github',
    label: 'GitHub',
    ok: view.ok,
    detail: view.ok ? `signed in to ${state.host} as ${state.account}; ${view.detail}` : view.detail,
  };
}

function firstNonEmptyLine(text: string): string | undefined {
  return text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
}
