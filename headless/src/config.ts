// Settings for the headless host: a JSON file and/or environment variables
// that mirror the extension's `jobs.*` keys. Environment wins over the file,
// the file wins over the defaults. No `vscode` anywhere.
//
// File: flat dotted keys exactly as in VS Code settings
//   { "jobs.budget.maxModelRequestsPerRun": 10, "jobs.repo": "org/name" }
// or the same keys nested ({ "jobs": { "budget": { ... } } }).
// Environment: the key upper-cased, dots to underscores, e.g.
//   JOBS_BUDGET_MAXMODELREQUESTSPERRUN=10  JOBS_REPO=org/name
// `jobs.routing.repos` is an array, so its env form is a JSON string.

import * as fs from 'node:fs';
import { atlassianOptionsFrom, type AtlassianConnectOptions } from '../../extension/src/wizard/mcpStages.js';
import { DEFAULT_SUMMARY_MAX_CHARS } from '../../extension/src/models/roles.js';
import { budgetLimitsFrom } from '../../extension/src/live/budgetParams.js';
import type { BudgetLimits } from '../../extension/src/budget/ports.js';
import { ALL_SKIPPED, AUTONOMY_SWITCHES, NONE_SKIPPED, allOn, skipSettingKey, type SkipSettings } from '../../extension/src/autonomy/perGate.js';
import type { RoutingRepo } from '../../extension/src/live/contextParams.js';

export const DEFAULT_CONTEXT_MAX_CHARS = 48000;

export type TransportKind = 'copilot-cli' | 'fake';

export interface HeadlessConfig {
  /** `jobs.budget.*` */
  budget: BudgetLimits;
  /** `jobs.checks.repos` (keyed by repo): the checks the person configured; when a repo has an entry, exactly that runs. */
  checksRepos?: unknown;
  /** `jobs.context.maxChars` (0 = no cap). */
  contextMaxChars: number;
  /** `jobs.repo` */
  repo?: string;
  /** `jobs.github.host` (JOBS_GITHUB_HOST): the Enterprise host a bare owner/name belongs to. */
  githubHost?: string;
  /** `jobs.routing.repos` */
  routingRepos: RoutingRepo[];
  /** `jobs.agentPollIntervalSeconds` */
  agentPollIntervalSeconds?: number;
  /** `jobs.agentMaxWaitMinutes` */
  agentMaxWaitMinutes?: number;
  /** `jobs.models.summarize` / `light` / `development`: a model to ask for by role; unset means models.json, then the built-in default. */
  models: { summarize?: string; light?: string; development?: string; plan?: string };
  /** `jobs.models.summaryMaxChars` (0 turns the inbox summaries off). */
  summaryMaxChars: number;
  /** `jobs.localDecisions.enabled` */
  localDecisions: boolean;
  /** Headless-only keys (`jobs.headless.*`). */
  storagePath: string;
  workspaceRoot: string;
  /** Pin the mode before a run ('dev' | 'po'); unset keeps whatever the store holds. */
  mode?: 'dev' | 'po';
  transport: TransportKind;
  model?: string;
  copilotCommand: string;
  sidecar?: string;
  jiraUrl?: string;
  confluenceUrl?: string;
  /** `jobs.confluence.spaces`: the space keys to look in (empty = every space the token can see). */
  confluenceSpaces?: string[];
  /** Name of the env var holding the Atlassian token. */
  atlassianTokenEnv: string;
  /** `jobs.dev.codeWrittenBy`: only an explicit `coding-agent` opts out of the local developer agent. */
  codeWrittenBy?: string;
  /** `jobs.dev.checkTimeoutSeconds`: how long one post-commit typecheck or test command may run (default 600). */
  checkTimeoutSeconds?: number;
  /** `jobs.git.branchPattern` / `jobs.git.commitMessage`; empty means the defaults. */
  gitBranchPattern?: string;
  gitCommitMessage?: string;
  /** `jobs.git.protectedBranches` (a JSON array): refused on top of develop, master, main and release/*. */
  gitProtectedBranches?: string[];
  /** `jobs.git.prTitle`; empty means `[{TICKET}] - {title}`. */
  gitPrTitle?: string;
  /** `jobs.dev.allowPushAndPrWithoutAsking` (default false): push and open the PR of a verified branch without asking. The host prints the risk warning once per run. */
  allowPushAndPrWithoutAsking: boolean;
  /** Every run in its own git worktree (default true). `jobs.pipeline.worktrees: false` is a headless-only escape hatch that works in the checkout as given. */
  pipelineWorktrees: boolean;
  /** `jobs.pipeline.worktreeRoot`: where the worktrees go (empty: next to the repo). */
  worktreeRoot?: string;
  /** `jobs.pipeline.cleanupWorktrees` (default true): remove a delivered run's worktree once it is pushed and clean. */
  cleanupWorktrees: boolean;
  /** `jobs.autonomous` (default false): no approval prompt for any step (never a merge, never a guard). Decided only inside the approval port; the host prints the warning once per run. */
  autonomous: boolean;
  /** `jobs.autonomous.skip.planning|validation|docs|commitPush|pr|decisions|openOnClick`. The old `jobs.autonomous: true` is the master here: it turns on all SEVEN. `autonomous` is "all seven on". */
  autonomousSkips: SkipSettings;
  /** `jobs.adhoc.autoConfirmTicket` (default false): the ad-hoc ticket match runs without the "Use ABC-123?" question. Opt-in; autonomous mode implies it. */
  adhocAutoConfirmTicket: boolean;
  /** `jobs.jira.transitions`: the Jira transition names per step, for example `{ "start": ["In Progress", "Start Progress"] }`. */
  jiraTransitions: Record<string, string[]>;
  /** `jobs.jira.projectKey` */
  jiraProjectKey?: string;
  /** `jobs.servicenow.*` (JOBS_SERVICENOW_URL, ..._TOKENURL, ..._CLIENTID, ..._SCOPE, ..._TOKENAUTH, ..._USER, ..._AUTHORIZEURL, ..._REDIRECTURI, ..._USERTOKEN). The secret is only JOBS_SERVICENOW_CLIENT_SECRET (or a ready JOBS_SERVICENOW_TOKEN, or your own `login`). */
  servicenow: { url?: string; tokenUrl?: string; clientId?: string; scope?: string; tokenAuth?: string; user?: string; authorizeUrl?: string; redirectUri?: string; userToken?: string; browserLogin?: string };
  /** `jobs.backlog.refineTypes` (a JSON array): the issue types a new backlog ticket must have to raise "New in backlog"; empty means every type. */
  backlogRefineTypes?: string[];
  /** `jobs.headless.exposeHome` (or JOBS_EXPOSE_HOME): the home whose `.copilot/jobs` exposed folder this run loads (its models.json and repos.json pins apply), as the editor does when Expose Mechanism is on. Unset: nothing is loaded. */
  exposeHome?: string;
  /** `jobs.tunables` (a JSON object, key to number): replaces the defaults of the resilience tunables registry for this run, on the TS side and in the sidecar. */
  tunables?: Record<string, number>;
  /** J18: the connector's time limits and package index, from the same `jobs.atlassian.*` keys the editor reads,
   * through the same function (`atlassianOptionsFrom`), so the headless client and the wizard probe share one source. */
  atlassianOptions: AtlassianConnectOptions;
}

type Raw = Record<string, unknown>;

/** Settings whose value IS an object: flattening one would leave the key itself empty. */
const OBJECT_KEYS = new Set(['jobs.jira.transitions', 'jobs.tunables', 'jobs.checks.repos']);

/** `{ "a.b": 1, "a": { "c": 2 } }` becomes `{ "a.b": 1, "a.c": 2 }`. */
export function flatten(input: unknown, prefix = '', out: Raw = {}): Raw {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return out;
  for (const [k, v] of Object.entries(input as Raw)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'object' && v !== null && !Array.isArray(v) && !OBJECT_KEYS.has(key)) flatten(v, key, out);
    else out[key] = v;
  }
  return out;
}

export function envName(key: string): string {
  return key.toUpperCase().replace(/\./g, '_');
}

function asNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function asBool(v: unknown): boolean {
  return v === true || (typeof v === 'string' && ['1', 'true', 'yes', 'on'].includes(v.toLowerCase()));
}

function asNumberMap(v: unknown): Record<string, number> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v)) if (typeof n === 'number' && Number.isFinite(n)) out[k] = n;
  return Object.keys(out).length ? out : undefined;
}

/** An object setting: as written in the file, or a JSON string (the environment, or a file written that way). */
function asObject(v: unknown, what: string): unknown {
  if (typeof v !== 'string' || v.trim() === '') return v && typeof v === 'object' ? v : undefined;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    throw new Error(`${what} must be JSON (an object)`);
  }
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

/** A list of keys: a real array, a JSON array string, or a comma-separated string. */
function asKeyList(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
  if (typeof v !== 'string' || v.trim() === '') return undefined;
  const t = v.trim();
  if (t.startsWith('[')) {
    try {
      return asKeyList(JSON.parse(t));
    } catch {
      /* fall through to the comma list */
    }
  }
  return t.split(',').map((x) => x.trim()).filter(Boolean);
}

function asStrings(v: unknown, what: string): string[] | undefined {
  let value = v;
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error(`${what} must be JSON (an array of strings)`);
    }
  }
  return Array.isArray(value) && value.every((x) => typeof x === 'string') ? (value as string[]) : undefined;
}

/** `jobs.jira.transitions`: `{ start: ["In Progress", "Start Progress"] }`; a name may be a string or a list. A JSON string works in the environment. */
function asTransitions(v: unknown): Record<string, string[]> {
  let value = v;
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error('jobs.jira.transitions must be JSON (an object like {"start": ["In Progress"]})');
    }
  }
  const out: Record<string, string[]> = {};
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [step, names] of Object.entries(value as Record<string, unknown>)) {
      const list = (Array.isArray(names) ? names : [names]).filter((n): n is string => typeof n === 'string' && n.trim() !== '').map((n) => n.trim());
      if (list.length > 0) out[step] = list;
    }
  }
  return out;
}

function asRepos(v: unknown): RoutingRepo[] {
  let value = v;
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error('jobs.routing.repos must be JSON (an array of repos)');
    }
  }
  return Array.isArray(value) ? (value as RoutingRepo[]) : [];
}

export function loadConfig(opts: { file?: string; env?: NodeJS.ProcessEnv; cwd?: string } = {}): HeadlessConfig {
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const filePath = opts.file ?? env.JOBS_CONFIG;
  let fileValues: Raw = {};
  if (filePath) {
    let text: string;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      throw new Error(`cannot read the config file '${filePath}': ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      fileValues = flatten(JSON.parse(text));
    } catch {
      throw new Error(`the config file '${filePath}' is not valid JSON`);
    }
  }
  const get = (key: string): unknown => {
    const fromEnv = env[envName(key)];
    return fromEnv !== undefined && fromEnv !== '' ? fromEnv : fileValues[key];
  };

  const autonomousSkips: SkipSettings = asBool(get('jobs.autonomous')) ? { ...ALL_SKIPPED } : { ...NONE_SKIPPED };
  for (const g of AUTONOMY_SWITCHES) if (asBool(get(skipSettingKey(g)))) autonomousSkips[g] = true;

  const mode = asString(get('jobs.headless.mode'))?.toLowerCase();
  if (mode !== undefined && mode !== 'dev' && mode !== 'po') throw new Error(`jobs.headless.mode must be 'dev' or 'po', not '${mode}'`);
  const transport = (asString(get('jobs.headless.transport')) ?? 'copilot-cli') as TransportKind;
  if (transport !== 'copilot-cli' && transport !== 'fake') throw new Error(`jobs.headless.transport must be 'copilot-cli' or 'fake', not '${transport}'`);

  return {
    budget: budgetLimitsFrom((k) => asNumber(get(`jobs.budget.${k}`))),
    contextMaxChars: Math.max(0, Math.floor(asNumber(get('jobs.context.maxChars')) ?? DEFAULT_CONTEXT_MAX_CHARS)),
    checksRepos: asObject(get('jobs.checks.repos'), 'jobs.checks.repos'),
    repo: asString(get('jobs.repo')),
    githubHost: asString(get('jobs.github.host')),
    routingRepos: asRepos(get('jobs.routing.repos')),
    agentPollIntervalSeconds: asNumber(get('jobs.agentPollIntervalSeconds')),
    agentMaxWaitMinutes: asNumber(get('jobs.agentMaxWaitMinutes')),
    models: { summarize: asString(get('jobs.models.summarize')), light: asString(get('jobs.models.light')), development: asString(get('jobs.models.development')), plan: asString(get('jobs.models.plan')) },
    summaryMaxChars: Math.max(0, Math.floor(asNumber(get('jobs.models.summaryMaxChars')) ?? DEFAULT_SUMMARY_MAX_CHARS)),
    localDecisions: asBool(get('jobs.localDecisions.enabled')),
    storagePath: asString(get('jobs.headless.storagePath')) ?? `${cwd}/.jobs-headless`,
    workspaceRoot: asString(get('jobs.headless.workspaceRoot')) ?? cwd,
    mode: mode as 'dev' | 'po' | undefined,
    transport,
    model: asString(get('jobs.headless.model')),
    copilotCommand: asString(get('jobs.headless.copilotCommand')) ?? 'copilot',
    sidecar: asString(get('jobs.headless.sidecar')),
    jiraUrl: asString(get('jobs.headless.jiraUrl')),
    confluenceUrl: asString(get('jobs.headless.confluenceUrl')),
    confluenceSpaces: asKeyList(get('jobs.confluence.spaces')),
    atlassianTokenEnv: asString(get('jobs.headless.atlassianTokenEnv')) ?? 'JOBS_ATLASSIAN_TOKEN',
    codeWrittenBy: asString(get('jobs.dev.codeWrittenBy')),
    checkTimeoutSeconds: asNumber(get('jobs.dev.checkTimeoutSeconds')),
    gitBranchPattern: asString(get('jobs.git.branchPattern')),
    gitCommitMessage: asString(get('jobs.git.commitMessage')),
    gitProtectedBranches: asStrings(get('jobs.git.protectedBranches'), 'jobs.git.protectedBranches'),
    gitPrTitle: asString(get('jobs.git.prTitle')),
    allowPushAndPrWithoutAsking: asBool(get('jobs.dev.allowPushAndPrWithoutAsking')),
    pipelineWorktrees: get('jobs.pipeline.worktrees') === undefined ? true : asBool(get('jobs.pipeline.worktrees')),
    worktreeRoot: asString(get('jobs.pipeline.worktreeRoot')),
    cleanupWorktrees: get('jobs.pipeline.cleanupWorktrees') === undefined ? true : asBool(get('jobs.pipeline.cleanupWorktrees')),
    autonomous: allOn(autonomousSkips),
    autonomousSkips,
    adhocAutoConfirmTicket: asBool(get('jobs.adhoc.autoConfirmTicket')),
    jiraTransitions: asTransitions(get('jobs.jira.transitions')),
    jiraProjectKey: asString(get('jobs.jira.projectKey')),
    servicenow: {
      url: asString(get('jobs.servicenow.url')),
      tokenUrl: asString(get('jobs.servicenow.tokenUrl')),
      clientId: asString(get('jobs.servicenow.clientId')),
      scope: asString(get('jobs.servicenow.scope')),
      tokenAuth: asString(get('jobs.servicenow.tokenAuth')),
      user: asString(get('jobs.servicenow.user')),
      authorizeUrl: asString(get('jobs.servicenow.authorizeUrl')),
      redirectUri: asString(get('jobs.servicenow.redirectUri')),
      userToken: asString(get('jobs.servicenow.userToken')),
      browserLogin: asString(get('jobs.servicenow.browserLogin')),
    },
    backlogRefineTypes: asStrings(get('jobs.backlog.refineTypes'), 'jobs.backlog.refineTypes'),
    exposeHome: asString(get('jobs.headless.exposeHome')),
    tunables: asNumberMap(asObject(get('jobs.tunables'), 'jobs.tunables')),
    atlassianOptions: atlassianOptionsFrom((key) => (key.endsWith('Seconds') ? asNumber(get(key)) : get(key))),
  };
}
