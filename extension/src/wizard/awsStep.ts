// The wizard's AWS step (optional, like the Budget portal step: it ASKS first, "Do you use AWS from your work here?"). `vscode`-free.
// "Yes" looks for the AWS CLI (version 2) and its profiles (`aws configure list-profiles`), lets the person pick a profile and a region, proves
// (proposed from the profile name), its region and a Prod box (proposed when the name says prod and not non-prod); Connect proves every included
// one; the person picks the default; it saves `jobs.aws.profiles` and `jobs.aws.defaultProfile`. Without profiles: one profile and region as before.

import type { AwsDetect, AwsIdentity } from '../aws/cli.js';
import { AWS_DEFAULT_PROFILE_SETTING, AWS_PROFILES_SETTING, awsEnvsFrom, defaultAwsEnv, envNameFromProfile, guessAwsProd, validateAwsEnvName, type AwsProfileEntry } from '../aws/profiles.js';
import { validateAwsRegion } from '../aws/readOnly.js';
import type { SettingState } from './settingsModel.js';

/** The settings the step writes, and the Setup agent may write (lmtools/setupTools.ts reads this list). `jobs.aws.cliPath` is not here: which
 * program J.O.B.S runs stays the person's own choice in Settings. */
export const AWS_SETTINGS = ['jobs.aws.enabled', AWS_PROFILES_SETTING, AWS_DEFAULT_PROFILE_SETTING, 'jobs.aws.profile', 'jobs.aws.region'] as const;

export const AWS_ENABLED_SETTING = 'jobs.aws.enabled';
export const AWS_PROFILE_SETTING = 'jobs.aws.profile';
export const AWS_REGION_SETTING = 'jobs.aws.region';

export const AWS_QUESTION = 'Do you use AWS from your work here?';

/** What the person answered: not yet, yes (set it up), or no AWS. */
export type AwsChoice = 'ask' | 'yes' | 'no';

/** What the step needs of the host (wizardPanel.ts gives the AWS CLI's; a test passes a fake). */
export interface AwsWizardPort {
  /** Is the AWS CLI v2 there, and which profiles does it know (names only)? */
  detect(): Promise<AwsDetect>;
  /** `aws sts get-caller-identity --profile <profile> [--region <region>]`; empty strings: the CLI's defaults. */
  whoAmI(profile: string, region: string): Promise<AwsIdentity>;
}

/** The AWS step's state, as the page shows it. */
export interface AwsStepState {
  choice: AwsChoice;
  /** The last look for the CLI; absent until the step looked. */
  detected?: AwsDetect;
  /** The last proof of the profile. */
  test?: { ok: boolean; text: string };
  /** The last proof failed because the SSO sign-in expired: the step offers `aws sso login` in a terminal. */
  ssoExpired?: boolean;
  /** The profile whose SSO sign-in expired (the sign-in button signs in that one). */
  ssoProfile?: string;
  /** One row per profile found: include it, as which environment, region, prod. */
  rows?: AwsProfileRow[];
  /** The environment a call uses when it names none. */
  defaultEnv?: string;
  /** The last proof of each profile, with the region it ran in. */
  proofs?: Record<string, { ok: boolean; text: string; region: string }>;
}

/** One profile on the AWS step: whether J.O.B.S may use it, and as which environment. */
export interface AwsProfileRow {
  profile: string;
  use: boolean;
  env: string;
  region: string;
  prod: boolean;
  /** The account id the profile must sign in to, kept from `jobs.aws.profiles` (set there, not on the page). Absent: any account. */
  account?: string;
}

/** The page's field names of a row: `awsRow.<index>.<use|env|region|prod>`. */
export const AWS_ROW_FIELD = /^awsRow\.(\d{1,3})\.(use|env|region|prod)$/;
export const awsRowField = (i: number, f: 'use' | 'env' | 'region' | 'prod'): string => `awsRow.${i}.${f}`;
export const AWS_DEFAULT_FIELD = 'awsDefault';

/**
 * The rows for the profiles found: a profile already in `jobs.aws.profiles` keeps its environment, region and prod (and is included); the others
 * are proposed (the environment named after the profile, prod when the name says prod and not non-prod), included when nothing is saved yet and
 * there are at most four profiles. The older single profile keeps its region.
 */
export function awsRowsFor(profiles: readonly string[], saved: { profiles?: unknown; profile?: unknown; region?: unknown }): AwsProfileRow[] {
  const mapped = awsEnvsFrom({ profiles: saved.profiles }).filter((e) => e.profile);
  const legacyProfile = typeof saved.profile === 'string' ? saved.profile.trim() : '';
  const legacyRegion = typeof saved.region === 'string' ? saved.region.trim() : '';
  const fresh = mapped.length === 0 && !legacyProfile;
  return profiles.map((profile) => {
    const env = mapped.find((e) => e.profile === profile);
    if (env) return { profile, use: true, env: env.name, region: env.region ?? '', prod: env.prod, ...(env.account ? { account: env.account } : {}) };
    const legacy = !!legacyProfile && profile === legacyProfile && mapped.length === 0;
    return { profile, use: legacy || (fresh && profiles.length <= 4), env: envNameFromProfile(profile), region: legacy ? legacyRegion : '', prod: guessAwsProd(profile) };
  });
}

/** What is wrong with the rows, by field name (`awsRows` when none is included). Empty: they can be saved. */
export function awsRowErrors(rows: readonly AwsProfileRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  const seen = new Map<string, number>();
  rows.forEach((r, i) => {
    if (!r.use) return;
    const env = r.env.trim();
    const bad = validateAwsEnvName(env);
    if (bad) out[awsRowField(i, 'env')] = bad;
    else if (seen.has(env.toLowerCase())) out[awsRowField(i, 'env')] = `${env} is used for ${rows[seen.get(env.toLowerCase())!]!.profile} already: give each environment its own name.`;
    else seen.set(env.toLowerCase(), i);
    const badRegion = validateAwsRegion(r.region);
    if (badRegion) out[awsRowField(i, 'region')] = badRegion;
  });
  if (!rows.some((r) => r.use)) out.awsRows = 'Include at least one profile, or press I don\'t use AWS.';
  return out;
}

/** The `jobs.aws.profiles` value of the included rows. */
export function awsMappingFrom(rows: readonly AwsProfileRow[]): Record<string, AwsProfileEntry> {
  const out: Record<string, AwsProfileEntry> = {};
  for (const r of rows) if (r.use) out[r.env.trim()] = { profile: r.profile, ...(r.region.trim() ? { region: r.region.trim() } : {}), ...(r.prod ? { prod: true } : {}), ...(r.account ? { account: r.account } : {}) };
  return out;
}

/** The default environment to propose: the one chosen (or saved) when it is included, else the first included non-prod one, else the first. */
export function proposedDefaultEnv(rows: readonly AwsProfileRow[], chosen?: string): string {
  const envs = rows.filter((r) => r.use).map((r) => ({ name: r.env.trim(), prod: r.prod }));
  return defaultAwsEnv(envs, chosen)?.name ?? '';
}

/** The environments saved now, in words (the guideline and Verify), or undefined when `jobs.aws.profiles` is empty. */
export function savedAwsEnvsText(profiles: unknown, defaultName: unknown): string | undefined {
  // Only the entries of jobs.aws.profiles (the fallback environment of the older settings has no profile here).
  const envs = awsEnvsFrom({ profiles }).filter((e) => e.profile);
  if (envs.length === 0) return undefined;
  const def = defaultAwsEnv(envs, typeof defaultName === 'string' ? defaultName : undefined)?.name;
  return envs.map((e) => `${e.name} (profile ${e.profile}${e.region ? `, region ${e.region}` : ''}${e.account ? `, account ${e.account}` : ''}${e.prod ? ', prod' : ''}${e.name === def ? ', default' : ''})`).join('; ');
}

/** The choice a person made before, from the settings: `enabled` set to false means no, true means yes, else (the default, unset) the step asks. */
export function awsChoiceFrom(enabled: SettingState): AwsChoice {
  if (enabled.value === true) return 'yes';
  return enabled.userSet && enabled.value === false ? 'no' : 'ask';
}

/** The profile to propose: the one typed or saved, else `default` when the CLI knows it, else its first profile, else none. */
export function proposedProfile(current: string, profiles: readonly string[]): string {
  if (current.trim()) return current.trim();
  if (profiles.includes('default')) return 'default';
  return profiles[0] ?? '';
}
