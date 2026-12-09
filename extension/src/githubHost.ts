// The GitHub host a BARE `owner/name` belongs to. A bare reference carries no host, so every path that builds a gh call from
// one used to land on github.com: the Inbox feed (`hostOf`), the PR and Ticket viewers (`buildPrServices` had no `defaultHost`)
// and the push / pull request calls. On a GitHub Enterprise-only machine that is the field 401 (then the 403 rate limit).
//
// Order: the setting `jobs.github.host`, then `GH_HOST`, then the host `jobs.repo` names (2026-10-22: gh signed in to two Enterprise
// hosts found none, and a bare repo went to github.com), then the one non-github.com host `gh auth status` reports when gh is signed
// in to that host alone. Anything else (nothing configured, github.com among several hosts) stays github.com, as before.
// A reference that names its host (`ghe.example.test/acme/widget-api`) is never changed.

import { detectGh } from './wizard/ghStatus.js';
import type { CommandRunner } from './wizard/ports.js';
import { parseRepoRef } from './repoRef.js';

const HOSTNAME = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(:\d+)?$/;

/** A usable Enterprise host from a setting or an environment variable; `undefined` for empty, junk, or github.com itself. */
export function enterpriseHost(raw: string | undefined): string | undefined {
  const v = (raw ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  if (!v || v === 'github.com' || v.startsWith('-') || !HOSTNAME.test(v)) return undefined;
  return v;
}

/** `repo` with `host/` in front when it names no host of its own and `host` is an Enterprise host. */
export function qualifyRepo(repo: string, host: string | undefined): string {
  const ref = parseRepoRef(repo);
  const h = enterpriseHost(host);
  if (!ref || ref.explicitHost || !h) return repo;
  return `${h}/${ref.owner}/${ref.repo}`;
}

export interface DefaultHostDeps {
  /** `jobs.github.host`, read at each call so a change needs no reload. */
  setting: () => string | undefined;
  /** `jobs.repo`: the host it names, if any, is the default too. */
  repo?: () => string | undefined;
  env?: () => string | undefined;
  /** The one host gh is signed in to, when it is not github.com. */
  detect: () => Promise<string | undefined>;
  now?: () => number;
}

const RECHECK_MS = 5 * 60_000;

export class DefaultHost {
  private detected: string | undefined;
  private at = -Infinity;
  private inflight: Promise<void> | undefined;

  constructor(private readonly deps: DefaultHostDeps) {}

  private fixed(): string | undefined {
    const repo = parseRepoRef(this.deps.repo?.() ?? '');
    return enterpriseHost(this.deps.setting()) ?? enterpriseHost((this.deps.env ?? (() => process.env.GH_HOST))()) ?? (repo?.explicitHost ? enterpriseHost(repo.host) : undefined);
  }

  /** Gh was signed in again or a setting changed, so what detection found is no longer known to be true. */
  reset(): void {
    this.detected = undefined;
    this.at = -Infinity;
  }

  /** What is known now, without waiting. */
  current(): string | undefined {
    return this.fixed() ?? this.detected;
  }

  /** The host after any detection that is due (at most every five minutes); never throws. */
  async resolve(): Promise<string | undefined> {
    const fixed = this.fixed();
    if (fixed) return fixed;
    const now = (this.deps.now ?? Date.now)();
    if (now - this.at >= RECHECK_MS) {
      this.inflight ??= (async () => {
        try {
          this.detected = enterpriseHost(await this.deps.detect());
        } catch {
          // gh is missing or refused: keep what was known.
        } finally {
          this.at = now;
          this.inflight = undefined;
        }
      })();
    }
    await this.inflight;
    return this.detected;
  }
}

/** The one Enterprise host gh is signed in to; `undefined` when gh is not signed in, is signed in to github.com, or to several hosts. */
export async function detectSignedInHost(runner: CommandRunner): Promise<string | undefined> {
  const state = await detectGh(runner);
  if (state.kind !== 'signed-in' || !state.enterprise) return undefined;
  const hosts = (state.hosts ?? [state.host]).map((h) => h.toLowerCase());
  return hosts.length === 1 ? enterpriseHost(state.host) : undefined;
}

/** A runner that can only ask `gh auth status` (what the host detection needs); anything else is refused, whoever calls it. */
export function authStatusOnly(inner: CommandRunner): CommandRunner {
  return {
    run: async (command, args, opts) => {
      const ok = command === 'gh' && args[0] === 'auth' && args[1] === 'status' && args.slice(2).every((a, i, all) => a === '--hostname' || all[i - 1] === '--hostname');
      if (!ok) throw new Error(`refused: host detection only reads 'gh auth status', not '${command} ${args.slice(0, 2).join(' ')}'`);
      return inner.run(command, args, opts);
    },
  };
}
