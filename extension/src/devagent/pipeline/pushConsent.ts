// The consent wording at push time, shared by the pipeline's Commit and Push gate and the J.O.B.S chat push (adhoc/chatPush.ts). A change that touches a GitHub
// workflow (rule `workflow-change-asks`: it runs with the repository's CI secrets) or carries a destructive database migration (rule `destructive-db-change-asks`, from
// `destructiveMigrations(plan)`) is asked about in words that name what is at stake. Both rules are Enforce by default, so the question carries a guard no automatic answer passes
// (autonomy never answers it); set to Warn by the person, the wording is still shown but the guard is left off.

import { hardlines } from '../../hardlines/index.js';
import { destructiveMigrations, DESTRUCTIVE_DB_RULE, isWorkflowPath, WORKFLOW_RULE, type PlanItem, type StructuredPlan } from './planContract.js';
import { effectiveSubPlans } from './planContract.js';
import { isMigrationPath } from '../../contract/playbooks.js';

export interface PushConsent {
  /** The wording for the question (the card). */
  text: string;
  /** The guard text for the approval port: set when any rule is Enforce, empty when every one is set to Warn. */
  guard: string;
  /** True when a guard applies: an automatic yes must be refused. */
  enforced: boolean;
  rules: string[];
  /** Set when a workflow file is in the change and NO plan item covers it (rule `workflow-change-asks`, Enforce): the push is REFUSED with this text, never asked. Unset under Warn. */
  refusal?: string;
}

const norm = (p: string): string => p.trim().split(String.fromCharCode(92)).join('/').replace(/^\.\//, '');

/** The consent for a change, or undefined when it touches no workflow and no destructive migration. `changed` is the list of files of the change (paths in the repository). */
const LEAVE_ALONE = /\b(?:do not|don['’]t|never|must not|should not|without)\s+(?:touch|chang|edit|modify|alter|updat)|\bleave\b.*\b(?:alone|as (?:it|they) (?:is|are)|untouched|unchanged)\b/i;

/**
 */
export function pushConsent(plan: StructuredPlan | undefined, changed: readonly string[], namedIn: readonly string[] = []): PushConsent | undefined {
  const files = changed.map(norm);
  const items: PlanItem[] = plan ? effectiveSubPlans(plan).flatMap((s) => s.items) : [];
  const blocks: string[] = [];
  const guards: string[] = [];
  const rules: string[] = [];
  let enforced = false;
  let refusal: string | undefined;
  const enforce = (rule: string, where: string): boolean => hardlines.check(rule, where) === 'refuse';
  // a sentence that says to leave a file alone names it, but gives no permission to change it
  const said = namedIn.join('\n').split(String.fromCharCode(92)).join('/').split(/\n|(?<=[.!?;])\s+/).filter((s) => !LEAVE_ALONE.test(s)).join('\n');
  const named = (f: string): boolean => said.includes(f) || (f.includes('/') && new RegExp(`(^|[\\s\`'"(/])${f.slice(f.lastIndexOf('/') + 1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s\`'",):])`).test(said));

  const workflows = files.filter((f) => isWorkflowPath(f));
  if (workflows.length > 0) {
    const lines = workflows.map((f) => {
      const pb = items.find((it) => it.files.some((x) => norm(x.path) === f))?.playbook;
      if (pb) return `${f} (secrets: ${pb.secrets ?? 'not stated'}; permissions: ${pb.permissions ?? 'not stated'}; triggers: ${pb.triggers ?? 'not stated'})`;
      return named(f) ? `${f} (named in the plan or a decision you approved for this job; no plan states its secrets or permissions: read the diff before you agree)` : `${f} (no plan names its secrets or permissions)`;
    });
    blocks.push(`This change touches a GitHub workflow. A workflow runs on CI with the repository's secrets and its token permissions, so check each one before you push:\n${lines.join('\n')}`);
    rules.push(WORKFLOW_RULE);
    // A consent that cannot name the secrets and permissions is not informed consent: a workflow change no plan covers is refused, and the way out is Back to Planning.
    const uncovered = workflows.filter((f) => !items.some((it) => it.files.some((x) => norm(x.path) === f)) && !named(f));
    if (uncovered.length > 0 && enforce(WORKFLOW_RULE, `a push that changes ${uncovered.join(', ')} with no plan covering it is refused`)) {
      refusal = `Nothing was pushed: this change touches a GitHub workflow that no plan covers (${uncovered.join(', ')}). A workflow runs on CI with the repository's secrets and permissions, and the plan has to name them before anyone can agree to it. Use Back to Planning so the plan covers it, then push again.`;
    }
    if (enforce(WORKFLOW_RULE, `a push that changes ${workflows.join(', ')} asks`)) (enforced = true), guards.push('changes a GitHub workflow');
  }

  const destructive = plan ? destructiveMigrations(plan) : [];
  if (destructive.length > 0) {
    const lines: string[] = [];
    for (const it of items) {
      if (!destructive.some((d) => d.startsWith(`${it.id}:`))) continue;
      for (const f of it.files) if (isMigrationPath(f.path) && files.includes(norm(f.path))) lines.push(`${norm(f.path)}: data loss: ${it.playbook?.dataLoss?.trim() || 'not stated'}; reversible: ${it.playbook?.reversible?.trim() || 'not stated'}`);
    }
    if (lines.length > 0) {
      blocks.push(`This change carries a destructive database migration. Say yes only if the data can go and you have the backup:\n${lines.join('\n')}`);
      rules.push(DESTRUCTIVE_DB_RULE);
      if (enforce(DESTRUCTIVE_DB_RULE, `a push with a destructive migration (${lines.length}) asks`)) (enforced = true), guards.push('destructive database change');
    }
  }
  if (blocks.length === 0) return undefined;
  return { text: blocks.join('\n\n'), guard: guards.join('; '), enforced, rules, ...(refusal ? { refusal } : {}) };
}
