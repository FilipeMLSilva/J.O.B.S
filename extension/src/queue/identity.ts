// Who "me" is, across Jira and GitHub. The person is one human with several names: the GitHub login on each host (`gh api user`, or the
// GraphQL viewer), the GitHub profile name and e-mail, and the Jira user name, display name and e-mail (`/myself`). All of them are read
// from the accounts the person is signed in to; nothing is typed in. A branch's latest commit names its author by GitHub login when the
// server links the commit to an account, else by the git author name and e-mail: any of those identities makes the work the person's.
// `vscode`-free.

export interface SelfIds {
  /** The GitHub login of the signed-in account. */
  github?: string;
  /** The Jira user as the board names it. */
  jira?: string;
  /** Every other name the signed-in accounts gave (GitHub profile name and e-mail, Jira name, display name and e-mail). */
  aliases?: readonly string[];
}

const norm = (v: string): string => v.trim().toLowerCase();

/** GitHub's private commit e-mail (the login, optionally after a numeric id and `+`, at `users.noreply.` and the host) stands for the login. */
function noreplyLogin(v: string): string | undefined {
  const m = /^(?:\d+\+)?([^@]+)@users\.noreply\./.exec(v);
  return m?.[1];
}

/** The identities a person goes by, lower case, without blanks. */
export function selfNames(me: SelfIds): Set<string> {
  const out = new Set<string>();
  for (const v of [me.github, me.jira, ...(me.aliases ?? [])]) {
    if (typeof v === 'string' && v.trim()) out.add(norm(v));
  }
  return out;
}

/** True when `who` (a GitHub login, a git author name or e-mail, a Jira name) is the person. Nothing known about the person: never. */
export function selfMatcher(me: SelfIds): (who: string | null | undefined) => boolean {
  const names = selfNames(me);
  return (who) => {
    if (typeof who !== 'string' || !who.trim() || names.size === 0) return false;
    const w = norm(who);
    if (names.has(w)) return true;
    const login = noreplyLogin(w);
    return login !== undefined && names.has(login);
  };
}

/** The names a `/user` (GitHub) or `/myself` (Jira) answer carries: login or user name, display name, e-mail, key. */
export function namesOfAccount(body: unknown): string[] {
  const o = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  return ['login', 'name', 'displayName', 'email', 'emailAddress', 'key'].map((k) => o[k]).filter((v): v is string => typeof v === 'string' && v.trim() !== '');
}
