// The ONE place a GitHub repository reference is parsed. Every J.O.B.S path that derives an owner/repo (wizard
// check, live ports, ad-hoc, inbox, review, routing) goes through `parseRepoRef` / `ghRepoArg`, so a GitHub
// Enterprise remote can never again be read as `host` = owner (the bug: `ghe.example.com/example-repo`).
//
// gh's own documented form, from `gh help repo view`:
//   `gh repo view [<repository>]` where `<repository>` is "OWNER/REPO", "HOST/OWNER/REPO" or a full URL
//   (and every `--repo` flag takes `[HOST/]OWNER/REPO`).
// So the host travels INSIDE the one argument, `ghRepoArg`. https://cli.github.com/manual/gh_repo_view
// https://cli.github.com/manual/gh_help_environment (GH_HOST, the alternative, is not needed).

export interface RepoRef {
  /** `github.com` when the reference named no host. */
  host: string;
  owner: string;
  repo: string;
  /** True when the host was written in the reference (as opposed to defaulted). */
  explicitHost: boolean;
}

const NAME = /^[A-Za-z0-9_.-]+$/;
const HOSTNAME = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:\d+)?$/;

function validName(s: string): boolean {
  return NAME.test(s) && !s.startsWith('-') && s !== '.' && s !== '..';
}

function build(host: string | undefined, owner: string, repoRaw: string): RepoRef | undefined {
  const repo = repoRaw.replace(/\.git$/i, '');
  if (!validName(owner) || !validName(repo)) return undefined;
  if (host !== undefined && (!HOSTNAME.test(host) || host.startsWith('-'))) return undefined;
  return { host: (host ?? 'github.com').toLowerCase(), owner, repo, explicitHost: host !== undefined };
}

/** Parses every shape of a remote or a typed repo; `undefined` when it is none of them.
 *   https://host/owner/repo(.git)   git@host:owner/repo.git   ssh://git@host(:port)/owner/repo.git
 *   owner/repo   host/owner/repo   github.com itself. */
export function parseRepoRef(input: string): RepoRef | undefined {
  const raw = input.trim().replace(/\/+$/, '');
  if (!raw || raw.startsWith('-')) return undefined;

  const url = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/i.exec(raw);
  if (url) {
    const parts = url[2]!.split('/');
    if (parts.length !== 2) return undefined;
    // An ssh port (`ssh://git@host:2222/...`) is not part of the API host.
    const host = /^ssh|^git:/i.test(raw) ? url[1]!.replace(/:\d+$/, '') : url[1]!;
    return build(host, parts[0]!, parts[1]!);
  }
  const scp = /^(?:[^@/:]+@)?([A-Za-z0-9.-]+):([^/]+)\/([^/]+)$/.exec(raw);
  if (scp) return build(scp[1], scp[2]!, scp[3]!);

  const parts = raw.split('/');
  // GitHub owner names never contain a dot, so `some.host/name` is a host with its owner missing, not owner/repo.
  if (parts.length === 2) return parts[0]!.includes('.') ? undefined : build(undefined, parts[0]!, parts[1]!);
  if (parts.length === 3) return build(parts[0], parts[1]!, parts[2]!);
  return undefined;
}

/** The `[HOST/]OWNER/REPO` argument for `gh ... --repo`. The host is left out for github.com. */
export function ghRepoArg(ref: RepoRef): string {
  return ref.host === 'github.com' ? `${ref.owner}/${ref.repo}` : `${ref.host}/${ref.owner}/${ref.repo}`;
}

/** Parse then format, or throw: the guard every gh call site uses. */
export function normalizeRepo(input: string): string {
  const ref = parseRepoRef(input);
  if (!ref) throw new Error(`refused: '${input}' is not a GitHub repository (use owner/name, host/owner/name, or a clone URL)`);
  return ghRepoArg(ref);
}

/** The plain sentence when a repo lives on a host gh is not signed in to, else `undefined`.
 * `signedInHosts` are the hosts `gh auth status` reported. */
export function hostMismatchMessage(ref: RepoRef, signedInHosts: string[]): string | undefined {
  if (signedInHosts.length === 0) return undefined;
  if (signedInHosts.some((h) => h.toLowerCase() === ref.host)) return undefined;
  // A bare owner/repo carries no host of its own: it uses whichever host gh is signed in to.
  if (!ref.explicitHost) return undefined;
  return `signed in to ${signedInHosts.join(', ')}, but this repo is on ${ref.host}; run \`gh auth login --hostname ${ref.host}\``;
}

/** Why a typed repo cannot be used, in plain words; `undefined` when it parses (or is empty). */
export function repoProblem(input: string): string | undefined {
  const v = input.trim();
  if (v.length === 0 || parseRepoRef(v)) return undefined;
  const two = v.split('/');
  if (two.length === 2 && two[0]!.includes('.')) {
    return `${two[0]} looks like a host with no organisation. Write it as ${two[0]}/<organisation>/${two[1]}.`;
  }
  return 'Write the repository as owner/name (or host/owner/name on GitHub Enterprise), like acme/orders-api, or paste its clone URL.';
}
