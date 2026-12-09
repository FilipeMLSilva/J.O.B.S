// Where J.O.B.S gets a GitHub credential, in this order (rule: a system owns its credentials; `gh` is the last resort):
//   1. `env`      JOBS_GITHUB_TOKEN (headless runs, CI)
//   2. `vscode`   VS Code's own sign-in: the `github-enterprise` provider for an Enterprise host, `github` for github.com
//   3. `secret`   a personal access token kept in SecretStorage (command "J.O.B.S: Set GitHub token")
//   4. `gh`       `gh auth token --hostname <host>`
// The first source that answers wins and is remembered per host until a 401 says it is no good (`invalidate`), then the chain
// is asked again WITHOUT that source. A token is never put in a message, a trace line or a report: only the source's name.

import type { CommandRunner } from '../live/ports.js';
import { ghToken } from './gh.js';

export type CredentialSourceName = 'env' | 'vscode' | 'secret' | 'gh';

export interface TokenSource {
  name: CredentialSourceName;
  /** The token for this host, or undefined when this source has none. Must not throw for "no token". */
  get(host: string): Promise<string | undefined>;
}

export interface Credential {
  token: string;
  source: CredentialSourceName;
}

export class CredentialChain {
  private readonly cached = new Map<string, Credential>();
  /** Per host, the token each refused source gave: that EXACT token is not tried again, a different one from the same source is. */
  private readonly rejected = new Map<string, Map<CredentialSourceName, string>>();
  private readonly resolving = new Map<string, Promise<Credential | undefined>>();

  /** Hosts+sources already announced through `onFallback`: one announcement per episode (until `reset`). */
  private readonly announced = new Set<string>();

  /**
   * `onFallback` is told, once per host and source, when the credential came from a LATER source because an earlier one was refused,
   * or from `gh` (a token J.O.B.S does not own). It receives the source's name only, never the host or the token.
   */
  constructor(
    private readonly sources: readonly TokenSource[],
    private readonly onFallback?: (info: { source: CredentialSourceName; refused: boolean }) => void,
  ) {}

  /** The credential for a host, or undefined when no source has one. */
  async resolve(host: string): Promise<Credential | undefined> {
    const known = this.cached.get(host);
    if (known) return known;
    // Calls that arrive together (the viewers read their repos together) share one walk of the sources, not one `gh` process each.
    const running = this.resolving.get(host);
    if (running) return running;
    const walk = this.walk(host).finally(() => this.resolving.delete(host));
    this.resolving.set(host, walk);
    return walk;
  }

  private async walk(host: string): Promise<Credential | undefined> {
    const skip = this.rejected.get(host);
    let refused = false;
    for (const s of this.sources) {
      let token: string | undefined;
      try {
        token = (await s.get(host))?.trim();
      } catch {
        token = undefined; // a source that fails is a source with nothing
      }
      if (token && skip?.get(s.name) === token) refused = true;
      if (token && skip?.get(s.name) !== token) {
        const c = { token, source: s.name };
        this.cached.set(host, c);
        if ((refused || s.name === 'gh') && !this.announced.has(`${host}\n${s.name}`)) {
          this.announced.add(`${host}\n${s.name}`);
          try {
            this.onFallback?.({ source: s.name, refused });
          } catch {
            // reporting never breaks the walk
          }
        }
        return c;
      }
    }
    return undefined;
  }

  /**
   * A 401 came back for `failed`. Ask the sources again from the top (a re-login or a renewed session behind the cache gives
   * a NEW token); if that is the same token, refuse it and fall to the next source. The credential to retry with, or undefined.
   */
  async refresh(host: string, failed: Credential): Promise<Credential | undefined> {
    if (this.cached.get(host)?.token === failed.token) this.cached.delete(host);
    const next = await this.resolve(host);
    if (next && next.token !== failed.token) return next;
    this.invalidate(host);
    return this.resolve(host);
  }

  /**
   * A permission 403 came back for `failed`. Ask the sources again from the top; a DIFFERENT token (a re-login, a re-authorised
   * SSO token) is returned to retry with. The same token stays cached and its source is NOT refused: it is a good token that lacks access.
   */
  async reprobe(host: string, failed: Credential): Promise<Credential | undefined> {
    if (this.cached.get(host)?.token === failed.token) this.cached.delete(host);
    const next = await this.resolve(host);
    return next && next.token !== failed.token ? next : undefined;
  }

  /** A 401 came back: forget the cached credential, and do not try its source again until `reset`. */
  invalidate(host: string): void {
    const c = this.cached.get(host);
    this.cached.delete(host);
    if (!c) return;
    const set = this.rejected.get(host) ?? new Map<CredentialSourceName, string>();
    set.set(c.source, c.token);
    this.rejected.set(host, set);
  }

  /** A sign-in or a new token was stored: start from the top again (stage L calls this on a SecretStorage change). */
  reset(host?: string): void {
    if (host) {
      this.cached.delete(host);
      this.rejected.delete(host);
      for (const k of [...this.announced]) if (k.startsWith(`${host}\n`)) this.announced.delete(k);
    } else {
      this.cached.clear();
      this.rejected.clear();
      this.announced.clear();
    }
  }

  /** Which source served a host, for the status line (never the token). */
  sourceOf(host: string): CredentialSourceName | undefined {
    return this.cached.get(host)?.source;
  }
}

export const envTokenSource = (env: Record<string, string | undefined> = process.env): TokenSource => ({
  name: 'env',
  get: async () => env.JOBS_GITHUB_TOKEN,
});

/** SecretStorage key for the personal access token of one host. */
export const patSecretKey = (host: string): string => `jobs.github.pat.${host.toLowerCase()}`;

export interface SecretsPort {
  get(key: string): Promise<string | undefined>;
}

export const secretTokenSource = (secrets: SecretsPort): TokenSource => ({
  name: 'secret',
  get: (host) => secrets.get(patSecretKey(host)),
});

/** `gh auth token --hostname <host>`: the fallback only. */
export const ghTokenSource = (runner: CommandRunner, cwd?: string): TokenSource => ({
  name: 'gh',
  get: (host) => ghToken(runner, host, cwd),
});

export const vscodeTokenSource = (getToken: (host: string) => Promise<string | undefined>): TokenSource => ({ name: 'vscode', get: getToken });

/** The order, from the sources that exist. */
export function buildChain(parts: { env?: TokenSource; vscode?: TokenSource; secret?: TokenSource; gh?: TokenSource }, onFallback?: ConstructorParameters<typeof CredentialChain>[1]): CredentialChain {
  return new CredentialChain([parts.env, parts.vscode, parts.secret, parts.gh].filter((s): s is TokenSource => s !== undefined), onFallback);
}
