// The AI-driven setup, after the Copilot probe. INSPECTION is deterministic (setupInspect.ts finds the facts: `gh` hosts and
// sign-in, git remotes, the Jira address and whether it answers, ticket keys in branches); this file turns the facts into ONE proposed
// configuration: the repository, the GitHub host, the Jira address and project, the acceptance criteria field and ignore suggestions.
//
// The model only PICKS between candidates the inspection found and PHRASES the summary (`setup-propose`, the light role). It is asked only
// when a choice is genuinely undecided, it can only name a candidate by its number (never supply a value), and when it cannot answer the
// deterministic pick stands and the fallback is reported. Nothing here applies anything: `planWrites` lists what a single confirm would
// write, and the wizard asks once (memory rule: an installer adopts config, it does not ask for it). Pure and `vscode`-free.

import { ghRepoArg, parseRepoRef, type RepoRef } from '../repoRef.js';
import { IGNORE_SUGGESTIONS } from '../queue/states.js';
import { extractJsonObject } from './jsonExtract.js';
import { lookupRepoChecks, normalizeChecksConfig, toChecksConfig, type DetectedChecks, type RepoChecksConfig } from '../devagent/pipeline/checkTools.js';

export type ChoiceId = 'repo' | 'githubHost' | 'jiraUrl' | 'jiraProject' | 'acceptanceField';

export interface Candidate {
  value: string;
  /** Where it was found, in a few plain words ("the origin remote of orders-api"). */
  reason: string;
}

export type PickedBy = 'setting' | 'only-option' | 'rule' | 'model' | 'none';

export interface Choice {
  id: ChoiceId;
  label: string;
  candidates: Candidate[];
  /** Index into `candidates`; -1 when nothing was found. */
  picked: number;
  by: PickedBy;
  /** False when several candidates remain and no rule separates them: the model may pick, else the first stands. */
  decisive: boolean;
}

export interface IgnoreSuggestion {
  list: 'prs';
  label: string;
  pattern: string;
  /** What was seen that makes this suggestion relevant. */
  evidence: string;
}

export interface Note {
  tone: 'ok' | 'warn' | 'info';
  text: string;
}

/** M-7: what setup found in one repository's own files, and the per-repo lint and test commands it proposes to save. */
export interface RepoChecksProposal {
  /** The key it is saved under in `jobs.checks.repos`: the origin repository (`owner/name`), else the folder name. */
  repoKey: string;
  folder: string;
  detected: DetectedChecks;
  /** What would be saved (policy-checked). */
  config: RepoChecksConfig;
  /** Detected commands the check-command policy refuses, left out of `config`. */
  refused: { command: string; why: string }[];
  /** The setting already has an entry for this repo: it is the person's, and is never overwritten. */
  existing: boolean;
  /** For an existing entry, that entry with the test map added to its suites (their commands untouched); absent when nothing is new. */
  mapped?: RepoChecksConfig;
  /** What `mapped` adds that the entry did not run at all (a kind of suite, the lint), in words. */
  completed?: string[];
}

/**
 * The person's own suites keep their commands and build steps;
 * each gains what setup found for a detected suite of the same kind (and framework, when there are several): its framework, where and how
 * its specs are written, examples, BDD layer, and whether it needs a device. Undefined when every suite already has its map.
 */
export function mapIntoExisting(existing: RepoChecksConfig, detected: RepoChecksConfig): RepoChecksConfig | undefined {
  let changed = false;
  const tests = existing.tests.map((t) => {
    const same = detected.tests.filter((d) => d.kind === t.kind);
    const d = same.length === 1 ? same[0] : same.find((x) => x.framework && t.command.toLowerCase().includes(x.framework.toLowerCase())) ?? same.find((x) => x.command === t.command);
    if (!d) return t;
    const add = {
      ...(t.framework || !d.framework ? {} : { framework: d.framework }),
      ...(t.specs || !d.specs ? {} : { specs: d.specs }),
      ...(t.examples?.length || !d.examples?.length ? {} : { examples: d.examples }),
      ...(t.bdd || !d.bdd ? {} : { bdd: d.bdd }),
      ...(t.device !== undefined || !d.device ? {} : { device: true }),
    };
    if (Object.keys(add).length === 0) return t;
    changed = true;
    return { ...t, ...add };
  });
  // A kind of suite the entry has none of
  // is added from what was detected, and the lint when the entry has none; the person's own commands stay as they are
  const missing = detected.tests.filter((d) => !tests.some((t) => t.kind === d.kind));
  const lint = existing.lint.length === 0 && detected.lint.length > 0 ? detected.lint : existing.lint;
  if (missing.length || lint !== existing.lint) changed = true;
  return changed ? { ...existing, lint, tests: [...tests, ...missing] } : undefined;
}

/** What completing an entry adds, in words. */
export function completedOf(existing: RepoChecksConfig, mapped: RepoChecksConfig | undefined): string[] {
  if (!mapped) return [];
  const added = mapped.tests.filter((t) => !existing.tests.some((e) => e.command === t.command)).map((t) => `the ${t.kind === 'e2e' ? 'E2E' : t.kind} suite \`${t.command}\`${t.framework ? ` (${t.framework})` : ''}`);
  return [...added, ...(existing.lint.length === 0 && mapped.lint.length ? [`the lint ${mapped.lint.map((l) => `\`${l}\``).join(' + ')}`] : [])];
}

export interface SetupProposal {
  choices: Choice[];
  /** M-7: per-repo checks, only for repositories where something was found. */
  checks?: RepoChecksProposal[];
  ignore: IgnoreSuggestion[];
  notes: Note[];
  /** Two sentences for a non-technical reader. */
  summary: string;
  /** Set when the model was needed and could not answer. */
  degraded?: string;
}

// --- The facts (setupInspect.ts fills them) ----------------------------------------------------------------------------------

export interface RemoteFact {
  folder: string;
  name: string;
  url: string;
}

export interface FolderFact {
  path: string;
  /** The folder's own name, for the reasons. */
  name: string;
  hasDependabot: boolean;
  hasRenovate: boolean;
  /** Jira project keys seen in branch names and recent commit subjects, with how often. */
  ticketKeys: Record<string, number>;
  /** M-7: the lint, test and E2E tools this folder's own files name (checkTools.ts). */
  checks?: DetectedChecks;
}

export interface JiraFact {
  /** The address that was checked, after the context path was corrected; absent when none was known. */
  url?: string;
  tokenSaved: boolean;
  status: 'not-checked' | 'ok' | 'failed';
  detail?: string;
  user?: string;
  /** Project keys the token can see. */
  projects: string[];
  acceptanceFields: { id: string; name: string }[];
  /** The failure was a web page (a proxy or sign-in page, or a wrong address). */
  html?: boolean;
}

export interface SetupFacts {
  gh: { kind: 'not-installed' | 'not-signed-in' | 'signed-in' | 'error' | 'unknown'; hosts: string[]; account?: string; message?: string };
  remotes: RemoteFact[];
  folders: FolderFact[];
  /** The `jobs.*` settings as they are now (empty string = unset). */
  settings: { repo: string; githubHost: string; jiraUrl: string; jiraProject: string; acceptanceField: string; prsIgnore: string[]; /** M-7: `jobs.checks.repos` as it is now. */ checksRepos?: unknown };
  /** What the wizard already adopted from the person's own Atlassian server (the address and project; never a token). */
  adopted: { jiraUrl?: string; projectKey?: string };
  envJiraUrl?: string;
  jira: JiraFact;
}

// --- Candidates ---------------------------------------------------------------------------------------------------------------

const trimSlash = (u: string): string => u.trim().replace(/\/+$/, '');
const sameUrl = (a: string, b: string): boolean => trimSlash(a).toLowerCase() === trimSlash(b).toLowerCase();

function push(list: Candidate[], value: string, reason: string, same: (a: string, b: string) => boolean = (a, b) => a === b): void {
  const v = value.trim();
  if (!v) return;
  const hit = list.find((c) => same(c.value, v));
  if (hit) {
    if (!hit.reason.includes(reason)) hit.reason = `${hit.reason}; ${reason}`;
    return;
  }
  list.push({ value: v, reason });
}

function choice(id: ChoiceId, label: string, candidates: Candidate[], by: PickedBy, decisive: boolean): Choice {
  return { id, label, candidates, picked: candidates.length > 0 ? 0 : -1, by: candidates.length === 0 ? 'none' : by, decisive: candidates.length === 0 ? true : decisive };
}

function repoChoice(f: SetupFacts): Choice {
  const set = f.settings.repo.trim();
  if (set) return choice('repo', 'GitHub repository', [{ value: set, reason: 'already set in your settings' }], 'setting', true);
  const signed = new Set(f.gh.hosts.map((h) => h.toLowerCase()));
  interface Found {
    ref: RepoRef;
    remote: RemoteFact;
    folderRank: number;
    remoteRank: number;
  }
  const found: Found[] = [];
  f.remotes.forEach((remote) => {
    const ref = parseRepoRef(remote.url);
    if (!ref) return;
    // `git@github-work:org/repo` is usually an ssh alias, not a host gh can reach; `gh repo view` in the folder answers for it.
    if (ref.explicitHost && !ref.host.includes('.') && !signed.has(ref.host)) return;
    const folderRank = Math.max(0, f.folders.findIndex((x) => x.path === remote.folder));
    const remoteRank = remote.name === 'origin' ? 0 : remote.name === 'upstream' ? 1 : 2;
    found.push({ ref, remote, folderRank, remoteRank });
  });
  found.sort((a, b) => Number(signed.size > 0 && !signed.has(a.ref.host)) - Number(signed.size > 0 && !signed.has(b.ref.host)) || a.folderRank - b.folderRank || a.remoteRank - b.remoteRank);
  const candidates: Candidate[] = [];
  for (const x of found) {
    const folder = f.folders.find((d) => d.path === x.remote.folder)?.name ?? x.remote.folder;
    push(candidates, ghRepoArg(x.ref), `the ${x.remote.name} remote of ${folder}`);
  }
  // Decisive: one candidate; or every candidate comes from the first folder and the top one is its origin; or only one sits on a host gh knows.
  const onSigned = found.filter((x) => signed.has(x.ref.host));
  const top = found[0];
  const decisive =
    candidates.length <= 1 ||
    (top !== undefined && top.remoteRank === 0 && found.filter((x) => x.folderRank === top.folderRank).length === found.length) ||
    (signed.size > 0 && new Set(onSigned.map((x) => ghRepoArg(x.ref))).size === 1);
  return choice('repo', 'GitHub repository', candidates, candidates.length === 1 ? 'only-option' : 'rule', decisive);
}

function hostChoice(f: SetupFacts, repo: Choice): Choice {
  const set = f.settings.githubHost.trim();
  if (set) return choice('githubHost', 'GitHub Enterprise address', [{ value: set, reason: 'already set in your settings' }], 'setting', true);
  const candidates: Candidate[] = [];
  const picked = repo.picked >= 0 ? parseRepoRef(repo.candidates[repo.picked]!.value) : undefined;
  if (picked?.explicitHost && picked.host !== 'github.com') push(candidates, picked.host, 'the repository lives there', (a, b) => a.toLowerCase() === b.toLowerCase());
  for (const h of f.gh.hosts) if (h.toLowerCase() !== 'github.com') push(candidates, h, 'gh is signed in to it', (a, b) => a.toLowerCase() === b.toLowerCase());
  return choice('githubHost', 'GitHub Enterprise address', candidates, candidates.length === 1 ? 'only-option' : 'rule', candidates.length <= 1 || (picked?.explicitHost === true && picked.host !== 'github.com'));
}

function jiraUrlChoice(f: SetupFacts): Choice {
  const set = f.settings.jiraUrl.trim();
  const candidates: Candidate[] = [];
  if (set) push(candidates, set, 'already set in your settings', sameUrl);
  if (f.jira.url && f.jira.status === 'ok') push(candidates, f.jira.url, 'Jira answers there', sameUrl);
  if (f.envJiraUrl) push(candidates, f.envJiraUrl, 'the JOBS_JIRA_URL variable', sameUrl);
  if (f.adopted.jiraUrl) push(candidates, f.adopted.jiraUrl, 'your own Atlassian connection', sameUrl);
  if (candidates.length > 1 && f.jira.status === 'ok' && f.jira.url) {
    // The address that answered goes first (a corrected context path beats the one that was typed).
    const i = candidates.findIndex((c) => sameUrl(c.value, f.jira.url!));
    if (i > 0) candidates.unshift(candidates.splice(i, 1)[0]!);
  }
  return choice('jiraUrl', 'Jira address', candidates, set ? 'setting' : candidates.length === 1 ? 'only-option' : 'rule', Boolean(set) || candidates.length <= 1 || (f.jira.status === 'ok' && Boolean(f.jira.url)));
}

function jiraProjectChoice(f: SetupFacts): Choice {
  const set = f.settings.jiraProject.trim();
  if (set) return choice('jiraProject', 'Jira project', [{ value: set, reason: 'already set in your settings' }], 'setting', true);
  const visible = new Set(f.jira.projects);
  const seen = new Map<string, number>();
  for (const folder of f.folders) for (const [k, n] of Object.entries(folder.ticketKeys)) seen.set(k, (seen.get(k) ?? 0) + n);
  const ranked = [...seen.entries()].filter(([k]) => visible.size === 0 || visible.has(k)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const candidates: Candidate[] = [];
  if (f.adopted.projectKey) push(candidates, f.adopted.projectKey, 'your own Atlassian connection');
  for (const [k, n] of ranked.slice(0, 5)) push(candidates, k, `named in ${n} branch${n === 1 ? '' : 'es'} or commit${n === 1 ? '' : 's'}`);
  const clearMajority = ranked.length === 1 || (ranked.length > 1 && ranked[0]![1] >= 2 * ranked[1]![1]);
  return choice('jiraProject', 'Jira project', candidates, candidates.length === 1 ? 'only-option' : 'rule', candidates.length <= 1 || (Boolean(f.adopted.projectKey) && candidates[0]!.value === f.adopted.projectKey) || (!f.adopted.projectKey && clearMajority));
}

function acceptanceChoice(f: SetupFacts): Choice | undefined {
  const set = f.settings.acceptanceField.trim();
  if (set) return choice('acceptanceField', 'Acceptance criteria field', [{ value: set, reason: 'already set in your settings' }], 'setting', true);
  if (f.jira.acceptanceFields.length < 2) return undefined; // one field is found by name on its own; none means the description is read
  return choice('acceptanceField', 'Acceptance criteria field', f.jira.acceptanceFields.map((x) => ({ value: x.id, reason: x.name })), 'rule', false);
}

function ignoreSuggestions(f: SetupFacts): IgnoreSuggestion[] {
  const out: IgnoreSuggestion[] = [];
  const already = new Set(f.settings.prsIgnore);
  for (const s of IGNORE_SUGGESTIONS) {
    const key = s.label.toLowerCase();
    const evidence = f.folders.find((d) => (key === 'dependabot' ? d.hasDependabot : key === 'renovate' ? d.hasRenovate : false));
    if (evidence && !already.has(s.pattern)) out.push({ list: 'prs', label: s.label, pattern: s.pattern, evidence: `${s.label} is configured in ${evidence.name}` });
  }
  return out;
}

/** M-7: the repository key a folder's checks are saved under: its origin (else first) remote as `owner/name`, else the folder name. */
export function repoKeyOf(f: SetupFacts, folder: FolderFact): string {
  const mine = f.remotes.filter((r) => r.folder === folder.path);
  const pick = mine.find((r) => r.name === 'origin') ?? mine[0];
  const ref = pick ? parseRepoRef(pick.url) : undefined;
  return ref ? ghRepoArg(ref) : folder.name;
}

function checksProposals(f: SetupFacts): RepoChecksProposal[] {
  const out: RepoChecksProposal[] = [];
  const seen = new Set<string>();
  for (const folder of f.folders) {
    const d = folder.checks;
    if (!d || (d.lint.length === 0 && d.tests.length === 0)) continue;
    const repoKey = repoKeyOf(f, folder);
    if (seen.has(repoKey.toLowerCase())) continue;
    seen.add(repoKey.toLowerCase());
    const { config, refused } = toChecksConfig(d);
    const have = lookupRepoChecks(f.settings.checksRepos, repoKey);
    const mapped = have ? mapIntoExisting(have, config) : undefined;
    const completed = have ? completedOf(have, mapped) : [];
    out.push({ repoKey, folder: folder.name, detected: d, config, refused, existing: have !== undefined, ...(mapped ? { mapped } : {}), ...(completed.length ? { completed } : {}) });
  }
  return out;
}

function checksNotes(checks: RepoChecksProposal[]): Note[] {
  return checks.map((c) => {
    const lint = c.detected.lint.map((x) => x.tool).join(', ') || 'none';
    const tests = c.detected.tests.map((x) => `${x.tool}${x.kind === 'e2e' ? (x.held ? ' (E2E, not run as a check: ' + x.held.split(';')[0] + ')' : ' (E2E)') : ''}`).join(', ') || 'none';
    const map = (c.mapped ?? c.config).tests.filter((t) => t.specs).map((t) => `${t.framework ?? t.kind}: ${t.specs}`).join(' | ');
    return { tone: 'info' as const, text: `${c.repoKey}: ${c.existing ? `checks already configured, kept as they are${c.completed?.length ? `; ${c.completed.join(' and ')} ${c.completed.length === 1 ? 'is' : 'are'} added` : c.mapped ? '; their test map is added' : ''}. ` : ''}lint: ${lint}; tests: ${tests}.${map ? ` How the tests are written here: ${map}.` : ''}${c.refused.length ? ` Left out by the command policy: ${c.refused.map((r) => r.command).join(', ')}.` : ''}` };
  });
}

function notesOf(f: SetupFacts): Note[] {
  const notes: Note[] = [];
  const gh = f.gh;
  if (gh.kind === 'signed-in') notes.push({ tone: 'ok', text: `gh is signed in to ${gh.hosts.join(', ') || 'GitHub'}${gh.account ? ` as ${gh.account}` : ''}.` });
  else if (gh.kind === 'not-installed') notes.push({ tone: 'warn', text: 'gh is not installed, so the repository and host could only be read from git. The GitHub step explains how to install it.' });
  else if (gh.kind === 'not-signed-in') notes.push({ tone: 'warn', text: 'gh is installed but not signed in. The GitHub step has a Sign in button.' });
  else if (gh.kind === 'error') notes.push({ tone: 'warn', text: `gh could not check its sign-in${gh.message ? `: ${gh.message}` : ''}.` });
  if (f.folders.length === 0) notes.push({ tone: 'info', text: 'No folder is open in this window, so no repository could be read. Open your project folder and look again.' });
  else if (f.remotes.length === 0) notes.push({ tone: 'info', text: 'The open folder has no git remote.' });
  const j = f.jira;
  if (j.status === 'ok') notes.push({ tone: 'ok', text: `Jira answers${j.user ? ` and your token works (${j.user})` : ''}${j.projects.length ? `; ${j.projects.length} project${j.projects.length === 1 ? '' : 's'} visible` : ''}.` });
  else if (j.status === 'failed') notes.push({ tone: 'warn', text: `${j.html ? 'Jira gave a web page instead of data (a proxy, a sign-in page or a wrong address). ' : ''}${j.detail ?? 'Jira did not answer.'}` });
  else if (j.url && !j.tokenSaved) notes.push({ tone: 'info', text: 'A Jira address is known but no access token is saved yet, so Jira was not checked. The Jira step asks for the token once.' });
  else if (!j.url) notes.push({ tone: 'info', text: 'No Jira address was found on this machine. Type it in the Jira step; nothing else here depends on it.' });
  if (j.status === 'ok' && j.acceptanceFields.length === 1) notes.push({ tone: 'ok', text: `Acceptance criteria field: ${j.acceptanceFields[0]!.name} (${j.acceptanceFields[0]!.id}). It is found by name on its own, so nothing is saved for it.` });
  if (j.status === 'ok' && j.acceptanceFields.length === 0) notes.push({ tone: 'info', text: 'Jira has no acceptance criteria field, so criteria are read from the description.' });
  return notes;
}

/** The deterministic proposal. The model has not been asked yet. */
export function buildProposal(f: SetupFacts): SetupProposal {
  const repo = repoChoice(f);
  const acceptance = acceptanceChoice(f);
  const choices = [repo, hostChoice(f, repo), jiraUrlChoice(f), jiraProjectChoice(f), ...(acceptance ? [acceptance] : [])];
  const checks = checksProposals(f);
  const proposal: SetupProposal = { choices, ignore: ignoreSuggestions(f), notes: [...notesOf(f), ...checksNotes(checks)], ...(checks.length > 0 ? { checks } : {}), summary: '' };
  proposal.summary = templateSummary(proposal);
  return proposal;
}

export const pickedValue = (p: SetupProposal, id: ChoiceId): string | undefined => {
  const c = p.choices.find((x) => x.id === id);
  return c && c.picked >= 0 ? c.candidates[c.picked]!.value : undefined;
};

/** What the proposal says, without a model. Plain words, no paths. */
export function templateSummary(p: SetupProposal): string {
  const parts: string[] = [];
  const repo = pickedValue(p, 'repo');
  const host = pickedValue(p, 'githubHost');
  const url = pickedValue(p, 'jiraUrl');
  const project = pickedValue(p, 'jiraProject');
  if (repo) parts.push(`Your code is on ${repo}${host ? ` (${host})` : ''}`);
  if (url) parts.push(`Jira is at ${url}${project ? `, project ${project}` : ''}`);
  if (parts.length === 0) return 'Nothing could be found on this machine yet, so there is nothing to propose. The next steps ask for what is missing.';
  const extra = p.ignore.length > 0 ? ` ${p.ignore.map((i) => i.label).join(' and ')} pull requests can be hidden.` : '';
  return `${parts.join('. ')}.${extra} Applying this saves these settings; you can change any of them afterwards.`;
}

// --- The model: pick between found candidates, phrase the summary --------------------------------------------------------------

export type ModelAnswer = { ok: true; text: string } | { ok: false; message: string };

export interface SetupPicker {
  ask(vars: Record<string, string>): Promise<ModelAnswer>;
}

/** The choices the model may decide: several candidates, and no rule separated them. */
export function undecided(p: SetupProposal): Choice[] {
  return p.choices.filter((c) => !c.decisive && c.candidates.length > 1);
}

export function factsBlock(p: SetupProposal): string {
  return undecided(p)
    .map((c) => `${c.id} (${c.label}):\n${c.candidates.map((x, i) => `  ${i + 1}. ${x.value} - ${x.reason}`).join('\n')}`)
    .join('\n\n');
}

/** Reads the model's answer against the candidates: only a number inside the list counts; anything else is ignored. */
export function applyModelAnswer(p: SetupProposal, text: string): SetupProposal {
  const raw = extractJsonObject(text);
  if (!raw) return p;
  let o: { picks?: unknown; summary?: unknown };
  try {
    o = JSON.parse(raw) as typeof o;
  } catch {
    return p;
  }
  const ask = new Set(undecided(p).map((c) => c.id));
  const picks = (o.picks && typeof o.picks === 'object' ? o.picks : {}) as Record<string, unknown>;
  const choices = p.choices.map((c) => {
    const n = picks[c.id];
    if (!ask.has(c.id) || typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > c.candidates.length) return c;
    return { ...c, picked: n - 1, by: 'model' as const, decisive: true };
  });
  const next: SetupProposal = { ...p, choices };
  const summary = typeof o.summary === 'string' ? o.summary.replace(/\s+/g, ' ').replace(/[`<>]/g, '').trim() : '';
  next.summary = summary.length >= 20 && summary.length <= 400 ? summary : templateSummary(next);
  return next;
}

/** The deterministic proposal, then (only when a choice is undecided) the light model picks between the found candidates. Never throws. */
export async function proposeSetup(facts: SetupFacts, picker?: SetupPicker, report?: (reason: string) => Promise<void> | void): Promise<SetupProposal> {
  const base = buildProposal(facts);
  if (undecided(base).length === 0) return base;
  const fail = async (reason: string): Promise<SetupProposal> => {
    try {
      await report?.('model');
    } catch {
      // A report that cannot be written never changes the proposal.
    }
    return { ...base, degraded: `${reason}; the first candidate of each undecided choice stands` };
  };
  if (!picker) return fail('no model was available');
  try {
    const a = await picker.ask({ FACTS_BLOCK: factsBlock(base) });
    if (!a.ok) return fail(`the model did not answer (${a.message.slice(0, 100)})`);
    const next = applyModelAnswer(base, a.text);
    if (next === base) return fail('the model answered in a form that could not be read');
    return next;
  } catch (err) {
    return fail(`the model call failed (${(err instanceof Error ? err.message : String(err)).slice(0, 100)})`);
  }
}

// --- What a single confirm writes -----------------------------------------------------------------------------------------------

export interface PlannedWrite {
  key: string;
  value: unknown;
  /** For the preview row. */
  label: string;
  display: string;
}

const SETTING_OF: Record<ChoiceId, string> = {
  repo: 'jobs.repo',
  githubHost: 'jobs.github.host',
  jiraUrl: 'jobs.jira.url',
  jiraProject: 'jobs.jira.projectKey',
  acceptanceField: 'jobs.jira.acceptanceCriteriaField',
};

const CURRENT_OF = (f: SetupFacts['settings'], id: ChoiceId): string =>
  ({ repo: f.repo, githubHost: f.githubHost, jiraUrl: f.jiraUrl, jiraProject: f.jiraProject, acceptanceField: f.acceptanceField })[id].trim();

/** The settings the confirm would save: only values that differ from what is set, and only the ignore patterns that were ticked. */
export function planWrites(p: SetupProposal, settings: SetupFacts['settings'], options: { ignore: boolean; checks?: boolean }): PlannedWrite[] {
  const out: PlannedWrite[] = [];
  for (const c of p.choices) {
    if (c.picked < 0) continue;
    const value = c.candidates[c.picked]!.value;
    if (value === CURRENT_OF(settings, c.id)) continue;
    out.push({ key: SETTING_OF[c.id], value, label: c.label, display: value });
  }
  if (options.ignore && p.ignore.length > 0) {
    const merged = [...settings.prsIgnore];
    for (const s of p.ignore) if (!merged.includes(s.pattern)) merged.push(s.pattern);
    out.push({ key: 'jobs.prs.ignore', value: merged, label: 'Hide pull requests', display: p.ignore.map((s) => `${s.label}: ${s.pattern}`).join('   ') });
  }
  // M-7: the checks of every repository that has none saved yet, merged into the existing `jobs.checks.repos` object (an entry the person has is never touched).
  const fresh = options.checks === false ? [] : (p.checks ?? []).filter((c) => !c.existing && (c.config.lint.length > 0 || c.config.tests.length > 0));
  // An existing entry gains its test map (commands untouched), in the same one confirm.
  const mapped = options.checks === false ? [] : (p.checks ?? []).filter((c) => c.existing && c.mapped);
  if (fresh.length > 0 || mapped.length > 0) {
    const current = settings.checksRepos && typeof settings.checksRepos === 'object' && !Array.isArray(settings.checksRepos) ? (settings.checksRepos as Record<string, unknown>) : {};
    const merged: Record<string, unknown> = { ...current };
    for (const c of fresh) merged[c.repoKey] = normalizeChecksConfig(c.config) ?? c.config;
    for (const c of mapped) {
      const key = Object.keys(current).find((k) => lookupRepoChecks({ [k]: current[k] }, c.repoKey) !== undefined) ?? c.repoKey;
      merged[key] = normalizeChecksConfig(c.mapped) ?? c.mapped;
    }
    out.push({
      key: 'jobs.checks.repos',
      value: merged,
      label: 'Checks to run',
      display: [
        ...fresh.map((c) => `${c.repoKey}: lint ${c.config.lint.length ? c.config.lint.join(' + ') : 'none'}; tests ${c.config.tests.length ? c.config.tests.map((t) => `${t.kind} ${t.command}${t.build ? ` (built by ${t.build})` : ''}${t.device ? ' on a device' : ''}`).join(' + ') : 'none'}`),
        ...mapped.map((c) => (c.completed?.length ? `${c.repoKey}: adds ${c.completed.join(' and ')}; your commands stay as they are` : `${c.repoKey}: the test map is added to its checks (${c.mapped!.tests.filter((t) => t.specs).map((t) => t.framework ?? t.kind).join(', ')}); the commands stay as they are`)),
      ].join('   '),
    });
  }
  return out;
}

/** Fills only empty wizard fields from the proposal (pre-fill: never overwrite what the person typed). */
export function draftFill(p: SetupProposal, drafts: { repo: string; jiraUrl: string; projectKey: string }): Partial<{ repo: string; jiraUrl: string; projectKey: string }> {
  const out: Partial<{ repo: string; jiraUrl: string; projectKey: string }> = {};
  const repo = pickedValue(p, 'repo');
  const url = pickedValue(p, 'jiraUrl');
  const project = pickedValue(p, 'jiraProject');
  if (!drafts.repo.trim() && repo) out.repo = repo;
  if (!drafts.jiraUrl.trim() && url) out.jiraUrl = url;
  if (!drafts.projectKey.trim() && project && /^[A-Z][A-Z0-9_]{1,9}$/.test(project)) out.projectKey = project;
  return out;
}
