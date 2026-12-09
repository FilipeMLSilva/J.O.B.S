// The AWS environments J.O.B.S may use, each a name (like non-prod or prod) mapped to an AWS CLI
// profile, an optional region and whether it is production. `jobs.aws.profiles` holds the mapping and `jobs.aws.defaultProfile` names the one a call
// uses when it names none. The older `jobs.aws.profile` / `jobs.aws.region` still work: while `jobs.aws.profiles` is empty they are read as one
// environment named `default`. A change to an environment marked `prod` always goes to the person (lmtools/awsTools.ts). Pure; `vscode`-free.
// An environment may name the AWS account its profile must sign in to (`account`, 12 digits): the tools then refuse to run there when the profile
// signs in to another account (lmtools/awsTools.ts), and the setup's AWS check flags it.

import { validateAwsProfile, validateAwsRegion } from './readOnly.js';

export const AWS_PROFILES_SETTING = 'jobs.aws.profiles';
export const AWS_DEFAULT_PROFILE_SETTING = 'jobs.aws.defaultProfile';
/** The name of the one environment read from the older `jobs.aws.profile` / `jobs.aws.region`. */
export const LEGACY_ENV_NAME = 'default';

/** One entry of `jobs.aws.profiles`, as saved. */
export interface AwsProfileEntry {
  profile: string;
  region?: string;
  prod?: boolean;
  /** The AWS account id (12 digits) the profile must sign in to. Absent: any account. */
  account?: string;
}

/** One environment J.O.B.S may use. `profile` undefined: the CLI's default credentials (only the legacy fallback). */
export interface AwsEnv {
  name: string;
  profile?: string;
  region?: string;
  prod: boolean;
  /** The account id the profile must sign in to (`account` of `jobs.aws.profiles`). Absent: any account. */
  account?: string;
  /** The saved `account` is not an account id: why. The tools refuse to run in this environment until it is fixed. */
  accountProblem?: string;
}

const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ENTRY_FIELDS = new Set(['profile', 'region', 'prod', 'account']);
const ACCOUNT_ID = /^\d{12}$/;

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** An environment name: letters, digits and . _ -, like non-prod. Undefined when it is fine. */
export function validateAwsEnvName(name: string): string | undefined {
  return ENV_NAME.test(name.trim()) ? undefined : 'An environment name is letters, digits and . _ - (at most 64), like non-prod or prod.';
}

/** An AWS account id: exactly 12 digits, written as text (a number would lose its leading zeros). Undefined when it is fine. */
export function validateAwsAccount(account: unknown): string | undefined {
  if (typeof account !== 'string') return '"account" is the AWS account id as text in quotes, like "123456789012".';
  return ACCOUNT_ID.test(account.trim()) ? undefined : `"account" is the 12-digit AWS account id, like "123456789012" (not ${JSON.stringify(account.slice(0, 40))}).`;
}

/** Why a `jobs.aws.profiles` value cannot be saved, or undefined when it can. Unknown fields are refused. */
export function validateAwsProfiles(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 'jobs.aws.profiles is an object: an environment name mapped to { "profile": "...", "region": "...", "prod": true, "account": "123456789012" }.';
  for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
    const badName = validateAwsEnvName(name);
    if (badName) return `"${name.slice(0, 40)}": ${badName}`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return `${name}: needs an object like { "profile": "my-profile" }.`;
    const e = entry as Record<string, unknown>;
    const unknown = Object.keys(e).find((k) => !ENTRY_FIELDS.has(k));
    if (unknown) return `${name}: "${unknown.slice(0, 40)}" is not a field (the fields are profile, region, prod and account).`;
    if (typeof e.profile !== 'string' || !e.profile.trim()) return `${name}: needs "profile", the AWS CLI profile (one of aws configure list-profiles).`;
    const badProfile = validateAwsProfile(e.profile);
    if (badProfile) return `${name}: ${badProfile}`;
    if (e.region !== undefined && (typeof e.region !== 'string' || validateAwsRegion(e.region))) return `${name}: A region looks like eu-west-1 or us-east-1.`;
    if (e.prod !== undefined && typeof e.prod !== 'boolean') return `${name}: "prod" is true or false.`;
    const badAccount = e.account === undefined ? undefined : validateAwsAccount(e.account);
    if (badAccount) return `${name}: ${badAccount}`;
  }
  return undefined;
}

/**
 * The environments of the settings: the valid entries of `jobs.aws.profiles`, in their order (an invalid entry is left out), or, while it has
 * none, the older `jobs.aws.profile` / `jobs.aws.region` as one environment named `default`. An entry whose only fault is its `account` is kept
 * with `accountProblem` (so the tools refuse it with the reason, rather than running unchecked or saying it does not exist).
 */
export function awsEnvsFrom(s: { profiles?: unknown; profile?: unknown; region?: unknown }): AwsEnv[] {
  const out: AwsEnv[] = [];
  if (s.profiles && typeof s.profiles === 'object' && !Array.isArray(s.profiles)) {
    for (const [name, entry] of Object.entries(s.profiles as Record<string, unknown>)) {
      if (validateAwsEnvName(name) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const { account, ...rest } = entry as Record<string, unknown>;
      if (validateAwsProfiles({ [name]: rest })) continue;
      const e = rest as unknown as AwsProfileEntry;
      const region = text(e.region);
      const badAccount = account === undefined ? undefined : validateAwsAccount(account);
      const expected = typeof account === 'string' && !badAccount ? { account: account.trim() } : {};
      out.push({ name, profile: e.profile.trim(), ...(region ? { region } : {}), prod: e.prod === true, ...expected, ...(badAccount ? { accountProblem: `${name}: ${badAccount} Fix it in jobs.aws.profiles.` } : {}) });
    }
  }
  if (out.length > 0) return out;
  const profile = text(s.profile);
  const region = text(s.region);
  return [{ name: LEGACY_ENV_NAME, ...(profile && !validateAwsProfile(profile) ? { profile } : {}), ...(region && !validateAwsRegion(region) ? { region } : {}), prod: false }];
}

/** The environment a call uses when it names none: `jobs.aws.defaultProfile` when it is one of them, else the first non-prod, else the first. */
export function defaultAwsEnv(envs: readonly AwsEnv[], named?: string): AwsEnv | undefined {
  const n = named?.trim();
  return (n ? envs.find((e) => e.name === n) : undefined) ?? envs.find((e) => !e.prod) ?? envs[0];
}

/** The environment a call names (case-insensitive), or the default; an unknown name is said back with the ones there are. */
export function pickAwsEnv(envs: readonly AwsEnv[], defaultName: string | undefined, name?: string): { ok: true; env: AwsEnv } | { ok: false; message: string } {
  const n = name?.trim();
  if (!n) {
    const d = defaultAwsEnv(envs, defaultName);
    return d ? { ok: true, env: d } : { ok: false, message: 'No AWS environment is configured (jobs.aws.profiles).' };
  }
  const hit = envs.find((e) => e.name === n) ?? envs.find((e) => e.name.toLowerCase() === n.toLowerCase());
  if (hit) return { ok: true, env: hit };
  return { ok: false, message: `No AWS environment "${n.slice(0, 64)}" is configured. The environments are: ${envs.map((e) => e.name).join(', ') || '(none)'} (jobs.aws.profiles).` };
}

/** "prod (profile acme-prod, region eu-central-1, prod)": an environment in words, for a card, a trace or a note. */
export function awsEnvWhere(env: AwsEnv, region?: string): string {
  const r = region ?? env.region;
  return `environment ${env.name}, profile ${env.profile ?? '(default credentials)'}${r ? `, region ${r}` : ''}${env.prod ? ', PROD' : ''}`;
}

/**
 * Is the account a profile signed in to the one its environment expects? Undefined when it is (or none is expected); else one plain sentence
 * naming both account ids and the setting to fix. An `account` that is not an id is said too.
 */
export function awsAccountMismatch(env: AwsEnv, signedIn: string | undefined): string | undefined {
  if (env.accountProblem) return env.accountProblem;
  if (!env.account || signedIn === undefined || signedIn === env.account) return undefined;
  return `environment ${env.name} (profile ${env.profile ?? '(default credentials)'}) is signed in to AWS account ${signedIn}, but jobs.aws.profiles expects account ${env.account} for ${env.name}. Point the profile at account ${env.account} (aws configure / aws sso login), or fix "account" of ${env.name} in jobs.aws.profiles.`;
}

/** The Prod checkbox's first guess from a profile name: it says prod, and not non-prod (non, unp, nonprod). */
export function guessAwsProd(profile: string): boolean {
  const p = profile.toLowerCase();
  return p.includes('prod') && !/non|unp|nprod/.test(p);
}

/** An environment name proposed from a profile name (the characters an environment name may have). */
export function envNameFromProfile(profile: string): string {
  const n = profile.trim().replace(/[^A-Za-z0-9_.-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
  return n || 'default';
}

/** `jobs.aws.profiles` in words, one environment per line: what a card shows before it is saved. */
export function describeAwsProfiles(value: unknown): string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, AwsProfileEntry>).map(([name, e]) => `${name}: profile ${e?.profile ?? '?'}${e?.region ? `, region ${e.region}` : ''}${e?.account ? `, account ${e.account}` : ''}${e?.prod === true ? ', PROD (every change goes to you)' : ''}`);
}
