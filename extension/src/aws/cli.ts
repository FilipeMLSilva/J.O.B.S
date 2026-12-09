// J.O.B.S's AWS connector: the person's installed AWS CLI v2, driven like gh and git (no shell, no secret on the command line, the
// person's own profile or SSO sign-in). `vscode`-free: the process is behind `AwsExec`, so every rule here is unit-tested with a fake.
//
// Every chat read goes through `checkAwsCommand` (readOnly.ts) here, whoever calls: the allow-list is not only the tool's (a change, `write`,
// goes through `checkAwsWrite` (writeCheck.ts) here, and only J.O.B.S Dev's Planner-checked jobs_awsWrite tool calls it). Each run has a time
// limit and a size cap, reads JSON (`--output json`), never pages (`--no-cli-pager`, AWS_PAGER empty, no auto-prompt), and its output is
// cleaned of anything that looks like a credential before anyone sees it. The CLI's own credential chain does the signing: J.O.B.S never reads
// or passes a key.

import { checkAwsCommand, classifyAwsError, redactAwsSecrets, ssoLoginCommand, type AwsFailureKind } from './readOnly.js';
import { checkAwsWrite, type AwsWriteRoots } from './writeCheck.js';
import { awsEnvsFrom, defaultAwsEnv, pickAwsEnv, type AwsEnv } from './profiles.js';

export interface AwsExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The time limit passed and the process was stopped. */
  timedOut?: boolean;
  /** The program is not there. */
  notFound?: boolean;
  /** It printed more than the cap. */
  overflow?: boolean;
}

/** Runs one program to completion, without a shell. */
export type AwsExec = (file: string, args: readonly string[], opts: { timeoutMs: number; maxBytes: number; env: Record<string, string>; cwd?: string }) => Promise<AwsExecResult>;

export interface AwsCliOptions {
  exec: AwsExec;
  /** `jobs.aws.cliPath`: `aws` (found on PATH or in the usual install folders) or an absolute path. */
  cliPath?: string;
  /** `jobs.aws.profile`; empty: the CLI's default credentials. */
  profile?: string;
  /** `jobs.aws.region`; empty: the profile's own region. */
  region?: string;
  /** The environments of `jobs.aws.profiles` (profiles.ts `awsEnvsFrom`). Absent: `profile` and `region` as one environment named default. */
  envs?: readonly AwsEnv[];
  /** `jobs.aws.defaultProfile`, the environment a call uses when it names none. */
  defaultEnv?: string;
  /** Finds the program; undefined when it is not installed. Absent: the name is run as it is. */
  resolve?: (name: string) => Promise<string | undefined>;
  timeoutMs?: number;
  maxBytes?: number;
}

export type AwsOutcome = { ok: true; text: string; json: unknown } | { ok: false; kind: AwsFailureKind; message: string };

export interface AwsIdentity {
  ok: boolean;
  /** One sentence for the page or the chat: who the CLI is signed in as, or why not. */
  text: string;
  account?: string;
  arn?: string;
  kind?: AwsFailureKind;
}

export interface AwsDetect {
  installed: boolean;
  /** `aws-cli/2.17.0`, when installed. */
  version?: string;
  /** The profiles `aws configure list-profiles` lists (names only). */
  profiles: string[];
  /** Why it cannot be used, when installed but not usable (version 1, a broken install). */
  problem?: string;
}

export const AWS_INSTALL_URL = 'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html';
export const DEFAULT_AWS_TIMEOUT_MS = 60_000;
/** The most a command may print before it is stopped: a chat sees far less (each tool caps its answer). */
export const DEFAULT_AWS_MAX_BYTES = 4 * 1024 * 1024;

/** The CLI's environment on top of the person's: never a pager, never the interactive prompt. Credentials stay where the CLI finds them. */
const QUIET_ENV: Record<string, string> = { AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' };

/** Who one environment's profile is signed in as. */
export type AwsEnvIdentity = AwsIdentity & { env: AwsEnv };

export class AwsCli {
  private readonly all: readonly AwsEnv[];

  constructor(private readonly o: AwsCliOptions) {
    this.all = o.envs && o.envs.length > 0 ? o.envs : awsEnvsFrom({ profile: o.profile, region: o.region });
  }

  /** Every configured environment, in the order of the settings. */
  get envs(): readonly AwsEnv[] {
    return this.all;
  }

  /** The environment a call uses when it names none. */
  get defaultEnv(): string | undefined {
    return defaultAwsEnv(this.all, this.o.defaultEnv)?.name;
  }

  /** The environment a call names (or the default); an unknown name is said back. */
  env(name?: string): { ok: true; env: AwsEnv } | { ok: false; message: string } {
    return pickAwsEnv(this.all, this.o.defaultEnv, name);
  }

  /** The default environment's profile. */
  get profile(): string | undefined {
    const e = this.env();
    return e.ok ? e.env.profile : undefined;
  }

  /** The default environment's region. */
  get region(): string | undefined {
    const e = this.env();
    return e.ok ? e.env.region : undefined;
  }

  private async program(): Promise<string | undefined> {
    const name = this.o.cliPath?.trim() || 'aws';
    if (!this.o.resolve) return name;
    return this.o.resolve(name);
  }

  private async exec(args: readonly string[], timeoutMs = this.o.timeoutMs ?? DEFAULT_AWS_TIMEOUT_MS, cwd?: string): Promise<AwsExecResult> {
    const file = await this.program();
    if (!file) return { code: 127, stdout: '', stderr: 'aws is not installed', notFound: true };
    return this.o.exec(file, args, { timeoutMs, maxBytes: this.o.maxBytes ?? DEFAULT_AWS_MAX_BYTES, env: QUIET_ENV, ...(cwd ? { cwd } : {}) });
  }

  /** Is the CLI there (version 2), and which profiles does it know? Reads names only: `configure list-profiles` prints no secret. */
  async detect(): Promise<AwsDetect> {
    const v = await this.exec(['--version'], 15_000);
    if (v.notFound || v.code === 127) return { installed: false, profiles: [] };
    const version = /aws-cli\/(\d+)\.[\d.]+/.exec(`${v.stdout} ${v.stderr}`);
    if (v.code !== 0 || !version) return { installed: true, profiles: [], problem: `The AWS CLI did not say its version: ${firstLine(v.stderr || v.stdout) || `exit code ${v.code}`}` };
    const out: AwsDetect = { installed: true, version: version[0], profiles: [] };
    if (version[1] !== '2') return { ...out, problem: `This is the AWS CLI version ${version[1]}; J.O.B.S needs version 2.` };
    const p = await this.exec(['configure', 'list-profiles'], 15_000);
    if (p.code === 0) out.profiles = [...new Set(p.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,127}$/.test(l)))];
    return out;
  }

  /** `sts get-caller-identity` with `profile` and `region` (the saved ones by default). Its answer is an account and an ARN: no secret. */
  async whoAmI(profile: string | undefined = this.profile, region: string | undefined = this.region): Promise<AwsIdentity> {
    const r = await this.runChecked(['sts', 'get-caller-identity'], profile, region);
    if (!r.ok) return { ok: false, text: r.message, kind: r.kind };
    const j = (r.json ?? {}) as { Account?: unknown; Arn?: unknown };
    const account = typeof j.Account === 'string' ? j.Account : undefined;
    const arn = typeof j.Arn === 'string' ? j.Arn : undefined;
    if (!account || !arn) return { ok: false, text: 'AWS answered, but without an account and an identity.', kind: 'error' };
    return { ok: true, account, arn, text: `Signed in to AWS account ${account} as ${arn}${profile ? ` (profile ${profile}` : ' (default credentials'}${region ? `, region ${region})` : ')'}.` };
  }

  /** Who one environment (by name; none: the default) is signed in as. An unknown name is refused without running anything. */
  async whoAmIEnv(name?: string): Promise<AwsIdentity & { env?: AwsEnv }> {
    const e = this.env(name);
    if (!e.ok) return { ok: false, text: e.message, kind: 'refused' };
    return { ...(await this.whoAmI(e.env.profile, e.env.region)), env: e.env };
  }

  /** Who every configured environment is signed in as, together. */
  whoAmIAll(): Promise<AwsEnvIdentity[]> {
    return Promise.all(this.all.map(async (env) => ({ ...(await this.whoAmI(env.profile, env.region)), env })));
  }

  /** One read, after the allow-list, in the environment named (none: the default). `region` overrides the environment's for this call only. */
  run(args: readonly unknown[], opts: { region?: string; env?: string } = {}): Promise<AwsOutcome> {
    const e = this.env(opts.env);
    if (!e.ok) return Promise.resolve({ ok: false, kind: 'refused', message: `Refused: ${e.message}` });
    return this.runChecked(args, e.env.profile, opts.region?.trim() || e.env.region);
  }

  /**
   * One CHANGE, after the hard write check (writeCheck.ts) and only after the Planner check (or the person) let it through: the caller
   * (lmtools/awsTools.ts jobs_awsWrite) owns that gate. It runs in the first root, so a relative local path lands inside the workspace.
   */
  write(args: readonly unknown[], opts: { region?: string; env?: string } & AwsWriteRoots): Promise<AwsOutcome> {
    const check = checkAwsWrite(args, opts);
    if (!check.ok) return Promise.resolve({ ok: false, kind: 'refused', message: `Refused: ${check.reason}` });
    const e = this.env(opts.env);
    if (!e.ok) return Promise.resolve({ ok: false, kind: 'refused', message: `Refused: ${e.message}` });
    return this.execChecked(check, e.env.profile, opts.region?.trim() || e.env.region, opts.roots[0]);
  }

  private async runChecked(args: readonly unknown[], profile: string | undefined, region: string | undefined): Promise<AwsOutcome> {
    const check = checkAwsCommand(args);
    if (!check.ok) return { ok: false, kind: 'refused', message: `Refused: ${check.reason}` };
    return this.execChecked(check, profile, region);
  }

  private async execChecked(check: { service: string; operation: string; args: readonly string[] }, profile: string | undefined, region: string | undefined, cwd?: string): Promise<AwsOutcome> {
    const full = [...check.args, '--output', 'json', '--no-cli-pager', ...(profile ? ['--profile', profile] : []), ...(region ? ['--region', region] : [])];
    const r = await this.exec(full, undefined, cwd);
    if (r.notFound || r.code === 127) return { ok: false, kind: 'not-installed', message: `The AWS CLI is not installed (or not found). Install version 2: ${AWS_INSTALL_URL}` };
    if (r.timedOut) return { ok: false, kind: 'timeout', message: `aws ${check.service} ${check.operation} did not finish in time and was stopped. Narrow it (a --query, fewer items, a shorter time range).` };
    if (r.overflow) return { ok: false, kind: 'too-large', message: `aws ${check.service} ${check.operation} printed more than J.O.B.S reads. Narrow it with --query or --max-items.` };
    if (r.code !== 0) return { ok: false, ...this.failure(r.stderr || r.stdout, profile) };
    const text = redactAwsSecrets(r.stdout.trim());
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { ok: true, text, json };
  }

  private failure(stderr: string, profile: string | undefined): { kind: AwsFailureKind; message: string } {
    const kind = classifyAwsError(stderr);
    const said = redactAwsSecrets(firstLine(stderr)).slice(0, 400);
    switch (kind) {
      case 'sso-expired':
        return { kind, message: `The AWS sign-in (SSO)${profile ? ` of profile ${profile}` : ''} has expired. The person signs in again in a terminal: ${ssoLoginCommand(profile)}` };
      case 'no-profile':
        return { kind, message: `The AWS profile ${profile ?? '(default)'} is not configured on this machine. Pick another in the J.O.B.S setup (AWS step) or Settings (jobs.aws.profiles).` };
      case 'no-credentials':
        return { kind, message: `The AWS CLI found no credentials${profile ? ` for profile ${profile}` : ''}. The person signs in in a terminal (${ssoLoginCommand(profile)}, or aws configure sso).` };
      case 'denied':
        return { kind, message: `AWS refused it: ${said}` };
      default:
        return { kind, message: `The AWS CLI failed: ${said || 'no error text'}` };
    }
  }
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
}
