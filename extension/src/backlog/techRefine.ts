//

export const FEASIBILITY = ['feasible', 'feasible-with-prerequisites', 'not-feasible', 'unclear'] as const;
export type Feasibility = (typeof FEASIBILITY)[number];

export const PREREQ_KINDS = ['ramp-up', 'repository', 'access', 'infrastructure', 'other-team', 'spike', 'other'] as const;
export type PrereqKind = (typeof PREREQ_KINDS)[number];

export const SIZES = ['S', 'M', 'L', 'XL'] as const;

export interface Prerequisite {
  kind: PrereqKind;
  what: string;
  /** True when it is a piece of work of its own (a ticket of its own is proposed, never created here). */
  ownTicket?: boolean;
}

export interface TechRefinement {
  key: string;
  /** The ticket's intended goal as the developers understood it, in one or two sentences (what is delivered, for whom, to what end). */
  goal: string;
  feasibility: Feasibility;
  summary: string;
  /** Where it fits: the components and services involved and the contracts between them. */
  architecture?: string;
  /** The code structure: which modules and files change, the patterns to follow, where new code goes. */
  approach?: string;
  blockers: string[];
  prerequisites: Prerequisite[];
  edgeCases: string[];
  risks: string[];
  questions: string[];
  size?: (typeof SIZES)[number];
  sizeWhy?: string;
}

const KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;
const MAX_ITEMS = 20;
const MAX_LINE = 400;

const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const lines = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => text(x, MAX_LINE)).filter(Boolean).slice(0, MAX_ITEMS) : []);

/** What a `jobs_techRefinement` call asks to record, or why it cannot be recorded. */
export function techRefinementOf(input: Record<string, unknown>): TechRefinement | { error: string } {
  const key = text(input.ticketKey, 40).toUpperCase();
  if (!KEY_RE.test(key)) return { error: 'Needs ticketKey, the Jira key of the ticket refined (for example ABC-123).' };
  const goal = text(input.goal, 600);
  if (!goal) return { error: "Needs goal: the ticket's intended goal as you understood it, in one or two sentences (what is delivered, for whom, to what end). The refinement checks everything needed to deliver it." };
  const feasibility = text(input.feasibility, 40) as Feasibility;
  if (!FEASIBILITY.includes(feasibility)) return { error: `Needs feasibility: one of ${FEASIBILITY.join(', ')}.` };
  const summary = text(input.summary, 1500);
  if (!summary) return { error: 'Needs summary: the refinement in two or three sentences (can it be built as written, how, and what stands in the way).' };
  const prerequisites = (Array.isArray(input.prerequisites) ? input.prerequisites : []).slice(0, MAX_ITEMS).flatMap((p): Prerequisite[] => {
    const o = p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
    const what = text(o.what, MAX_LINE);
    if (!what) return [];
    const kind = PREREQ_KINDS.includes(o.kind as PrereqKind) ? (o.kind as PrereqKind) : 'other';
    return [{ kind, what, ...(o.ownTicket === true ? { ownTicket: true } : {}) }];
  });
  if (feasibility === 'feasible-with-prerequisites' && !prerequisites.length) return { error: 'feasible-with-prerequisites needs prerequisites: the work that has to happen first (a ramp-up, a repository, access, infrastructure, another team, a spike).' };
  const size = text(input.size, 4).toUpperCase() as (typeof SIZES)[number];
  const approach = text(input.approach, 2000);
  const architecture = text(input.architecture, 2000);
  const sizeWhy = text(input.sizeWhy, MAX_LINE);
  return {
    key,
    goal,
    feasibility,
    summary,
    blockers: lines(input.blockers),
    prerequisites,
    edgeCases: lines(input.edgeCases),
    risks: lines(input.risks),
    questions: lines(input.questions),
    ...(architecture ? { architecture } : {}),
    ...(approach ? { approach } : {}),
    ...(SIZES.includes(size) ? { size } : {}),
    ...(SIZES.includes(size) && sizeWhy ? { sizeWhy } : {}),
  };
}

const VERDICT: Readonly<Record<Feasibility, string>> = {
  feasible: 'Feasible as written',
  'feasible-with-prerequisites': 'Feasible once the prior work below is done',
  'not-feasible': 'Not feasible as written',
  unclear: 'Feasibility unclear until the questions below are answered',
};

const PREREQ_WORD: Readonly<Record<PrereqKind, string>> = {
  'ramp-up': 'Ramp-up',
  repository: 'Repository',
  access: 'Access',
  infrastructure: 'Infrastructure',
  'other-team': 'Other team',
  spike: 'Spike',
  other: 'Other',
};

/** The Jira comment (plain text, Jira renders the dashes as a list). Empty sections are left out. */
export function techRefinementComment(t: TechRefinement): string {
  const out: string[] = [`Technical refinement by the developers (J.O.B.S): ${VERDICT[t.feasibility]}.`, '', `Goal: ${t.goal}`, '', t.summary];
  const section = (title: string, items: string[]): void => {
    if (items.length) out.push('', `${title}:`, ...items.map((x) => `- ${x}`));
  };
  if (t.architecture) out.push('', 'Architecture:', t.architecture);
  if (t.approach) out.push('', 'Code structure:', t.approach);
  section('Edge cases (from the technical design)', t.edgeCases);
  section('Blockers and dependencies', t.blockers);
  section(
    'Prior work needed first',
    t.prerequisites.map((p) => `${PREREQ_WORD[p.kind]}: ${p.what}${p.ownTicket ? ' (proposed as a ticket of its own)' : ''}`),
  );
  section('Risks', t.risks);
  section('Questions for the product owner', t.questions);
  if (t.size) out.push('', `Rough size: ${t.size}${t.sizeWhy ? ` (${t.sizeWhy})` : ''}`);
  return out.join('\n');
}

/** What the chat is told back, in a line. */
export function techRefinementLine(t: TechRefinement): string {
  const n = (k: string, xs: unknown[]): string => (xs.length ? `, ${xs.length} ${k}${xs.length === 1 ? '' : 's'}` : '');
  return `${VERDICT[t.feasibility]}${n('blocker', t.blockers)}${n('prerequisite', t.prerequisites)}${n('edge case', t.edgeCases)}${n('risk', t.risks)}${n('question', t.questions)}${t.size ? `, size ${t.size}` : ''}`;
}
