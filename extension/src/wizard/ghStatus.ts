// The four states of the GitHub CLI, told apart from what `gh auth status`
// really prints: not installed, installed but not signed in, signed in (with
// the account and host), and an error (with the CLI's own words). Newer gh
// writes the status to stdout, older gh to stderr, and a signed-in account on
// a GitHub Enterprise host is listed under its own host name, so both streams
// are read and every host is considered.

import type { CommandRunner } from './ports.js';
import { installCommand, type Platform } from './toolResolver.js';

export type GhState =
  | { kind: 'not-installed'; installCommand: string }
  | { kind: 'not-signed-in'; reason: string; command: string }
  | { kind: 'signed-in'; host: string; account: string; /** True when the account is on a host other than github.com. */ enterprise: boolean; /** Every host gh is signed in to (the chosen one first). */ hosts?: string[] }
  | { kind: 'error'; message: string };

export const GH_LOGIN_COMMAND = 'gh auth login';

interface HostLine {
  host: string;
  account: string;
  ok: boolean;
}

/** Every "Logged in to <host> as|account <name>" / "Failed to log in to ..." line, newest and oldest gh wording. */
export function parseAuthStatus(text: string): { hosts: HostLine[]; invalidToken: boolean } {
  const hosts: HostLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const ok = /Logged in to (\S+) (?:as|account) (\S+)/.exec(raw);
    if (ok) {
      hosts.push({ host: ok[1]!, account: ok[2]!, ok: true });
      continue;
    }
    const bad = /Failed to log in to (\S+) (?:as|account) (\S+)/.exec(raw);
    if (bad) hosts.push({ host: bad[1]!, account: bad[2]!, ok: false });
  }
  return { hosts, invalidToken: /token .*(is invalid|has expired|no longer valid)|re-authenticate|Failed to log in/i.test(text) };
}

const NOT_LOGGED_IN = /not logged in|no accounts?\b|not authenticated|You are not logged|not found among authenticated|gh auth login/i;
const UNSUPPORTED_FLAG = /unknown flag|unknown shorthand|flag provided but not defined/i;

/** The environment variables gh reads a token from before its own sign-in file. */
export const STALE_ENV_TOKENS = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'] as const;

function plainStderr(text: string): string {
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' ');
  return line || 'gh gave no message';
}

function hostsFirst(chosen: string, lines: HostLine[]): string[] {
  return [chosen, ...lines.filter((h) => h.ok && h.host !== chosen).map((h) => h.host)].filter((h, i, a) => a.indexOf(h) === i);
}

export async function detectGh(runner: CommandRunner, platform?: Platform): Promise<GhState> {
  const install = installCommand('gh', platform);
  if (runner.resolve) {
    const found = await runner.resolve('gh');
    if (!found.path) return { kind: 'not-installed', installCommand: install };
  }

  let result = await runner.run('gh', ['auth', 'status', '--hostname', 'github.com']);
  if (result.code === 127 && !/not logged|gh auth/i.test(result.stderr)) return { kind: 'not-installed', installCommand: install };
  if (result.code !== 0 && UNSUPPORTED_FLAG.test(`${result.stdout}\n${result.stderr}`)) {
    result = await runner.run('gh', ['auth', 'status']);
  }
  const combined = `${result.stdout}\n${result.stderr}`;
  const parsed = parseAuthStatus(combined);
  const good = parsed.hosts.find((h) => h.ok && h.host === 'github.com') ?? (result.code === 0 ? parsed.hosts.find((h) => h.ok) : undefined);
  if (good) return { kind: 'signed-in', host: good.host, account: good.account, enterprise: good.host !== 'github.com', hosts: hostsFirst(good.host, parsed.hosts) };
  if (result.code === 0) {
    // Exit 0 without a recognisable line: signed in, wording not understood.
    return { kind: 'signed-in', host: 'github.com', account: 'an account', enterprise: false };
  }

  // Not signed in to github.com. A GitHub Enterprise sign-in lists under its own host: look at every host.
  const all = await runner.run('gh', ['auth', 'status']);
  const allParsed = parseAuthStatus(`${all.stdout}\n${all.stderr}`);
  const other = allParsed.hosts.find((h) => h.ok);
  if (other) return { kind: 'signed-in', host: other.host, account: other.account, enterprise: other.host !== 'github.com', hosts: hostsFirst(other.host, allParsed.hosts) };

  if (parsed.invalidToken || allParsed.invalidToken) {
    // Gh prefers a token in the environment, and VS Code keeps the
    // environment it started with. When an old one is there, check gh's own sign-in without it.
    const stale = STALE_ENV_TOKENS.filter((k) => process.env[k]);
    if (stale.length) {
      const clean = await runner.run('gh', ['auth', 'status'], { env: Object.fromEntries(stale.map((k) => [k, ''])) });
      const cleanParsed = parseAuthStatus(`${clean.stdout}\n${clean.stderr}`);
      const fresh = cleanParsed.hosts.find((h) => h.ok);
      if (fresh) return { kind: 'not-signed-in', reason: `gh is signed in to ${fresh.host} as ${fresh.account}, but VS Code still has an old token in ${stale.join(', ')} (from when it started), which gh uses first`, command: 'Developer: Reload Window (or remove the variable from your shell profile, then reload)' };
    }
    return { kind: 'not-signed-in', reason: 'the saved GitHub sign-in is no longer valid', command: GH_LOGIN_COMMAND };
  }
  if (NOT_LOGGED_IN.test(combined) || NOT_LOGGED_IN.test(`${all.stdout}\n${all.stderr}`)) {
    return { kind: 'not-signed-in', reason: 'gh is installed but not signed in to GitHub', command: GH_LOGIN_COMMAND };
  }
  return { kind: 'error', message: plainStderr(result.stderr || result.stdout) };
}

/** One plain sentence for a state, used by the proof and the wizard. */
export function describeGh(state: GhState): string {
  switch (state.kind) {
    case 'not-installed':
      return `gh is not installed. Install it: ${state.installCommand}`;
    case 'not-signed-in':
      return `not signed in: ${state.reason}. Run: ${state.command}`;
    case 'signed-in':
      return `signed in to ${state.host} as ${state.account}`;
    case 'error':
      return `gh could not check the sign-in: ${state.message}`;
  }
}
