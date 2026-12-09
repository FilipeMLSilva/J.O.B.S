// + M2: the Planner as an action contract (slot `planning`, kind `call`), run by `runner.call`. The plan is ONE JSON object: the human-readable plan text the
// card and the person still see (`plan`, the same five headings as before), plus the schema the code reads: `items[]` (each item its files, and the criterion it serves),
// `criteriaMapping`, `capabilities[]` (from the CLOSED list, chosen from the catalogue that code loads and puts in the Planner's input) and `risks[]`.
//
// A malformed answer is refused, never partly used. `verify()` runs the deterministic plan checks through `hardlines.check` under the rule `plan-checks` (Enforce by
// default; Warn by choice = an amber line and a count, and the plan is used):
//   13.2  every item's files are resolved IN CODE (a repo search): each exists, or is explicitly marked new; one that is neither is refused, with the list
//   13.3  every item cites a criterion, and every criterion is mapped to at least one item
//   every declared capability is on the closed list (and 'ungranted', a catalogue value, is not one), and the plan text holds no code block
// On a refusal the Planner is asked ONE more time with the refusals in its input; refused again, the run stops at Needs you (the session reads `refused`).
// B8b enforces the declared capabilities per writer; B8a only records them. `vscode`-free.

import { stat } from 'node:fs/promises';
import { normPlanPath } from '../paths.js';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { CATALOGUE } from '../../contract/catalogue.js';
import { toolsFor } from '../../contract/resolver.js';
import { isMigrationPath, missingFields, playbookFor, playbooksPrompt } from '../../contract/playbooks.js';
import { CAPABILITIES, SLOT_IDS, isCapability, type ActionContract, type Finding, type SchemaResult } from '../../contract/types.js';
import { runCall, type CallPorts } from '../../runner/call.js';
import type { ActionRecorder } from '../../runner/record.js';
import { capRoutingRules, routingRulesNote } from '../../itsm/routingRules.js';
import { looksLikePlan, planPrompt, type PlanAsk, type PlanInput, type PlanPort, type PlanResult } from './plan.js';
import { extractJson } from './teamPlan.js';
import { inputOfSpec, parseProvisionSpec, repoLabel, type ProvisionSpec } from '../../provision/spec.js';

export const PLAN_CHECKS_RULE = 'plan-checks';

export interface PlanFile {
  path: string;
  /** The repository, when the run has several. */
  repo?: string;
  /** Explicitly a new file: it must NOT exist yet. */
  new?: boolean;
}
export interface PlanItem {
  id: string;
  files: PlanFile[];
  /** The 1-based number of the acceptance criterion it serves (as the prompt numbers them). */
  criterion: number;
  /** The playbook fields (contract/playbooks.ts) for the risky work this item does: a workflow file, a migration file. */
  playbook?: Record<string, string>;
}
/** The most sub-plans that may run at once (the instance cap). A constant for now; B8b's conductor enforces it at run time (the plan itself has no limit on width or total: extra ready sub-plans wait in a queue). */
export const INSTANCE_CAP = 3;
/** "Default" for `agent` or `model`: the J.O.B.S default of that step. */
export const DEFAULT_PICK = 'Default';
/** The step slots a sub-plan may name as its `agent`: the ones that write. `validation` is the Self-Review step (model only, a fixed instruction), not a writer. */
const WRITER_SLOTS: readonly string[] = SLOT_IDS.filter((s) => s !== 'validation');

/**
 * One part of the work for one agent: its own items, capabilities and the criteria it serves. `agent` is a step slot id (`development`, `tests`, ...) or a roster agent id, or "Default";
 * `model` is a name from the probed Copilot model list, or "Default". RULE (recorded for B8b, which applies it): the person's own per-step model or agent pick, when set, OVERRIDES the
 * Planner's choice here. A simple plan is ONE sub-plan (the top-level items and capabilities, when `subPlans` is absent).
 */
export interface SubPlan {
  id: string;
  /** The repository, or unset for the run's primary one. Two sub-plans on the same repository share a worktree. */
  repo?: string;
  part?: string;
  dependsOn: string[];
  agent: string;
  model: string;
  items: PlanItem[];
  capabilities: string[];
  /** The criteria (1-based) this sub-plan serves. */
  criteria: number[];
  /** Computed by code after the plan is accepted (`withToolsets`); never read from the model's answer. */
  toolset?: Toolset;
}

/**
 * Something the plan asks to create, with whatever tools exist: "create means whatever tools it has available". `tool` is a catalogue tool id (the B9p repo provisioner, `jobs_awsWrite` with an
 * `operation` such as `ecs:CreateService`, an ITSM write), picked from the catalogue code gives the Planner. The creating sub-plan must declare the tool's capability. B8a only RECORDS the
 * double checks and does not run anything: every AWS create still goes through the existing path (the allow-list, empty by default so it asks the person; then the Planner check against the
 * plan; prod always to the person), and B8b runs the creates as DAG nodes behind those checks.
 */
export interface PlanCreate {
  kind: string;
  tool: string;
  operation?: string;
  spec: unknown;
  /** The criterion (1-based) the create serves. */
  criterion: number;
  /** The sub-plan that does it ("main", or unset, for a plan with no sub-plans). */
  subPlan?: string;
  /** The playbook fields of the tool's capability (aws.write, repo.provision, itsm.write...): what, where, why, rollback, verification. */
  playbook?: Record<string, string>;
}

/**
 * The dev hand-off, computed by CODE (never by the model) from the sub-plan's declared capabilities: the catalogue tools Development may use, with their input schemas, and the playbook fields of the
 * risky work. Development (B8c) reads exactly this. Nothing here executes anything.
 */
export interface Toolset {
  tools: { id: string; description?: string; inputSchema?: Record<string, unknown> }[];
  playbooks: { source: string; capability: string; fields: Record<string, string> }[];
}

/** The ticket needs something no available tool can do: said explicitly, with the capability that is missing. Code sends such a plan to Needs you; it is never dropped and never planned around. */
export interface NotAchievable {
  need: string;
  missingCapability: string;
  criterion?: number;
}

const TRIGGER = /\b(re-?run|rerun|dispatch|trigger|schedul|nightly|after (the )?(merge|delivery|deploy|release))/i;
const OUTCOME = /\b(confirm|verify|verif|check|succe|green|pass|complet|status)/i;

/**
 * An outcome only seen after the change is delivered (a workflow run on
 * the merged code, a nightly job, a deploy) is how the person verifies the work, not work no tool can do.
 */
export const afterDelivery = (n: NotAchievable): boolean => TRIGGER.test(`${n.need} ${n.missingCapability}`) && OUTCOME.test(n.need);

/** The plan's text with the outcomes the person verifies after delivery, so they are seen with the plan and never dropped. */
export function withAfterDelivery(plan: string, later: readonly NotAchievable[]): string {
  if (!later.length) return plan;
  return `${plan.trimEnd()}\n\n## Verified after delivery\n${later.map((n) => `- ${n.need} (J.O.B.S cannot do this itself: ${n.missingCapability}; you check it once the change is delivered)`).join('\n')}`;
}

/**
 * The Planner's `provision` block: the new repositories the ticket needs, as DATA (never commands). Each entry is a provision spec (provision/spec.ts, parsed strictly, with an optional
 * `likeRepo`) plus the ticket requirement it serves: a `criterion` number, or (with no written criteria) the `requirement` in the ticket's own words. Code turns each entry into a `creates` entry
 * (`jobs_provisionRepo`, capability `repo.provision`) so the one existing path carries it: Development returns the action, J.O.B.S validates it, the person approves the one consent card, and only
 * then the fixed executor runs. Nothing here executes anything, and nothing runs before the plan itself is approved.
 */
export interface PlanProvisionRepo {
  /** The strict parse of the entry (what the person is asked to approve is built from it, plus the `likeRepo` fill read at approval time). */
  spec: ProvisionSpec;
  /** The ticket criterion (1-based) that needs this repository. */
  criterion?: number;
  /** The requirement in the ticket's own words (used when the run has no written criteria). */
  requirement?: string;
  /** The sub-plan that does it ("main", or unset, for a plan with no sub-plans; else the first sub-plan that declares `repo.provision`). */
  subPlan?: string;
}
export interface PlanProvision {
  repos: PlanProvisionRepo[];
}

export interface StructuredPlan {
  /** The human-readable plan: the five headings, as the card shows it. */
  plan: string;
  items: PlanItem[];
  /** Absent: the plan is one sub-plan (the top-level items and capabilities). */
  subPlans?: SubPlan[];
  creates?: PlanCreate[];
  /** The Planner's provision block, as parsed. Its entries are also in `creates` (see `PlanProvision`). */
  provision?: PlanProvision;
  notAchievable?: NotAchievable[];
  /** The toolset of a plan with no sub-plans (computed by code). */
  toolset?: Toolset;
  criteriaMapping: { criterion: number; items: string[] }[];
  /** From the closed list (`CAPABILITIES`). Declared here, enforced per writer by B8b. */
  capabilities: string[];
  risks: string[];
  /** Files the plan keeps as they are (a change made by hand, to review only). A writer edit to one is held for the person (engine.ts). */
  protected?: ProtectedFile[];
  /** follow-up tickets handed over to PO mode as local drafts (never written to Jira by Dev); the criterion they serve is met by the hand-off. */
  handovers?: PlanHandover[];
}

export interface PlanHandover {
  title: string;
  what: string;
  why: string;
  criterion: number;
}

export interface ProtectedFile {
  path: string;
  repo?: string;
  why?: string;
}

/** What the checks read. `fileExists` is the repo search; `criteriaCount` is how many criteria the run has (0: none written, so nothing to cite). */
export interface PlanEnv {
  criteriaCount: number;
  fileExists(repo: string | undefined, path: string): Promise<boolean>;
  /** The roster's agent ids (besides the step slots and "Default"). Unset: none, so only slots and "Default" are accepted. */
  agents?: readonly string[];
  /** The probed Copilot model names. Unset: none known, so only "Default" is accepted. */
  models?: readonly string[];
}

// ------------------------------------------------------------------------------------------------------------------ the schema

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';
const strArray = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
/** A playbook: an object of text values. Anything else is a malformed plan. */
const parsePlaybook = (v: unknown): SchemaResult<Record<string, string> | undefined> => {
  if (v === undefined) return { ok: true, value: undefined };
  if (!isObj(v) || !Object.values(v).every(isStr)) return { ok: false, error: '"playbook" must be an object of text values' };
  return { ok: true, value: v as Record<string, string> };
};

const PROVISION_ENTRY_KEYS = new Set(['criterion', 'requirement', 'subPlan']);

/** The block `{ "repos": [ {<provision spec fields>, "criterion"?, "requirement"?, "subPlan"?} ] }`, each entry parsed with the strict provision spec parse. */
function parseProvisionBlock(v: unknown, subPlans: SubPlan[] | undefined): SchemaResult<PlanProvision> {
  if (!isObj(v)) return { ok: false, error: '"provision" must be an object {"repos":[...]}' };
  for (const k of Object.keys(v)) if (k !== 'repos') return { ok: false, error: `"provision" has no field "${k.slice(0, 40)}" (it takes "repos")` };
  if (!Array.isArray(v.repos) || v.repos.length === 0) return { ok: false, error: '"provision.repos" must be a non-empty list' };
  const repos: PlanProvisionRepo[] = [];
  for (let i = 0; i < v.repos.length; i++) {
    const e: unknown = v.repos[i];
    if (!isObj(e)) return { ok: false, error: `provision.repos[${i}] must be an object` };
    const own: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(e)) if (!PROVISION_ENTRY_KEYS.has(k)) own[k] = x;
    const parsed = parseProvisionSpec(own);
    if (!parsed.ok) return { ok: false, error: `provision.repos[${i}]: ${parsed.reason}` };
    if (e.criterion !== undefined && !Number.isInteger(e.criterion)) return { ok: false, error: `provision.repos[${i}]: "criterion" must be a number` };
    if (e.requirement !== undefined && !isStr(e.requirement)) return { ok: false, error: `provision.repos[${i}]: "requirement" must be text` };
    if (e.subPlan !== undefined && !isStr(e.subPlan)) return { ok: false, error: `provision.repos[${i}]: "subPlan" must be a sub-plan id` };
    // a plan with sub-plans and no named one: the first that declares the capability does it (the check below still refuses it when none does)
    const subPlan = isStr(e.subPlan) && e.subPlan.trim() ? e.subPlan.trim() : subPlans?.find((s) => s.capabilities.includes('repo.provision'))?.id;
    repos.push({ spec: parsed.spec, ...(e.criterion !== undefined ? { criterion: e.criterion as number } : {}), ...(isStr(e.requirement) && e.requirement.trim() ? { requirement: e.requirement.trim() } : {}), ...(subPlan ? { subPlan } : {}) });
  }
  return { ok: true, value: { repos } };
}

/** One provision entry as a `creates` entry: the playbook (repo.provision) is filled by code from the spec, so the Planner states the repository once. */
function provisionCreate(r: PlanProvisionRepo): PlanCreate {
  const s = r.spec;
  const bp = s.branchProtection ? `${s.branchProtection.branch}, ${s.branchProtection.requiredReviews} review(s)` : s.likeRepo ? `as in ${s.likeRepo}, if it has any` : 'none';
  return {
    kind: 'repository',
    tool: 'jobs_provisionRepo',
    spec: inputOfSpec(s),
    criterion: r.criterion ?? 0,
    ...(r.subPlan ? { subPlan: r.subPlan } : {}),
    playbook: {
      name: s.name,
      owner: `${s.host ? `${s.host}/` : ''}${s.owner}`,
      visibility: s.visibility,
      purpose: r.requirement ?? (r.criterion ? `the ticket's criterion ${r.criterion}` : `the new repository ${repoLabel(s)}`),
      initialContent: 'an initial commit (auto_init); the content is code and goes through the pipeline',
      branchProtection: bp,
      noSecrets: 'none: secret NAMES only, the values stay with the person',
    },
  };
}

/** Strict. Anything off is refused as a whole; no part of a malformed answer is returned. */
export function parseStructuredPlan(text: string): SchemaResult<StructuredPlan> {
  const raw = extractJson(text);
  if (raw === undefined) return { ok: false, error: 'the answer had no JSON object' };
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'the answer was not valid JSON' };
  }
  if (!isObj(o)) return { ok: false, error: 'the answer was not a JSON object' };
  if (!isStr(o.plan) || !looksLikePlan(o.plan)) return { ok: false, error: '"plan" is not the plan text (it needs at least three of the headings Files, Approach, Criteria mapping, Risks, Test plan)' };
  const seen = new Set<string>();
  const parsedItems = (raw: unknown, where: string): SchemaResult<PlanItem[]> => {
    if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: `${where}"items" must be a non-empty list` };
    const items: PlanItem[] = [];
    for (const it of raw) {
      if (!isObj(it) || !isStr(it.id) || it.id.trim() === '') return { ok: false, error: 'every item needs an "id"' };
      if (seen.has(it.id)) return { ok: false, error: `the item id "${it.id}" is used twice` };
      seen.add(it.id);
      if (!Array.isArray(it.files) || it.files.length === 0) return { ok: false, error: `item ${it.id} needs a non-empty "files" list` };
      const files: PlanFile[] = [];
      for (const f of it.files) {
        if (!isObj(f) || !isStr(f.path) || f.path.trim() === '') return { ok: false, error: `item ${it.id} has a file with no "path"` };
        if (f.repo !== undefined && !isStr(f.repo)) return { ok: false, error: `item ${it.id}: "repo" must be text` };
        if (f.new !== undefined && typeof f.new !== 'boolean') return { ok: false, error: `item ${it.id}: "new" must be true or false` };
        files.push({ path: f.path.trim(), ...(f.repo ? { repo: f.repo } : {}), ...(f.new === true ? { new: true } : {}) });
      }
      if (!Number.isInteger(it.criterion)) return { ok: false, error: `item ${it.id} needs a numeric "criterion"` };
      const pb = parsePlaybook(it.playbook);
      if (!pb.ok) return { ok: false, error: `item ${it.id}: ${pb.error}` };
      items.push({ id: it.id, files, criterion: it.criterion as number, ...(pb.value ? { playbook: pb.value } : {}) });
    }
    return { ok: true, value: items };
  };
  // Sub-plans (optional): then the top-level items are the sub-plans' items, so they are not read separately.
  let subPlans: SubPlan[] | undefined;
  if (o.subPlans !== undefined) {
    if (!Array.isArray(o.subPlans) || o.subPlans.length === 0) return { ok: false, error: '"subPlans" must be a non-empty list when it is given' };
    subPlans = [];
    const subIds = new Set<string>();
    for (const s of o.subPlans) {
      if (!isObj(s) || !isStr(s.id) || s.id.trim() === '') return { ok: false, error: 'every sub-plan needs an "id"' };
      if (subIds.has(s.id)) return { ok: false, error: `the sub-plan id "${s.id}" is used twice` };
      subIds.add(s.id);
      if (!strArray(s.dependsOn)) return { ok: false, error: `sub-plan ${s.id}: "dependsOn" must be a list of sub-plan ids` };
      if (!isStr(s.agent) || s.agent.trim() === '') return { ok: false, error: `sub-plan ${s.id}: "agent" must be a step slot, a roster agent id or "Default"` };
      if (!isStr(s.model) || s.model.trim() === '') return { ok: false, error: `sub-plan ${s.id}: "model" must be a probed model name or "Default"` };
      if (!strArray(s.capabilities)) return { ok: false, error: `sub-plan ${s.id}: "capabilities" must be a list of names` };
      if (!Array.isArray(s.criteria) || !s.criteria.every((c) => Number.isInteger(c))) return { ok: false, error: `sub-plan ${s.id}: "criteria" must be a list of numbers` };
      if (s.repo !== undefined && !isStr(s.repo)) return { ok: false, error: `sub-plan ${s.id}: "repo" must be text` };
      if (s.part !== undefined && !isStr(s.part)) return { ok: false, error: `sub-plan ${s.id}: "part" must be text` };
      // a sub-plan that only creates has no items: checked below against `creates`
      const its: SchemaResult<PlanItem[]> = Array.isArray(s.items) && s.items.length === 0 ? { ok: true, value: [] } : parsedItems(s.items, `sub-plan ${s.id}: `);
      if (!its.ok) return its;
      subPlans.push({ id: s.id, ...(s.repo ? { repo: s.repo } : {}), ...(s.part ? { part: s.part } : {}), dependsOn: s.dependsOn, agent: s.agent.trim(), model: s.model.trim(), items: its.value, capabilities: s.capabilities, criteria: s.criteria as number[] });
    }
  }
  const creates: PlanCreate[] = [];
  if (o.creates !== undefined) {
    if (!Array.isArray(o.creates)) return { ok: false, error: '"creates" must be a list' };
    for (const c of o.creates) {
      if (!isObj(c) || !isStr(c.kind) || c.kind.trim() === '' || !isStr(c.tool) || c.tool.trim() === '' || c.spec === undefined || c.spec === null) return { ok: false, error: 'every "creates" entry needs a "kind", a catalogue "tool" and a "spec"' };
      if (c.operation !== undefined && !isStr(c.operation)) return { ok: false, error: '"operation" of a create must be text' };
      if (!Number.isInteger(c.criterion)) return { ok: false, error: `the create via ${c.tool} needs a numeric "criterion"` };
      if (c.subPlan !== undefined && !isStr(c.subPlan)) return { ok: false, error: '"subPlan" of a create must be a sub-plan id' };
      const cpb = parsePlaybook(c.playbook);
      if (!cpb.ok) return { ok: false, error: `the create via ${c.tool}: ${cpb.error}` };
      creates.push({ kind: c.kind.trim(), tool: c.tool.trim(), ...(cpb.value ? { playbook: cpb.value } : {}), ...(c.operation?.trim() ? { operation: c.operation.trim() } : {}), spec: c.spec, criterion: c.criterion as number, ...(c.subPlan ? { subPlan: c.subPlan } : {}) });
    }
  }
  // The `provision` block, parsed STRICTLY with the provision spec (a bad entry refuses the whole plan, with the parse error), then carried by the one `creates` path.
  let provision: PlanProvision | undefined;
  if (o.provision !== undefined) {
    const pr = parseProvisionBlock(o.provision, subPlans);
    if (!pr.ok) return { ok: false, error: pr.error };
    provision = pr.value;
    for (const r of provision.repos) {
      const already = creates.some((c) => c.tool === 'jobs_provisionRepo' && isObj(c.spec) && typeof c.spec.name === 'string' && c.spec.name.toLowerCase() === r.spec.name.toLowerCase() && String(c.spec.owner ?? '').toLowerCase() === r.spec.owner.toLowerCase());
      if (!already) creates.push(provisionCreate(r));
    }
  }
  const notAchievable: NotAchievable[] = [];
  if (o.notAchievable !== undefined) {
    if (!Array.isArray(o.notAchievable)) return { ok: false, error: '"notAchievable" must be a list' };
    for (const n of o.notAchievable) {
      if (!isObj(n) || !isStr(n.need) || n.need.trim() === '' || !isStr(n.missingCapability) || n.missingCapability.trim() === '') return { ok: false, error: 'every "notAchievable" entry needs a "need" and the "missingCapability"' };
      if (n.criterion !== undefined && !Number.isInteger(n.criterion)) return { ok: false, error: '"criterion" of a notAchievable entry must be a number' };
      notAchievable.push({ need: n.need.trim(), missingCapability: n.missingCapability.trim(), ...(n.criterion !== undefined ? { criterion: n.criterion as number } : {}) });
    }
  }
  let items: PlanItem[];
  if (subPlans) {
    for (const s of subPlans) if (s.items.length === 0 && !creates.some((c) => c.subPlan === s.id)) return { ok: false, error: `sub-plan ${s.id} has no items and nothing to create` };
    items = subPlans.flatMap((s) => s.items);
  } else if (Array.isArray(o.items) && o.items.length === 0 && (creates.length > 0 || notAchievable.length > 0 || (Array.isArray(o.handovers) && o.handovers.length > 0))) items = [];
  else {
    const its = parsedItems(o.items, '');
    if (!its.ok) return its;
    items = its.value;
  }
  if (!Array.isArray(o.criteriaMapping)) return { ok: false, error: '"criteriaMapping" must be a list' };
  const criteriaMapping: StructuredPlan['criteriaMapping'] = [];
  for (const m of o.criteriaMapping) {
    if (!isObj(m) || !Number.isInteger(m.criterion) || !strArray(m.items)) return { ok: false, error: 'every "criteriaMapping" entry needs a numeric "criterion" and a list of item ids' };
    criteriaMapping.push({ criterion: m.criterion as number, items: m.items });
  }
  if (!strArray(o.capabilities)) return { ok: false, error: '"capabilities" must be a list of names' };
  if (!strArray(o.risks)) return { ok: false, error: '"risks" must be a list of text' };
  const kept: ProtectedFile[] = [];
  if (o.protected !== undefined) {
    if (!Array.isArray(o.protected)) return { ok: false, error: '"protected" must be a list of {"path","repo","why"}' };
    for (const f of o.protected) {
      if (!isObj(f) || !isStr(f.path) || !f.path.trim()) return { ok: false, error: 'every "protected" entry needs a "path"' };
      kept.push({ path: f.path.trim(), ...(isStr(f.repo) && f.repo.trim() ? { repo: f.repo.trim() } : {}), ...(isStr(f.why) && f.why.trim() ? { why: f.why.trim() } : {}) });
    }
  }
  const handovers: PlanHandover[] = [];
  if (o.handovers !== undefined) {
    if (!Array.isArray(o.handovers)) return { ok: false, error: '"handovers" must be a list of {"title","what","why","criterion"}' };
    for (const h of o.handovers) {
      if (!isObj(h) || !isStr(h.title) || !h.title.trim() || !isStr(h.what) || !h.what.trim() || !isStr(h.why) || !h.why.trim()) return { ok: false, error: 'every "handovers" entry needs a "title", a "what" and a "why"' };
      if (!Number.isInteger(h.criterion)) return { ok: false, error: '"criterion" of a handovers entry must be a number' };
      handovers.push({ title: h.title.trim(), what: h.what.trim(), why: h.why.trim(), criterion: h.criterion as number });
    }
  }
  return { ok: true, value: { plan: o.plan, items, ...(subPlans ? { subPlans } : {}), ...(creates.length ? { creates } : {}), ...(provision ? { provision } : {}), ...(notAchievable.length ? { notAchievable } : {}), criteriaMapping, capabilities: o.capabilities, risks: o.risks, ...(kept.length ? { protected: kept } : {}), ...(handovers.length ? { handovers } : {}) } };
}

// ------------------------------------------------------------------------------------------------------------------ the checks (verify)

/** The agent file's section called `## <name> mode ...`: the instructions of one pipeline call. Undefined when it is not there. */
function modeSection(agentFile: string, name: string): string | undefined {
  const lines = agentFile.split(/\r?\n/);
  const at = lines.findIndex((l) => new RegExp(`^## ${name} mode`).test(l));
  if (at < 0) return undefined;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim() || undefined;
}
/** The "Plan mode" section of `agents/jobs-planner.agent.md`: the instructions of the planning call. */
export const planModeInstructions = (agentFile: string): string | undefined => modeSection(agentFile, 'Plan');
/** The "Dispute mode" section: the instructions of the Planner's dispute call. */
export const disputeModeInstructions = (agentFile: string): string | undefined => modeSection(agentFile, 'Dispute');

export const WORKFLOW_RULE = 'workflow-change-asks';
/** Under `.github/workflows/` or `.github/actions/` (case-insensitive, either slash). */
export const isWorkflowPath = (p: string): boolean => /^(?:\.\/)?\.github\/(?:workflows|actions)\//i.test(p.trim().split(String.fromCharCode(92)).join('/'));

/** A repository-relative path: not absolute, no drive, never climbing out with `..`. */
function safeRelative(p: string): boolean {
  const n = p.replace(/\\/g, '/');
  if (n === '' || n.startsWith('/') || /^[a-zA-Z]:/.test(n) || isAbsolute(p)) return false;
  return !n.split('/').some((s) => s === '..');
}

const list = (xs: string[]): string => xs.map((x) => `"${x}"`).join(', ');

/** The sub-plans the checks run over: the plan's own sub-plans, or the plan itself as ONE sub-plan. */
export function effectiveSubPlans(p: StructuredPlan): SubPlan[] {
  return p.subPlans ?? [{ id: 'main', dependsOn: [], agent: DEFAULT_PICK, model: DEFAULT_PICK, items: p.items, capabilities: p.capabilities, criteria: [...new Set(p.items.map((i) => i.criterion))] }];
}

/** Sub-plan ids reachable by following `dependsOn` from `id` (transitively). */
function ancestorsOf(id: string, byId: Map<string, SubPlan>): Set<string> {
  const out = new Set<string>();
  const walk = (x: string): void => {
    for (const d of byId.get(x)?.dependsOn ?? []) if (!out.has(d)) (out.add(d), walk(d));
  };
  walk(id);
  return out;
}

/** The deterministic plan checks, applied to EACH sub-plan. Every finding is under the rule `plan-checks`. */
export async function planChecks(p: StructuredPlan, env: PlanEnv): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (text: string): void => void out.push({ check: PLAN_CHECKS_RULE, text });
  const subs = effectiveSubPlans(p);
  const multi = p.subPlans !== undefined;
  const allItems = subs.flatMap((s) => s.items);
  // 13.2: files resolved in code
  const missing: string[] = [];
  const existsButNew: string[] = [];
  for (const it of allItems) {
    for (const f of it.files) {
      const label = f.repo ? `${f.repo}: ${f.path}` : f.path;
      const found = safeRelative(f.path) ? await env.fileExists(f.repo, f.path.replace(/\\/g, '/')).catch(() => false) : false;
      if (!safeRelative(f.path)) missing.push(`${label} (not a path inside the repository)`);
      else if (f.new === true && found) existsButNew.push(label);
      else if (f.new !== true && !found) missing.push(label);
    }
  }
  if (missing.length > 0) add(`13.2: these files are not in the repository and are not marked new: ${missing.join('; ')}. Name a file that exists, or mark it "new": true.`);
  if (existsButNew.length > 0) add(`13.2: these files are marked new but already exist (already exists): ${existsButNew.join('; ')}. Plan a change to the existing file, or choose a new name.`);
  // 13.3: every item cites a criterion, every criterion is mapped (across all the sub-plans)
  if (env.criteriaCount > 0) {
    const n = env.criteriaCount;
    for (const s of subs) {
      for (const it of s.items) {
        if (it.criterion < 1) add(`13.3: item ${it.id} cites no criterion (cite one of 1 to ${n}).`);
        else if (it.criterion > n) add(`13.3: item ${it.id} cites criterion ${it.criterion}, but there are only ${n}.`);
        else if (multi && !s.criteria.includes(it.criterion)) add(`13.3: item ${it.id} serves criterion ${it.criterion}, which sub-plan ${s.id} does not list in its "criteria".`);
      }
    }
    const ids = new Set(allItems.map((i) => i.id));
    const mapped = new Set<number>();
    for (const m of p.criteriaMapping) {
      for (const id of m.items) if (!ids.has(id)) add(`13.3: criteriaMapping names unknown item ${id}.`);
      if (m.criterion < 1 || m.criterion > n) add(`13.3: criteriaMapping lists criterion ${m.criterion}, but there are only ${n}.`);
      else if (m.items.some((id) => ids.has(id))) mapped.add(m.criterion);
    }
    // a criterion is also covered by something created for it, or stated as not achievable (that plan goes to Needs you, never planned around)
    for (const c of p.creates ?? []) if (c.criterion >= 1 && c.criterion <= n) mapped.add(c.criterion);
    for (const x of p.notAchievable ?? []) if (x.criterion !== undefined) mapped.add(x.criterion);
    // Or by follow-up tickets handed over to PO mode
    for (const h of p.handovers ?? []) {
      if (h.criterion < 1 || h.criterion > n) add(`handovers: "${h.title}" cites criterion ${h.criterion}, but there are only ${n}.`);
      else mapped.add(h.criterion);
    }
    for (let c = 1; c <= n; c++) if (!mapped.has(c)) add(`13.3: criterion ${c} is not covered by any item, create or handover (if no available tool can do it, say so in "notAchievable" with the missing capability).`);
  }
  // a workflow is an EDIT that needs repo.workflow: it runs on CI with the repository's secrets
  const wfFiles: string[] = [];
  for (const s of subs) {
    if (s.capabilities.includes('repo.workflow')) continue;
    for (const it of s.items) for (const f of it.files) if (isWorkflowPath(f.path)) wfFiles.push(`${f.repo ? `${f.repo}: ` : ''}${f.path}${multi ? ` (sub-plan ${s.id})` : ''}`);
  }
  if (wfFiles.length > 0) out.push({ check: WORKFLOW_RULE, text: `these files are GitHub Actions workflow files, and a workflow runs on CI with the repository's secrets, so the plan must declare the capability "repo.workflow" for the work that changes them: ${wfFiles.join('; ')}.` });
  // playbooks: the risky work of an item (a workflow file, a migration file) needs its playbook fields, each non-empty; a migration also needs the db.migration capability
  const dbFiles: string[] = [];
  for (const s of subs) {
    for (const it of s.items) {
      const caps: string[] = [];
      if (it.files.some((f) => isWorkflowPath(f.path))) caps.push('repo.workflow');
      if (it.files.some((f) => isMigrationPath(f.path))) caps.push('db.migration');
      for (const cap of caps) {
        const miss = missingFields(cap, it.playbook);
        if (miss.length > 0) add(`playbook ${cap}: item ${it.id}${multi ? ` (sub-plan ${s.id})` : ''} is missing the required field(s): ${miss.join(', ')}.`);
      }
      if (caps.includes('db.migration') && !s.capabilities.includes('db.migration')) for (const f of it.files) if (isMigrationPath(f.path)) dbFiles.push(`${f.repo ? `${f.repo}: ` : ''}${f.path}${multi ? ` (sub-plan ${s.id})` : ''}`);
    }
  }
  if (dbFiles.length > 0) add(`these files are database migrations, so the plan must declare the capability "db.migration" for the work that changes them: ${dbFiles.join('; ')}.`);
  // capabilities, per sub-plan (and the plan's own list): the closed list, never 'ungranted'
  const unknown = [...new Set([...p.capabilities, ...subs.flatMap((s) => s.capabilities)].filter((c) => !isCapability(c)))];
  if (unknown.length > 0) add(`capabilities: ${list(unknown)} ${unknown.length === 1 ? 'is' : 'are'} not on the closed list (${CAPABILITIES.join(', ')}); "ungranted" is a door for the person, never a capability.`);
  // A file the plan keeps as it is cannot also be one an item changes
  const norm = (x: string): string => normPlanPath(x);
  const both = (p.protected ?? []).filter((k) => subs.some((s) => s.items.some((it) => it.files.some((f) => norm(f.path) === norm(k.path) && (!k.repo || !f.repo || k.repo.toLowerCase() === f.repo.toLowerCase())))));
  if (both.length > 0) add(`protected: ${list(both.map((k) => (k.repo ? `${k.repo}: ${k.path}` : k.path)))} ${both.length === 1 ? 'is' : 'are'} kept as ${both.length === 1 ? 'it is' : 'they are'} and changed by an item at the same time: drop ${both.length === 1 ? 'it' : 'them'} from "protected", or from the items.`);
  // A protected path that is not a file of the repository guards nothing: the person sees it here, never a guard that silently matches nothing
  const unseen: string[] = [];
  for (const k of p.protected ?? []) {
    const found = safeRelative(k.path) ? await env.fileExists(k.repo, k.path.replace(/\\/g, '/')).catch(() => false) : false;
    if (!found) unseen.push(k.repo ? `${k.repo}: ${k.path}` : k.path);
  }
  if (unseen.length > 0) add(`protected: ${list(unseen)} ${unseen.length === 1 ? 'is' : 'are'} not in the repository, so nothing would be kept as it is. Name the exact path of an existing file (check its spelling and case), or drop the entry.`);
  // A writer is one call with no tool loop, so a read it is "given" never comes back to it: the plan reads first or says what is missing
  const reads = [...new Set([...p.capabilities, ...subs.flatMap((s) => s.capabilities)].filter((c) => OUTSIDE_READS.includes(c)))];
  if (reads.length > 0) add(`capabilities: ${list(reads)}: the writers cannot read outside systems (each answers in one pass from the files and the research it is given, and runs no tool before it answers), so no step may read first and decide later. Use the facts already in the research; for a fact it does not hold, add a notAchievable entry (missingCapability "${reads[0]} before planning") so J.O.B.S asks the person for it.`);
  // sub-plans: agent, model, dependency order, one writer per worktree, the instance cap
  if (multi) {
    const byId = new Map(subs.map((s) => [s.id, s] as const));
    const unknownAgents = [...new Set(subs.map((s) => s.agent).filter((a) => a !== DEFAULT_PICK && !WRITER_SLOTS.includes(a) && !(env.agents ?? []).includes(a)))];
    if (unknownAgents.length > 0) add(`sub-plans: agent ${list(unknownAgents)} is not a step slot or in the roster (slots: ${WRITER_SLOTS.join(', ')}; roster: ${(env.agents ?? []).join(', ') || 'none'}); use "Default" for the J.O.B.S default.`);
    const unknownModels = [...new Set(subs.map((s) => s.model).filter((m) => m !== DEFAULT_PICK && !(env.models ?? []).includes(m)))];
    if (unknownModels.length > 0) add(`sub-plans: model ${list(unknownModels)} is not in the probed model list (${(env.models ?? []).join(', ') || 'none probed'}); use "Default" for the J.O.B.S default.`);
    let broken = false;
    for (const s of subs) {
      for (const d of s.dependsOn) if (!byId.has(d)) (add(`sub-plans: ${s.id} depends on unknown sub-plan ${d}.`), (broken = true));
    }
    const cyclic = subs.filter((s) => ancestorsOf(s.id, byId).has(s.id)).map((s) => s.id);
    if (cyclic.length > 0) (add(`sub-plans: dependsOn has a cycle through ${cyclic.join(', ')}; it must be an acyclic order.`), (broken = true));
    if (!broken) {
      // one writer per worktree: two sub-plans on the same repository must be ordered by dependsOn
      const anc = new Map(subs.map((s) => [s.id, ancestorsOf(s.id, byId)] as const));
      for (let i = 0; i < subs.length; i++) {
        for (let j = i + 1; j < subs.length; j++) {
          const a = subs[i]!;
          const c = subs[j]!;
          if ((a.repo ?? '') !== (c.repo ?? '')) continue;
          if (!anc.get(a.id)!.has(c.id) && !anc.get(c.id)!.has(a.id)) add(`sub-plans: ${a.id} and ${c.id} work in the same repo (${a.repo ?? 'the primary one'}), so they share a worktree and must be ordered by dependsOn, never parallel.`);
        }
      }
    }
  }
  // creates: made with the catalogue's tools; the creating sub-plan declares the tool's capability; every create serves a criterion
  const subById = new Map(subs.map((s) => [s.id, s] as const));
  for (const c of p.creates ?? []) {
    const label = `create "${c.kind}" via ${c.tool}${c.operation ? ` (${c.operation})` : ''}`;
    const entry = CATALOGUE.find((e) => e.kind === 'tool' && e.id === c.tool);
    if (!entry) {
      add(`creates: ${label}: "${c.tool}" is not a tool in the catalogue.`);
      continue;
    }
    if (entry.capability === 'ungranted') {
      add(`creates: ${label}: "${c.tool}" is ungranted (a door for the person), so no plan can use it.`);
      continue;
    }
    const owner = subById.get(c.subPlan ?? (multi ? '' : 'main'));
    if (!owner) add(`creates: ${label} names ${c.subPlan ? `unknown sub-plan ${c.subPlan}` : 'no sub-plan'}.`);
    else if (!owner.capabilities.includes(entry.capability)) add(`creates: ${label}: sub-plan ${owner.id} does not declare the capability "${entry.capability}" this tool needs.`);
    const miss = missingFields(entry.capability, c.playbook);
    if (miss.length > 0) add(`playbook ${entry.capability}: ${label} is missing the required field(s): ${miss.join(', ')}.`);
    if (entry.capability === 'aws.write' && !c.operation) add(`creates: ${label} must name the AWS operation (for example ecs:CreateService); it is checked again before it runs.`);
    if (env.criteriaCount > 0 && (c.criterion < 1 || c.criterion > env.criteriaCount)) add(`creates: ${label} cites criterion ${c.criterion}, but there are ${env.criteriaCount} (cite one of 1 to ${env.criteriaCount}).`);
  }
  // A provision block must say which ticket requirement a NEW repository serves (a criterion, or with no written criteria the requirement in the ticket's words), and its sub-plan must declare repo.provision
  for (const r of p.provision?.repos ?? []) {
    const label = `provision of ${repoLabel(r.spec)}`;
    const cited = env.criteriaCount > 0 ? r.criterion !== undefined && r.criterion >= 1 && r.criterion <= env.criteriaCount : !!r.requirement;
    const how = env.criteriaCount > 0 ? `cite the criterion, 1 to ${env.criteriaCount}, that needs it` : 'there are no written criteria, so quote the ticket\'s own requirement in "requirement"';
    if (!cited) add(`provision: ${label} names no ticket requirement for the new repository (${how}); a repository is never created without one.`);
    if (!subs.some((s) => s.capabilities.includes('repo.provision')) && !p.capabilities.includes('repo.provision')) add(`provision: ${label} needs the capability "repo.provision" declared by the sub-plan that does it.`);
  }
  // no code blocks
  if (/```|~~~/.test(p.plan) || p.risks.some((r) => /```/.test(r))) add('the plan holds a code block: describe the change in words, do not write code.');
  return out;
}

// ------------------------------------------------------------------------------------------------------------------ destructive migrations and the dev hand-off

export const DESTRUCTIVE_DB_RULE = 'destructive-db-change-asks';

/** The migration items of the plan that lose data or cannot be undone (their own playbook says so): the person confirms these at push time (rule `destructive-db-change-asks`; the consent comes with B8b/B8c). */
export function destructiveMigrations(p: StructuredPlan): string[] {
  const out: string[] = [];
  for (const s of effectiveSubPlans(p)) {
    for (const it of s.items) {
      if (!it.files.some((f) => isMigrationPath(f.path))) continue;
      const loses = /^\s*yes\b/i.test(it.playbook?.dataLoss ?? '');
      const irreversible = /^\s*no\b/i.test(it.playbook?.reversible ?? '');
      if (loses || irreversible) out.push(`${it.id}: ${it.files.filter((f) => isMigrationPath(f.path)).map((f) => f.path).join(', ')} (${[loses ? 'data loss' : '', irreversible ? 'not reversible' : ''].filter(Boolean).join(', ')})`);
    }
  }
  return out;
}

/** The sub-plan's toolset: `toolsFor` over its declared (valid) capabilities, with the playbook fields of its items and creates. */
function toolsetOf(s: SubPlan, creates: readonly PlanCreate[], isOnly: boolean): Toolset {
  const tools = toolsFor(s.capabilities.filter((c) => isCapability(c)), CATALOGUE).map((e) => ({ id: e.id, ...(e.description ? { description: e.description } : {}), ...(e.inputSchema ? { inputSchema: e.inputSchema } : {}) }));
  const playbooks: Toolset['playbooks'] = [];
  for (const it of s.items) {
    if (!it.playbook) continue;
    const caps = [...(it.files.some((f) => isWorkflowPath(f.path)) ? ['repo.workflow'] : []), ...(it.files.some((f) => isMigrationPath(f.path)) ? ['db.migration'] : [])];
    for (const capability of caps) playbooks.push({ source: `item ${it.id}`, capability, fields: it.playbook });
  }
  for (const c of creates) {
    if (!c.playbook || (c.subPlan ?? 'main') !== s.id && !(isOnly && c.subPlan === undefined)) continue;
    const cap = CATALOGUE.find((e) => e.kind === 'tool' && e.id === c.tool)?.capability;
    if (cap && cap !== 'ungranted' && playbookFor(cap)) playbooks.push({ source: `create ${c.kind} via ${c.tool}`, capability: cap, fields: c.playbook });
  }
  return { tools, playbooks };
}

/** The accepted plan with each sub-plan's resolved toolset (computed here, in code): what Development (B8c) reads. */
export function withToolsets(p: StructuredPlan): StructuredPlan {
  const creates = p.creates ?? [];
  if (p.subPlans) return { ...p, subPlans: p.subPlans.map((s) => ({ ...s, toolset: toolsetOf(s, creates, false) })) };
  return { ...p, toolset: toolsetOf(effectiveSubPlans(p)[0]!, creates, true) };
}

// ------------------------------------------------------------------------------------------------------------------ the repo search

/** Does `path` exist as a FILE in the run's repositories? `repo` narrows it to one (case-insensitive); unset, any repository answers. A path outside the repository never does. */
export async function existsInRoots(roots: readonly { repo: string; root: string }[], repo: string | undefined, path: string): Promise<boolean> {
  if (!safeRelative(path)) return false;
  const pool = repo ? roots.filter((r) => r.repo.toLowerCase() === repo.toLowerCase()) : roots;
  for (const r of pool) {
    const base = resolve(r.root);
    const full = resolve(join(base, path));
    if (full !== base && !full.startsWith(base.endsWith(sep) ? base : base + sep)) continue;
    try {
      if ((await stat(full)).isFile()) return true;
    } catch {
      // not there: try the next repository
    }
  }
  return false;
}

// ------------------------------------------------------------------------------------------------------------------ the catalogue the Planner is given

const MAX_TOOLS_SHOWN = 40;

/** The read capabilities of outside systems: useful to a chat agent, never to a writer (one call, no tool loop). */
export const OUTSIDE_READS: readonly string[] = ['aws.read', 'jira.read', 'confluence.read', 'itsm.read', 'github.read'];

/** The capabilities and, for each, the tools it opens: loaded by code from the typed catalogue (deterministic), never chosen by a model. */
export function capabilityCatalogue(): string {
  const lines = CAPABILITIES.map((cap) => {
    if (cap === 'submit') return `- ${cap}: (always granted: it is how a session hands in its answer)`;
    const tools = toolsFor([cap], CATALOGUE).map((e) => e.id).filter((id) => id !== 'jobs_submit');
    const shown = tools.slice(0, MAX_TOOLS_SHOWN).join(', ');
    return `- ${cap}: ${tools.length > 0 ? `${shown}${tools.length > MAX_TOOLS_SHOWN ? `, and ${tools.length - MAX_TOOLS_SHOWN} more` : ''}` : '(no tool yet; the writer edits the worktree through the pipeline)'}`;
  });
  return lines.join('\n');
}

// ------------------------------------------------------------------------------------------------------------------ the contract

export interface StructuredPlanInput extends PlanInput {
  /** The refusals of the previous answer (a re-plan): each one a line. */
  refusals?: string[];
  /** The capability catalogue (default: `capabilityCatalogue()`). */
  catalogue?: string;
  /** The roster's agent ids and the probed Copilot model names, as code loaded them: what `subPlans` may name. */
  agents?: readonly string[];
  models?: readonly string[];
}

export function structuredPlanPrompt(input: StructuredPlanInput): string {
  const n = input.criteria.length;
  return [
    planPrompt(input),
    'ANSWER SHAPE. Answer with ONE JSON object and nothing else. The markdown plan described above goes in its "plan" string; the rest is the plan as data that code checks:',
    '{"plan":"## Files\\n...(the markdown plan)","items":[{"id":"a","files":[{"path":"src/x.ts"},{"path":"src/y.ts","new":true}],"criterion":1}],"criteriaMapping":[{"criterion":1,"items":["a"]}],"capabilities":["read.worktree","edit.worktree"],"risks":["..."]}',
    `- items: the work, each with its files and the ONE criterion it serves${n > 0 ? ` (a number from 1 to ${n}, as numbered under "Acceptance criteria")` : ' (there are no written criteria: use 0 and the ticket\'s own request)'}. A file that exists in the repository is named by its path inside it; a file to create has "new": true. A name that is not a real file and not marked new is refused. With several repositories, give each file's "repo".`,
    `- criteriaMapping: every criterion${n > 0 ? ` (1 to ${n})` : ''} mapped to the item ids that satisfy it. Do not add work no criterion asks for.`,
    '- capabilities: ONLY what this run needs, from the closed list below (code gives the writers exactly these tools and nothing else). Never invent a name. Never declare a read of an outside system (' + OUTSIDE_READS.join(', ') + '): no step after you can read and then decide.',
    '- OUTSIDE FACTS: the writers answer in ONE pass and run no tool before they answer, so every fact from AWS, Jira, Confluence, ServiceNow or GitHub that the change depends on must already be in the research above, and you write it into the plan. Never plan a step that reads first and changes something depending on what it finds. If a needed fact is not in the research (the live configuration of a resource, a finding list, an account), add a notAchievable entry naming it: J.O.B.S stops and asks the person, who brings it back with a re-plan.',
    '- risks: what could go wrong or is unclear (an empty list is "none found").',
    '- protected (optional): files the change must keep as they are, such as a change already made by hand that is only to be reviewed: [{"path":"deployment/ecs.yaml","repo":"acme/api","why":"made by hand; review only"}]. A writer that edits one is held for the person, who approves or refuses that edit. Do not list a file an item changes.',
    '- No code blocks anywhere in the plan: describe the change in words.',
    '- subPlans (optional; absent means the whole plan is ONE sub-plan): when the work is best done by several agents, give each its own entry {"id","repo"|"part","dependsOn":[ids],"agent","model","items":[...],"capabilities":[...],"criteria":[numbers it serves]}. Every file, item, criterion and capability rule above applies to EACH sub-plan, and every criterion must be covered across them. dependsOn must be acyclic; two sub-plans on the same repository share a worktree and MUST be ordered by dependsOn, never parallel; there is no limit on how many sub-plans a plan has (the conductor runs at most ' + INSTANCE_CAP + ' at a time and queues the rest in dependency order). When you use subPlans the top-level "items" are not read.',
    `- agent: a step slot (${WRITER_SLOTS.join(', ')}), a roster agent id (${(input.agents ?? []).join(', ') || 'none'}), or "Default" for the J.O.B.S default. model: one of the probed models (${(input.models ?? []).join(', ') || 'none probed'}), or "Default". A name that is not listed is refused. The person's own pick of a model or agent for a step, when they set one, overrides your choice, so choose only where it matters.`,
    '- creates (optional): when the ticket needs something CREATED, use the tools in the catalogue below to make it happen: each {"kind":"what","tool":"<a tool id from the catalogue>","operation":"ecs:CreateService (AWS tools only)","spec":{...},"criterion":1,"subPlan":"<sub-plan id, or main>"}. The sub-plan that does it must declare the capability that tool needs, and the create cites the criterion it serves. A tool not in the catalogue is refused. Every AWS create is checked again before it runs (the allow-list, then the plan, and the person for prod), so name the exact operation.',
    '- handovers (optional): when the ticket asks for FOLLOW-UP tickets (work to be done later, by another ticket), never plan to create them in Jira: hand each to the Product Owner as {"title":"short ticket title","what":"what the follow-up must do","why":"why it is needed, from this ticket\'s findings","criterion":1}. J.O.B.S puts each one in PO mode as a local draft (nothing is written to Jira; the PO refines and creates it), and the criterion is met by that hand-off.',
    '- notAchievable (optional): if the ticket needs something NO tool below can do, do not leave it out and do not plan around it: list it as {"need":"what","missingCapability":"what would be needed","criterion":1}. J.O.B.S then stops and asks the person. Every criterion must be covered by an item, a create, a handover or a notAchievable entry. An outcome only seen AFTER delivery (a workflow run on the merged code, re-running a failed job, a nightly or scheduled job, a deploy) is not notAchievable: plan the change that makes it pass, and name that outcome in "risks" as "Verified after delivery: ...": the person checks it once the change is delivered.',
    '- provision (optional): when the ticket needs a NEW repository, declare it as data, never as commands: {"repos":[{"owner":"acme","name":"new-svc","visibility":"private","description":"...","likeRepo":"acme/reference-svc (an existing repository whose settings are copied into every field you leave unset)","teams":[],"labels":[],"environments":[],"secretNames":["NAMES_ONLY"],"branchProtection":{"branch":"main","requiredReviews":1,"requiredChecks":[]},"topics":[],"mergeOptions":{},"criterion":1}]}. Each entry MUST cite the ticket criterion (or, with no written criteria, a "requirement" quoting the ticket) that needs the repository, and the sub-plan that does it declares "repo.provision". It is private unless the ticket says otherwise; secret VALUES have no field. Nothing runs before the person approves the plan, and the repository is created only after one more approval of its own.',
    'PLAYBOOKS: for every create, and for every item that edits a GitHub workflow or a database migration, add a "playbook" object with ALL the required fields of that capability, each non-empty (a plan missing one is refused). You gather and decide here; Development only executes, so say what, where and why, and hand it the tool:',
    playbooksPrompt(),
    'Capabilities (the closed list, with the tools each opens):',
    input.catalogue ?? capabilityCatalogue(),
    ...(input.refusals?.length ? ['Your previous answer was refused by the plan checks. Fix every refusal below and answer again in full:', ...input.refusals.map((r) => `- ${r}`)] : []),
  ].join('\n');
}

/** The Planner's contract. `env` carries the repo search and the criteria count the checks need. */
export function makePlanContract(env: PlanEnv): ActionContract<StructuredPlanInput, StructuredPlan> {
  return {
    id: 'planning',
    version: 1,
    kind: 'call',
    inputs: structuredPlanPrompt,
    capabilities: [],
    output: { parse: parseStructuredPlan },
    verify: (o) => planChecks(o, env),
    gates: ['plan-approve'],
    writes: [],
    limits: { maxTurns: 1, maxToolCalls: 0, maxTokens: 60_000, wallMs: 300_000 },
    recommendedModel: 'plan',
  };
}

// ------------------------------------------------------------------------------------------------------------------ the planner over runner.call

export interface RunnerPlanAsk extends PlanAsk {
  /** The Planner agent file's text (the instructions), read per run so an edit takes effect. Absent or empty: the input alone. */
  instructions?(): Promise<string | undefined>;
  /** Where the run's action record is kept (absent: not recorded). */
  record?(key: string): ActionRecorder | undefined;
  killed?(): string | undefined;
}

/** Never throws. One call; on a refusal (or a malformed answer) ONE re-plan with the reasons; then `{ ok: false }` (a refusal carries `refused`: the session stops at Needs you). */
export function createRunnerPlanner(deps: RunnerPlanAsk): PlanPort {
  return {
    async generate(input, env): Promise<PlanResult> {
      const rules = input.routingRules ?? capRoutingRules(deps.routingRules?.(input.key));
      const cut = routingRulesNote(rules, `plan of ${input.key}`);
      if (cut) deps.trace?.(cut);
      const e: PlanEnv = env ?? { criteriaCount: input.criteria.length, fileExists: async () => true };
      if (!env) deps.trace?.(`[jobs-devagent] plan: no repository search is wired, so the files of the plan of ${input.key} were NOT resolved (13.2 skipped)`);
      const contract = makePlanContract(e);
      const catalogue = capabilityCatalogue();
      const instructions = (await deps.instructions?.().catch(() => undefined)) ?? undefined;
      const record = deps.record?.(input.key);
      const ports: CallPorts = {
        ask: async (prompt) => deps.ask(prompt),
        scan: (text) => deps.scan(text),
        ...(deps.killed ? { killed: deps.killed } : {}),
        ...(record ? { record } : {}),
      };
      let refusals: string[] | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await runCall(contract, { ...input, ...(rules ? { routingRules: rules } : {}), catalogue, ...(e.agents ? { agents: e.agents } : {}), ...(e.models ? { models: e.models } : {}), ...(refusals ? { refusals } : {}) }, ports, { runId: input.key, ticket: input.key }, { action: attempt === 0 ? 'plan' : 'replan', ...(instructions ? { instructions } : {}) });
        if (r.ok && r.value.notAchievable?.length) {
          // What is only seen after delivery goes with the plan as the person's check; the run stops only for work no tool can do.
          const later = r.value.notAchievable.filter(afterDelivery);
          const blocking = r.value.notAchievable.filter((n) => !afterDelivery(n));
          const hasWork = r.value.items.length > 0 || (r.value.subPlans?.length ?? 0) > 0 || (r.value.creates?.length ?? 0) > 0;
          if (blocking.length || !hasWork) return { ok: false, reason: `the Planner says ${(blocking.length ? blocking : later).length} need(s) of the ticket cannot be done with the tools available`, notAchievable: blocking.length ? blocking : later };
          deps.trace?.(`[jobs-devagent] plan: ${later.length} outcome(s) can only be seen after delivery; they go with the plan as the person's check, not as a stop: ${later.map((n) => n.need).join('; ').slice(0, 300)}`);
          const { notAchievable: _later, ...rest } = r.value;
          const value = { ...rest, plan: withAfterDelivery(r.value.plan, later), risks: [...r.value.risks, ...later.map((n) => `Verified after delivery: ${n.need}`)] };
          for (const w of r.warned) deps.trace?.(`[jobs-devagent] plan: used although ${w.check} said: ${w.text}`);
          return { ok: true, text: value.plan.trim(), structured: withToolsets(value), ...(r.model ? { model: r.model } : {}), ...(r.note ? { note: r.note } : {}) };
        }
        if (r.ok) {
          for (const w of r.warned) deps.trace?.(`[jobs-devagent] plan: used although ${w.check} said: ${w.text}`);
          return { ok: true, text: r.value.plan.trim(), structured: withToolsets(r.value), ...(r.model ? { model: r.model } : {}), ...(r.note ? { note: r.note } : {}) };
        }
        const why = r.kind === 'refused' ? (r.findings ?? []).map((f) => f.text) : [`your answer was not the plan JSON: ${r.reason}`];
        if (r.kind !== 'refused' && r.kind !== 'malformed') return { ok: false, reason: r.reason };
        if (attempt === 1) return r.kind === 'refused' ? { ok: false, reason: `the plan checks refused the plan twice: ${why.join(' ')}`, refused: why } : { ok: false, reason: `the model answered twice, but not in the shape of a plan (${r.reason})` };
        deps.trace?.(`[jobs-devagent] plan: ${r.kind === 'refused' ? 'refused by the plan checks' : 'malformed'}; one re-plan with the reasons: ${why.join(' ').slice(0, 300)}`);
        refusals = why;
      }
      return { ok: false, reason: 'the planner did not answer' };
    },
    ...(deps.save ? { save: deps.save } : {}),
  };
}
