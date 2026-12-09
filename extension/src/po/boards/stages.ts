// Every board says the same five things in its own words. A board's columns are mapped to J.O.B.S's five stages, in order:
//   Backlog -> Ready -> In Progress -> In Review -> Done
// ("Prioritized" on ACME is Ready; "Code Review" and "Testing" are both In Review; "Closed" is Done). A stage may hold several columns: they stay separate
// lanes under it, in the board's order. What decides, strongest first:
//   1. the person's mapping for that board (column name -> stage);
//   2. Jira's Done category (a done status is Done, whatever its name);
//   3. the column's name (the words Dev's lifecycle reads, jira/lifecycle.ts, plus Backlog and Ready words); a To Do status is never past Ready;
//   4. Jira's In Progress category;
//   5. its place: a column nothing placed is the Backlog when a Ready column comes after it, else the stage before it (Ready at the start); and stages
//      never go backwards along the board (a "Blocked" after In Progress stays In Progress).
// A board with no Backlog column (a Scrum board) gets the board's backlog section as its Backlog (`virtualBacklog`). Pure: no Jira, no editor.

export type CanonStage = 'backlog' | 'ready' | 'progress' | 'review' | 'done';
export const CANON_STAGES: readonly CanonStage[] = ['backlog', 'ready', 'progress', 'review', 'done'];
export const STAGE_NAME: Readonly<Record<CanonStage, string>> = { backlog: 'Backlog', ready: 'Ready', progress: 'In Progress', review: 'In Review', done: 'Done' };

export type StatusCategory = 'new' | 'indeterminate' | 'done';

export interface BoardColumn {
  name: string;
  statusIds: readonly string[];
}

export interface MappedColumn extends BoardColumn {
  stage: CanonStage;
  /** Why, in a few words (shown on hover, said by the chat). */
  why: string;
}

export interface StageMap {
  columns: MappedColumn[];
  /** The board has no Backlog column: its Backlog is the board's backlog section. */
  virtualBacklog: boolean;
}

const RANK: Readonly<Record<CanonStage, number>> = { backlog: 0, ready: 1, progress: 2, review: 3, done: 4 };

const NAME_RULES: readonly [CanonStage, RegExp][] = [
  ['done', /^(done|closed|resolved|complete|completed|released|deployed|live|shipped|finished)\b/],
  ['review', /review|\btest|\bqa\b|\buat\b|verif|validat|acceptance|staging|\bpr\b|merge/],
  // a name that STARTS like Ready is Ready, whatever follows ("Ready for Development", "Selected for Development")
  ['ready', /^(ready|selected|prioriti[sz]ed|to ?do|next|up next|committed|approved)\b/],
  ['progress', /progress|doing|develop(ing|ment)?$|implement|started|\bwip\b|coding|\bbuild|working|in dev\b/],
  ['ready', /ready|prioriti[sz]ed|selected|^to ?do$|next|committed|refined|groomed|planned|sprint|approved/],
  ['backlog', /backlog|^open$|^new$|funnel|idea|triage|draft|icebox|inbox|intake|requested|analysis|refinement|refining/],
];

/** The stage a column's name says, if any. */
export function stageByName(name: string): CanonStage | undefined {
  const n = name.trim().toLowerCase();
  return NAME_RULES.find(([, re]) => re.test(n))?.[0];
}

/** The category most of a column's statuses have (undefined when none is known). */
function categoryOf(c: BoardColumn, category: (statusId: string) => StatusCategory | undefined): StatusCategory | undefined {
  const n = new Map<StatusCategory, number>();
  for (const id of c.statusIds) {
    const k = category(id);
    if (k) n.set(k, (n.get(k) ?? 0) + 1);
  }
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0];
}

export function mapColumns(columns: readonly BoardColumn[], o: { category?: (statusId: string) => StatusCategory | undefined; overrides?: Readonly<Record<string, string>> } = {}): StageMap {
  const category = o.category ?? (() => undefined);
  const override = (name: string): CanonStage | undefined => {
    const v = Object.entries(o.overrides ?? {}).find(([k]) => k.trim().toLowerCase() === name.trim().toLowerCase())?.[1];
    return v && (CANON_STAGES as readonly string[]).includes(v) ? (v as CanonStage) : undefined;
  };
  const placed = columns.map((c): { stage?: CanonStage; why: string; fixed?: boolean } => {
    const set = override(c.name);
    if (set) return { stage: set, why: 'your mapping', fixed: true };
    const cat = categoryOf(c, category);
    const named = stageByName(c.name);
    if (cat === 'done') return { stage: 'done', why: named === 'done' ? 'its name and Jira\'s Done category' : 'Jira\'s Done category' };
    if (named && !(cat === 'new' && RANK[named] > RANK.ready)) return { stage: named, why: 'its name' };
    if (cat === 'indeterminate') return { stage: 'progress', why: 'Jira\'s In Progress category' };
    return { why: '' };
  });
  // what nothing placed: the Backlog when a Ready column comes later, else the stage before it (Ready when it is first)
  for (let i = 0; i < placed.length; i++) {
    const x = placed[i]!;
    if (x.stage) continue;
    const readyLater = placed.slice(i + 1).some((y) => y.stage === 'ready');
    const before = placed.slice(0, i).reverse().find((y) => y.stage)?.stage;
    x.stage = readyLater && (!before || before === 'backlog') ? 'backlog' : (before ?? 'ready');
    x.why = 'its place on the board';
  }
  // stages never go backwards along the board
  let floor: CanonStage = 'backlog';
  const out: MappedColumn[] = columns.map((c, i) => {
    const x = placed[i]!;
    let stage = x.stage!;
    let why = x.why;
    if (!x.fixed && RANK[stage] < RANK[floor]) {
      why = `${why}; kept in ${STAGE_NAME[floor]}, where the board puts it`;
      stage = floor;
    }
    if (RANK[stage] > RANK[floor]) floor = stage;
    return { name: c.name, statusIds: [...c.statusIds], stage, why };
  });
  return { columns: out, virtualBacklog: !out.some((c) => c.stage === 'backlog') };
}

/** The five stages with the board's columns under each (empty stages included), for drawing every board the same way whatever its words. */
export function lanesOf(m: StageMap): { stage: CanonStage; name: string; columns: MappedColumn[]; virtual?: boolean }[] {
  return CANON_STAGES.map((stage) => ({ stage, name: STAGE_NAME[stage], columns: m.columns.filter((c) => c.stage === stage), ...(stage === 'backlog' && m.virtualBacklog ? { virtual: true } : {}) }));
}

/** Where a ticket stands from its status: the stage of the column that holds it; undefined when no column does (the backlog section, or off the board). */
export function stageOfStatus(m: StageMap, statusId: string): CanonStage | undefined {
  return m.columns.find((c) => c.statusIds.includes(statusId))?.stage;
}
