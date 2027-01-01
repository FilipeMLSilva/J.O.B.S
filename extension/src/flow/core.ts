// Flow mode: with every autonomy switch on, J.O.B.S takes the ready tickets one after another and brings each to a pull request people
// approved. There is no Start to press; the person supervises. It stops for the person only when (a) it cannot be undone or only they know the answer,
// (b) an access is missing, (c) three tries failed, (d) a pull request is ready: only they merge. One ticket that waits never holds the others.
// It reviews too: the pull
// requests of others that wait for the person's review are read and answered with J.O.B.S's verdict. Two sides that do not agree after ROUNDS go to the person.
//
// This file decides, and does nothing: what is ready, what each ticket's line shows, and the next moves. The keeper (keeper.ts) carries the moves out.
// It reads the queue the cockpit already builds (queue/states.ts), so Flow never has a second opinion about a ticket. `vscode`-free.

import type { Service } from '../pace/pace.js';
import { startsWith, tagOf, walk, type Facts } from '../flows/facts.js';
import { BASIC_IDS, type BasicId } from '../flows/lines.js';
import { stepDef } from '../flows/steps.js';
import type { FlowFile, Link } from '../flows/types.js';
import { AUTONOMY_SWITCHES, SKIP_LABEL, type SkipSettings } from '../autonomy/perGate.js';
import { milestoneOf, SLOWED, type PipelineStage, type QueueItem, type StateId, type TicketInput } from '../queue/states.js';

/** How many different tries a move gets before it is the person's (reason c). */
export const TRIES = 3;
/** The wait before the second and the third try: a service that is down for a moment is not a failure. */
export const RETRY_AFTER_MS: readonly number[] = [0, 2 * 60_000, 10 * 60_000];
/** How many times the same pull request may go back and forth (changes asked, changes made) before a person unties it. */
export const ROUNDS = 3;
/** Reviews under way at the same time. They take no place of a ticket. */
export const REVIEWS_AT_ONCE = 2;
/** A review that was begun is not begun again before this: it reads the code of every pull request of its ticket. */
export const REVIEW_TAKES_MS = 45 * 60_000;
export const AT_ONCE_DEFAULT = 3;
export const AT_ONCE_MAX = 5;
/** New tickets wait while this many pull requests already wait for people: more of them would only make the reviewers' pile higher. */
export const WITH_PEOPLE_DEFAULT = 8;

/** The eleven places on a ticket's line, in order. */
export const PLACES = ['Picked up', 'Research', 'Plan', 'Develop', 'Tests', 'Self-Review', 'Checks', 'Docs', 'Pull request', 'Reviewers', 'Merge'] as const;
const AT_STAGE: Readonly<Record<PipelineStage, number>> = {
  'Checkout & Pull': 0,
  Research: 1,
  Planning: 2,
  Development: 3,
  Tests: 4,
  'Self-Review': 5,
  Checks: 6,
  Documentation: 7,
  'Commit & Push': 8,
  PR: 8,
};
const PLACE_OF_STEP: Readonly<Record<string, number>> = { tests: 4, 'self-review': 5, docs: 7 };
/** The places a ticket never stood at, because the person left those steps out in "Develop a ticket". Read from the newest run that wrote its steps down. */
export function placesLeftOut(runs: readonly { startedAt: number; steps?: readonly { id: string }[] }[]): number[] {
  const last = runs.filter((r) => r.steps?.length).sort((a, b) => b.startedAt - a.startedAt)[0];
  return last ? Object.entries(PLACE_OF_STEP).filter(([id]) => !last.steps!.some((s) => s.id === id)).map(([, at]) => at) : [];
}
const REVIEWERS = 9;
const MERGE = 10;

/** Flow opens when every switch is on. `missing` names the ones that are not, for the button's tooltip. */
export function flowOpen(skips: SkipSettings): { open: boolean; missing: string[] } {
  const missing = AUTONOMY_SWITCHES.filter((g) => !skips[g]).map((g) => SKIP_LABEL[g]);
  return { open: missing.length === 0, missing };
}

export interface FlowSettings {
  atOnce: number;
  withPeople: number;
  /** Also ready tickets nobody has: they are assigned to the person first. Off: only the person's own. */
  free: boolean;
}

/** One move that was tried for a subject (a ticket's start, a pull request's failing checks at one commit). */
export interface Tries {
  n: number;
  at: number;
  why: string;
  /** The move was taken. Absent: it failed, or the window that made it died before it knew. */
  ok?: true;
}

/** What Flow remembers between two looks; kept on this machine. */
export interface FlowMemory {
  /** Tickets the person said "not now" to. */
  held: readonly string[];
  /** By `moveId`. */
  tries: Readonly<Record<string, Tries>>;
  /** Tickets Flow picked up by itself, and when. */
  taken: Readonly<Record<string, number>>;
  /** What was merged from here, newest first; only the last day is kept. */
  merged: readonly Merged[];
  /** The ticket or pull request a flow of the person's took, by "tag:key". While the tag stays, no other flow takes it; "ready" counts until the ticket leaves. */
  took?: Readonly<Record<string, Took>>;
  /** How often a pull request went back and forth, by the `moveId` of its review or of its answer to one. Kept while the pull request is open. */
  rounds?: Readonly<Record<string, number>>;
}
export interface Took {
  flow: string;
  at: number;
}
export interface Merged {
  key: string;
  title: string;
  at: number;
}
export const NO_MEMORY: FlowMemory = { held: [], tries: {}, taken: {}, merged: [] };

export interface FlowInput {
  items: readonly QueueItem[];
  tickets: readonly TicketInput[];
  /** Is this Jira name the person's own? The queue's own test, every name of theirs included. Absent (not known yet): nothing is picked up. */
  me?: (who: string | null | undefined) => boolean;
  /** Is this pull request (or group of them) the person's own? */
  mine(item: QueueItem): boolean;
  /** The small Jira move that waits on this item ("Move to In Review"), by its id. Flow makes it: it is one status, of the person's own ticket. */
  order?: (item: QueueItem) => string | undefined;
  /** When J.O.B.S's own run of this ticket ended with its pull request open, if it did. GitHub lists a new pull request only at the next look. */
  delivered?: (key: string) => number | undefined;
  /** The flow whose work a ticket is. Absent: Development. */
  flowOf?: (key: string) => string | undefined;
  /** May J.O.B.S review this pull request of somebody else now: its checks passed and nothing in it is the person's alone to judge. Absent: it reviews none. */
  reviews?: (item: QueueItem) => boolean;
  /** How far the answer to a review is, as the step it is at (cockpit/ledger.ts answerStep). Absent: it reads the comments. */
  answering?: (item: QueueItem) => string | undefined;
  /** Every comment was answered, none needed a change, and nothing was said or pushed since: the reviewers have the word. */
  answered?: (item: QueueItem) => boolean;
  /** May J.O.B.S refine this ticket now: nobody is at it. Absent: it refines none. */
  refines?: (item: QueueItem) => boolean;
  /** The ticket a pull request belongs to. */
  keyOf(item: QueueItem): string | undefined;
  /** The flows: the person's own that are on and start with a tag, in their order, and what the basic ones do. Absent: only the basic ones, all on. */
  flows?: FlowsNow;
  memory: FlowMemory;
  settings: FlowSettings;
  now: number;
}
export interface FlowsNow {
  own: readonly { id: string; name: string; flow: FlowFile; links: readonly Link[] }[];
  /** Basic flows the person switched off: they take nothing new. */
  off: readonly BasicId[];
  /** Basic flows with steps the person added: the run of the flow carries them. */
  more: readonly BasicId[];
  /** What a person started a flow on by hand, while it goes: Flow starts nothing else on it. `place`: a ticket that is to be developed, so it has the next free place. */
  hand?: readonly { key: string; place: boolean }[];
}
/** The ticket or pull request goes through a flow the person started on it. */
const byHand = (i: Pick<FlowInput, 'flows'>, key: string | undefined): boolean => !!key && !!i.flows?.hand?.some((h) => h.key.toUpperCase() === key.toUpperCase());
const isOff = (i: Pick<FlowInput, 'flows'>, id: BasicId): boolean => i.flows?.off.includes(id) === true;


// ------------------------------------------------------------------------------------------------------------------- what is ready

export interface NextTicket {
  key: string;
  title: string;
  /** "High, yours, ready". */
  why: string;
  /** The queue item its start is pressed on. */
  itemId: string;
  /** Nobody has it: it is assigned to the person first. */
  free: boolean;
  /** The flow that takes it: the first of the person's own with something to do for it, and else Development. */
  flow: string;
  /** Not taken, and why not: the person held it, or three starts failed. */
  hold?: 'held' | 'failed';
}

/** The states in which nothing of J.O.B.S works on a ticket and nothing has to be settled first. "Needs refinement" is not one: the product owner asked for that. */
const READY: ReadonlySet<StateId> = new Set<StateId>(['backlog', 'backlog-ready', 'ongoing']);

/**
 * The tickets Flow takes next, in the order it takes them. Ready is: the person's own and started in Jira, in the sprint, or marked ready by the product
 * owner, with no run, no chat and no branch or pull request yet. Work somebody began by hand is theirs, and Flow leaves it alone.
 */
export function nextTickets(i: FlowInput): NextTicket[] {
  if (!i.me) return [];
  const byKey = new Map(i.tickets.map((t) => [t.key.toUpperCase(), t] as const));
  const out: { t: TicketInput; n: NextTicket }[] = [];
  for (const it of i.items) {
    const key = it.ref.key?.toUpperCase();
    const t = key ? byKey.get(key) : undefined;
    if (!key || !t || it.kind !== 'ticket' || it.ignored || i.memory.took?.[`ready:${key}`] || byHand(i, key) || !READY.has(it.stateId) || starting(i.memory, key, i.now) || i.delivered?.(key) !== undefined) continue;
    // a chat or a branch means somebody began it by hand; what Flow began itself and nothing came of is its own to begin again
    if ((t.chat || it.branchRepos?.length) && !i.memory.taken[key]) continue;
    const yours = i.me(t.assignee);
    const free = !t.assignee;
    const marked = it.stateId === 'backlog-ready';
    if (yours ? !(it.stateId === 'ongoing' || t.sprint === true || marked) : !(free && i.settings.free && marked)) continue;
    const why = [t.priority?.trim(), yours ? 'yours' : 'nobody has it', it.stateId === 'ongoing' ? 'in progress in Jira' : marked ? 'ready' : 'in the sprint'].filter(Boolean).join(', ');
    const own = ownTaker(i, 'ready', factsOf(it, i, 'ready'));
    const held = i.memory.held.includes(key) ? 'held' : Math.max(i.memory.tries[moveId({ do: 'start', key })]?.n ?? 0, i.memory.tries[moveId({ do: 'flow', key, mark: `ready|${own?.id ?? 'development'}` })]?.n ?? 0) >= TRIES ? 'failed' : undefined;
    out.push({ t, n: { key, title: it.title, why, itemId: it.id, free, flow: own?.id ?? 'development', ...(held ? { hold: held } : {}) } });
  }
  const rank = (x: (typeof out)[number]): number[] => [x.n.hold ? 1 : 0, x.n.why.includes('in progress') ? 0 : 1, x.n.free ? 1 : 0, x.t.priorityPos ?? 99];
  return out
    .sort((a, b) => {
      const [x, y] = [rank(a), rank(b)];
      const d = x.findIndex((v, k) => v !== y[k]);
      return d >= 0 ? x[d]! - y[d]! : a.n.key.localeCompare(b.n.key, undefined, { numeric: true });
    })
    .map((x) => x.n);
}

// --------------------------------------------------------------------------------------------------------------- which flow takes it

/** What a condition may ask about an item, from what the queue has read already: nothing is asked of Jira or GitHub for it. */
export function factsOf(it: QueueItem, i: Pick<FlowInput, 'tickets' | 'me' | 'keyOf'>, tag = tagOf(it.stateId)?.id): Facts {
  const key = (it.ref.key ?? i.keyOf(it))?.toUpperCase();
  const t = key ? i.tickets.find((x) => x.key.toUpperCase() === key) : undefined;
  return {
    title: t?.summary ?? it.title,
    ...(t?.labels ? { labels: t.labels } : {}),
    ...(t?.issuetype ? { type: t.issuetype } : {}),
    ...(t?.priority ? { priority: t.priority } : {}),
    ...(t?.status ? { status: t.status } : {}),
    ...(t && i.me ? { who: !t.assignee ? ('nobody' as const) : i.me(t.assignee) ? ('me' as const) : ('somebody else' as const) } : {}),
    ...(it.ref.repo ? { repo: it.ref.repo } : {}),
    ...(tag ? { tag } : {}),
  };
}
/** The first of the person's flows that starts with this tag and has something to do for it. One that only looks at it and lets it go leaves it to the next. */
export const ownTaker = (i: Pick<FlowInput, 'flows'>, tag: string, facts: Facts): FlowsNow['own'][number] | undefined => i.flows?.own.find((f) => startsWith(f.flow, tag) && walk(f.flow, f.links, facts, stepDef).does);
/** The mark an item has for the flows: its tag, and the ticket or the pull request it is about. */
const subjectOf = (it: QueueItem, i: Pick<FlowInput, 'keyOf'>): string | undefined => (it.kind === 'pr' && it.ref.repo && it.ref.number !== undefined ? `${it.ref.repo}#${it.ref.number}` : (it.ref.key ?? i.keyOf(it))?.toUpperCase());
/** Is a flow of the person's at work on this item, for the tag it has now? */
export function tookBy(i: Pick<FlowInput, 'memory' | 'keyOf'>, it: QueueItem): string | undefined {
  const [tag, s] = [tagOf(it.stateId)?.id, subjectOf(it, i)];
  return tag && s ? i.memory.took?.[`${tag}:${s}`]?.flow : undefined;
}

// --------------------------------------------------------------------------------------------------------------------- the lines

/** run: moves by itself. need: waits for the person. merge: only the person merges. people: with the reviewers. */
export type LaneState = 'run' | 'need' | 'merge' | 'people';

export interface Lane {
  key: string;
  title: string;
  repo?: string;
  /** Index in PLACES. */
  at: number;
  state: LaneState;
  /** What happens now, in a few words. */
  caption: string;
  /** The queue item a click and a move act on. */
  itemId: string;
  stateId: StateId;
  pr?: string;
  /** Its run stopped short and goes on by itself. */
  stopped?: boolean;
  /** Somebody else's pull request that J.O.B.S reviews: it has a row of its own, not a ticket's line. */
  review?: true;
  /** The flow whose work this is. */
  flow?: string;
  /** Its reviewers asked for something and it is being answered: the step of Address comments it is at. */
  step?: string;
}

/** "[ABC-1] Title", "ABC-1: Title": the key has its own place on the line, so the title goes without it. */
export function plainTitle(title: string, key: string): string {
  const m = /^\s*\[?([A-Za-z][A-Za-z0-9_]*-\d+)\]?\s*[:\-\u2013]?\s*([^\]\s].*)$/.exec(title);
  return m && m[1]!.toUpperCase() === key.toUpperCase() ? m[2]!.trim() : title;
}

/** The states of the person's own pull request, and where its line stands. */
export const PR_LANE: Partial<Record<StateId, { at: number; state: LaneState; caption: string }>> = {
  draft: { at: 8, state: 'run', caption: 'The pull request is a draft' },
  'draft-running': { at: 8, state: 'run', caption: 'Its checks run' },
  'pipelines-running': { at: 8, state: 'run', caption: 'Its checks run' },
  'pipelines-passed': { at: 8, state: 'run', caption: 'Its checks passed' },
  'waiting-on-ci': { at: REVIEWERS, state: 'run', caption: 'Its checks run' },
  'pipelines-stuck': { at: 8, state: 'need', caption: 'Its checks do not finish' },
  'waiting-on-reviews': { at: REVIEWERS, state: 'people', caption: 'With the reviewers' },
  'ready-for-review': { at: REVIEWERS, state: 'run', caption: 'Moves the ticket in Jira' },
  'ready-to-merge': { at: MERGE, state: 'merge', caption: 'Ready for you' },
  'ci-failed': { at: REVIEWERS, state: 'run', caption: 'A check failed: repairs it' },
  'changes-requested': { at: REVIEWERS, state: 'run', caption: 'Changes asked: weighs them' },
  'comments-to-address': { at: REVIEWERS, state: 'run', caption: 'Comments: weighs them' },
  'wiz-findings': { at: REVIEWERS, state: 'need', caption: 'A security finding waits for you' },
};
/** What is said at each step of Address comments. */
const ANSWERING: Readonly<Record<string, string>> = { research: 'Reads the comments', weigh: 'Weighs them against the code', change: 'Changes what holds up', checks: 'Checks the change', push: 'Pushes the change', reply: 'Answers the comments' };
const ASKED: ReadonlySet<StateId> = new Set<StateId>(['changes-requested', 'comments-to-address']);
/** A run or an agent in one of these waits on the person, whatever its stage. */
const WAITS: ReadonlySet<StateId> = new Set<StateId>(['needs-decision', 'needs-hitl', 'needs-gate', 'chat-asks', 'needs-input']);
const URGENT: Readonly<Record<LaneState, number>> = { need: 0, merge: 1, run: 2, people: 3 };

/**
 * A run that stopped short: its chat went quiet, or a step failed (no edits, a check, the push). Going on is the machine's own act, so Flow does it, `TRIES` times
 * at most, and then it is a question. A run that ASKS something is not one of these.
 */
export const stoppedShort = (it: QueueItem): boolean => it.kind === 'run' && (it.stateId === 'chat-idle' || (it.stateId === 'needs-gate' && it.state === 'Stopped'));

/** "Blocked" is three things: conflicts and a branch behind its base are J.O.B.S's to solve, a label a person put there is theirs. */
const blockedLane = (it: QueueItem, move: Move | undefined): { at: number; state: LaneState; caption: string } =>
  move?.do === 'conflicts' ? { at: REVIEWERS, state: 'run', caption: 'Conflicts with the base: resolves them' } : move?.do === 'update' ? { at: REVIEWERS, state: 'run', caption: 'Behind its base: brings it up to date' } : { at: REVIEWERS, state: 'need', caption: `Blocked: ${it.reason}` };

/** What a ticket's run does at each place, when the queue has no better words. */
const AT_WORDS = ['Picks it up', 'Reads the code it touches', 'Writes the plan', 'Writes the change', 'Writes and runs the tests', 'Reads its own change', 'Build, lint and the criteria', 'Updates the docs', 'Commits and opens the pull request'];

/** A ticket's line. While its reviewers are answered it stands in Address comments, and after that at Reviewers again. */
function laneOfItem(it: QueueItem, key: string, i: FlowInput): Lane | undefined {
  const l = lineOfItem(it, key, i);
  if (!l || !(it.agent === 'address' || (it.kind === 'pr' && ASKED.has(it.stateId)))) return l;
  if (it.kind === 'pr' && i.answered?.(it)) return { ...l, state: 'people', caption: 'Answered: the reviewers look again' };
  const at = (it.agent === 'address' && i.answering?.(it)) || 'research';
  const step = `address.${at}`;
  if (l.state === 'run' && it.kind === 'pr' && isOff(i, 'address') && !takenByOwn(i, it)) return { ...l, step, state: 'need', caption: 'Address comments is off' };
  return { ...l, step, ...(l.state === 'run' && it.stateId === 'dispatched' ? { caption: ANSWERING[at]! } : {}) };
}
function lineOfItem(it: QueueItem, key: string, i: FlowInput): Lane | undefined {
  const mem = i.memory;
  const base = { key, title: plainTitle(it.title, key), itemId: it.id, stateId: it.stateId, ...(it.ref.repo ? { repo: it.ref.repo } : {}), ...(it.ref.number !== undefined ? { pr: `#${it.ref.number}` } : {}) };
  const place = AT_STAGE[milestoneOf(it.stage) ?? 'Research'];
  const order = it.kind === 'decision' ? orderOf(it, key, i) : undefined;
  if (order) return (mem.tries[moveId(order)]?.n ?? 0) >= TRIES ? { ...base, at: REVIEWERS, state: 'need', caption: 'Jira did not take the move' } : undefined; // made on the side: no line of its own
  if (stoppedShort(it)) return (mem.tries[moveId({ do: 'resume', key })]?.n ?? 0) >= TRIES ? { ...base, at: place, state: 'need', caption: `${TRIES} tries failed` } : { ...base, at: place, state: 'run', caption: 'Stopped: goes on by itself', stopped: true };
  if (WAITS.has(it.stateId)) return { ...base, at: it.stage ? place : REVIEWERS, state: 'need', caption: 'Waits for you' };
  const move = repairOf(it, key, i);
  const pr = it.stateId === 'blocked' ? blockedLane(it, move) : PR_LANE[it.stateId];
  if (pr) {
    if (move && circles(mem, move)) return { ...base, at: pr.at, state: 'need', caption: CIRCLES };
    const spent = move && ((mem.tries[moveId(move)]?.n ?? 0) >= TRIES || (move.do === 'address' && !!failedFlow(it, i)));
    return spent ? { ...base, at: pr.at, state: 'need', caption: `${TRIES} tries failed` } : { ...base, ...pr };
  }
  if (it.kind === 'run') {
    if (it.group === 'running') return { ...base, at: place, state: 'run', caption: AT_WORDS[place] ?? it.state };
    return { ...base, at: place, state: 'need', caption: it.state };
  }
  if (it.stateId === 'dispatched') return { ...base, at: REVIEWERS, state: 'run', caption: it.state };
  return undefined;
}

/** How long a start may take to show as work: the chat opens, the run reads the ticket. After that it did not come to anything, and is tried again. */
const STARTING_MS = 10 * 60_000;
/** After this long GitHub has listed a new pull request; a ticket still without one had it closed by somebody. */
const SEEN_BY_MS = 15 * 60_000;
const starting = (mem: FlowMemory, key: string, now: number): boolean => {
  const took = mem.took?.[`ready:${key}`];
  if (took && now - took.at < STARTING_MS) return true;
  const t = mem.tries[moveId({ do: 'start', key })] ?? Object.entries(mem.tries).find(([id]) => id.startsWith(`flow:${key}:ready|`))?.[1];
  return !!t && t.why === '' && now - t.at < (t.ok ? STARTING_MS : RETRY_AFTER_MS[1]!);
};

/** The lines on the screen: the work there is, and the tickets just picked up, which show at once and take their place. */
export function lanes(i: FlowInput): Lane[] {
  const ls = workLanes(i);
  const has = new Set(ls.map((l) => l.key));
  for (const it of i.items) {
    const key = it.ref.key?.toUpperCase();
    if (!key || has.has(key) || (it.kind !== 'ticket' && it.kind !== 'run')) continue;
    const gaveAt = i.delivered?.(key);
    // its pull request is open and GitHub has not listed it yet: the line stays where it is, it does not vanish or go back to the start
    if (gaveAt !== undefined ? i.now - gaveAt > SEEN_BY_MS : !starting(i.memory, key, i.now)) continue;
    has.add(key);
    if (gaveAt !== undefined) {
      ls.push({ key, title: plainTitle(it.title, key), itemId: it.id, stateId: it.stateId, at: 8, state: 'run', caption: 'The pull request is open' });
      continue;
    }
    ls.push({ key, title: plainTitle(it.title, key), itemId: it.id, stateId: it.stateId, at: 0, state: 'run', caption: AT_WORDS[0]! });
  }
  return ls.map((l) => ({ ...l, flow: i.flowOf?.(l.key) ?? i.memory.took?.[`ready:${l.key}`]?.flow ?? 'development' })).sort(byUrgency);
}
const byUrgency = (a: Lane, b: Lane): number => URGENT[a.state] - URGENT[b.state] || b.at - a.at || a.key.localeCompare(b.key, undefined, { numeric: true });

/** What is said of a pull request whose two sides do not agree. */
export const CIRCLES = `${ROUNDS} rounds and still no agreement`;
/** It went back and forth enough, and nothing is under way: the next round is the person's. A round that began is carried to its end. */
export const circles = (mem: FlowMemory, m: Move): boolean => (m.do === 'review' || m.do === 'address') && (mem.rounds?.[moveId(m)] ?? 0) >= ROUNDS && !mem.tries[moveId(m)];

const REVIEW_DUE: ReadonlySet<StateId> = new Set<StateId>(['needs-review', 're-review']);
export const reviewMove = (it: QueueItem): Extract<Move, { mark: string }> => ({ do: 'review', key: `${it.ref.repo}#${it.ref.number}`, itemId: it.id, mark: `${it.ref.repo}#${it.ref.number}` });
const othersPr = (it: QueueItem, i: Pick<FlowInput, 'mine'>): boolean => it.kind === 'pr' && !it.ignored && !!it.ref.repo && it.ref.number !== undefined && !i.mine(it);

/** One row per pull request of somebody else that J.O.B.S reviews, or that waits for the person because the reviews go in circles. */
export function reviewLanes(i: FlowInput): Lane[] {
  if (!i.reviews) return [];
  const out = new Map<string, Lane>();
  for (const it of i.items.flatMap((x) => (x.kind === 'prgroup' && x.children?.length ? x.children : [x]))) {
    if (!othersPr(it, i) || !REVIEW_DUE.has(it.stateId)) continue;
    const m = reviewMove(it);
    const t = i.memory.tries[moveId(m)];
    if (!t && !i.reviews(it)) continue;
    const ticket = i.keyOf(it);
    const base = { key: m.key, title: ticket ? plainTitle(it.title, ticket) : it.title, itemId: it.id, stateId: it.stateId, repo: it.ref.repo!, pr: `#${it.ref.number}`, at: REVIEWERS, review: true as const, flow: 'review' };
    const again = (i.memory.rounds?.[moveId(m)] ?? 0) + (t ? 0 : 1);
    const round = again > 1 ? `, round ${again}` : '';
    const begun = !!t && (t.ok || t.why === '') && i.now - t.at < REVIEW_TAKES_MS;
    const need = circles(i.memory, m) ? CIRCLES : t && t.n >= TRIES && !begun ? `${TRIES} tries failed` : undefined;
    out.set(m.key, { ...base, state: need ? 'need' : 'run', caption: need ?? (begun ? `Reads the change${round}` : t ? 'Did not finish: tries again' : `Is next${round}`) });
  }
  return [...out.values()].sort(byUrgency);
}

/** One line per ticket of the person's that J.O.B.S works on or has a pull request for. A ticket with several says its most urgent one. */
function workLanes(i: FlowInput): Lane[] {
  const by = new Map<string, Lane>();
  const flat = i.items.flatMap((it) => (it.kind === 'prgroup' && it.children?.length ? it.children : [it]));
  for (const it of flat) {
    if (it.ignored || it.agent === 'review' || it.agent === 'refine' || it.agent === 'check') continue; // work on other people's items, and on the backlog, is not a line here
    const isRun = it.kind === 'run';
    if (!isRun && it.kind !== 'decision' && !i.mine(it)) continue;
    if (it.kind === 'decision' && !i.order?.(it)) continue;
    const key = (isRun ? it.ref.key : i.keyOf(it))?.toUpperCase();
    if (!key) continue;
    const l = laneOfItem(it, key, i);
    if (!l) continue;
    const had = by.get(key);
    if (!had || URGENT[l.state] < URGENT[had.state]) by.set(key, l);
  }
  return [...by.values()];
}

// --------------------------------------------------------------------------------------------------------------------- the moves

/** start: a new ticket. resume: a run that stopped. order: the ticket's status in Jira, `mark` being the order. fix, address, conflicts, update: the person's own pull request. review: somebody else's. */
export type Move =
  | { do: 'start'; key: string; itemId?: string; free?: boolean }
  /** A flow is started on it: one of the person's, or a basic one with steps they added. `given` is what its start gives. */
  | { do: 'flow'; key: string; itemId: string; mark: string; flow: string; given: { ticket?: string; pr?: string; title: string }; free?: boolean }
  | { do: 'refine'; key: string; itemId: string; mark: string }
  | { do: 'resume'; key: string; itemId?: string }
  | { do: 'fix' | 'address' | 'conflicts' | 'update' | 'order' | 'review'; key: string; itemId: string; mark: string };

export const moveId = (m: Pick<Move, 'do' | 'key'> & { mark?: string }): string => [m.do, m.key.toUpperCase(), m.mark ?? ''].filter(Boolean).join(':');

const orderOf = (it: QueueItem, key: string, i: Pick<FlowInput, 'order'>): Extract<Move, { mark: string }> | undefined => {
  const id = i.order?.(it);
  return id ? { do: 'order', key, itemId: it.id, mark: id.replaceAll(':', '|') } : undefined; // the mark is a part of an id that ":" splits
};

/** The repair a pull request's state asks for. Its tries are counted per pull request and kind, so a new commit that fails again is the next try, not a fresh start. */
export function repairOf(it: QueueItem, key: string, i?: Pick<FlowInput, 'order'>): Extract<Move, { mark: string }> | undefined {
  const order = i ? orderOf(it, key, i) : undefined;
  if (order) return order;
  if (it.kind !== 'pr' || !it.ref.repo || it.ref.number === undefined) return undefined;
  const mark = `${it.ref.repo}#${it.ref.number}`;
  const kind = it.stateId === 'ci-failed' ? 'fix' : it.stateId === 'changes-requested' || it.stateId === 'comments-to-address' ? 'address' : it.stateId !== 'blocked' ? undefined : /conflict/i.test(it.reason) ? 'conflicts' : /\bbehind\b/i.test(it.reason) ? 'update' : undefined;
  return kind ? { do: kind, key, itemId: it.id, mark } : undefined;
}

/** A move that starts a flow for the tag an item has. */
const flowMove = (it: QueueItem, i: FlowInput, flow: string, tag: string, free = false): Extract<Move, { do: 'flow' }> | undefined => {
  const s = subjectOf(it, i);
  if (!s) return undefined;
  const ticket = (it.ref.key ?? i.keyOf(it))?.toUpperCase();
  return { do: 'flow', key: s, itemId: it.id, mark: `${tag}|${flow}`, flow, given: { ...(ticket ? { ticket } : {}), ...(it.kind === 'pr' ? { pr: s } : {}), title: it.title }, ...(free ? { free: true } : {}) };
};
const hasMore = (i: FlowInput, id: BasicId): boolean => i.flows?.more.includes(id) === true;

/** A flow was started on it for the tag it has, and failed as often as it may. */
export const failedFlow = (it: QueueItem, i: Pick<FlowInput, 'keyOf' | 'memory'>): Tries | undefined => {
  const id = `flow:${(subjectOf(it, i) ?? '').toUpperCase()}:${tagOf(it.stateId)?.id ?? ''}|`;
  return Object.entries(i.memory.tries).find(([k, t]) => k.startsWith(id) && t.n >= TRIES)?.[1];
};
/** Is it with a flow of the person's, or will the next look give it to one? */
const takenByOwn = (i: FlowInput, it: QueueItem): boolean => !!tookBy(i, it) || (it.kind === 'pr' && byHand(i, subjectOf(it, i))) || !!ownTaker(i, tagOf(it.stateId)?.id ?? '', factsOf(it, i));

/** What the tags of today start: the person's flows first, then a basic flow that has steps of theirs, then the refinement. "ready" goes with the new tickets. */
function tagMoves(i: FlowInput, items: Iterable<QueueItem>): Move[] {
  const out: Move[] = [];
  for (const it of items) {
    const tag = it.ignored ? undefined : tagOf(it.stateId);
    const s = tag && subjectOf(it, i);
    if (!tag || tag.alone === 'always' || !s || (tag.about === 'pr') !== (it.kind === 'pr') || i.memory.took?.[`${tag.id}:${s}`] || byHand(i, s)) continue;
    const own = ownTaker(i, tag.id, factsOf(it, i));
    // back and forth too often: the next round is the person's, whichever flow would have begun it
    const key = i.keyOf(it)?.toUpperCase();
    const back = othersPr(it, i) ? reviewMove(it) : key ? repairOf(it, key) : undefined;
    if (back && (circles(i.memory, back) || (back.do === 'address' && i.answered?.(it)))) continue;
    const basic: BasicId | undefined = tag.id === 'needs-refinement' ? 'refinement' : ASKED.has(it.stateId) && i.mine(it) ? 'address' : REVIEW_DUE.has(it.stateId) && othersPr(it, i) && i.reviews?.(it) ? 'review' : undefined;
    if (own) out.push(...[flowMove(it, i, own.id, tag.id)].filter((m) => m !== undefined));
    else if (basic && !isOff(i, basic) && hasMore(i, basic)) out.push(...[flowMove(it, i, basic, tag.id)].filter((m) => m !== undefined));
    else if (basic === 'refinement' && !isOff(i, basic) && i.refines?.(it)) out.push({ do: 'refine', key: s, itemId: it.id, mark: 'refine' });
  }
  return out;
}

const due = (mem: FlowMemory, m: Move, now: number): boolean => {
  const t = mem.tries[moveId(m as { do: Move['do']; key: string; mark?: string })];
  if (!t) return !circles(mem, m);
  return t.n < TRIES && now - t.at >= ((m.do === 'review' || m.do === 'refine') && (t.ok || t.why === '') ? REVIEW_TAKES_MS : (RETRY_AFTER_MS[t.n] ?? Infinity));
};

/** Why nothing new is taken, in words for the screen. Undefined: it takes the next one when there is room. */
export function pausedBecause(i: FlowInput, ls: readonly Lane[] = lanes(i)): string | undefined {
  if (!i.me) return 'J.O.B.S does not know your Jira user yet, so it cannot tell which tickets are yours.';
  const people = ls.filter((l) => l.state === 'people' || l.state === 'merge').length;
  if (people >= i.settings.withPeople) return `${people} pull requests wait for people. It takes a new ticket when one of them is merged.`;
  return undefined;
}

/**
 * What Flow does now. Work that exists comes first: a pull request with a problem, then a run that stopped, then new tickets while fewer than `atOnce`
 * move. A ticket that waits for a person takes no place, so the others go on.
 */
export function nextMoves(i: FlowInput): Move[] {
  const ls = lanes(i);
  const items = new Map(i.items.flatMap((it) => [it, ...(it.children ?? [])]).map((it) => [it.id, it] as const));
  const out: Move[] = [];
  // first what Jira should say already: it costs nothing, and a pull request shows its real state only after it
  for (const it of items.values()) {
    const key = it.ignored ? undefined : (i.keyOf(it) ?? it.ref.key)?.toUpperCase();
    const m = key ? orderOf(it, key, i) : undefined;
    if (m && due(i.memory, m, i.now) && !out.some((x) => moveId(x) === moveId(m))) out.push(m);
  }
  for (const m of tagMoves(i, items.values())) if (due(i.memory, m, i.now)) out.push(m);
  for (const l of ls) {
    if (l.state !== 'run') continue;
    const it = items.get(l.itemId)!;
    if (takenByOwn(i, it)) continue; // a flow of the person's answers this tag
    const m: Move | undefined = stoppedShort(it) ? { do: 'resume', key: l.key, itemId: it.id } : repairOf(it, l.key, i);
    if (m?.do === 'address' && hasMore(i, 'address')) continue; // with its added steps, as a flow (tagMoves)
    if (m && m.do !== 'order' && due(i.memory, m, i.now)) out.push(m);
  }
  const reading = reviewLanes(i).filter((l) => l.state === 'run');
  // one review reads every pull request of its ticket, so a ticket takes one chair
  const about = (l: Lane): string => i.keyOf(items.get(l.itemId)!)?.toUpperCase() ?? l.key;
  const taken = new Set(reading.filter((l) => l.caption.startsWith('Reads')).map(about));
  for (const l of reading) {
    const rit = items.get(l.itemId)!;
    const m = reviewMove(rit);
    if (taken.size >= REVIEWS_AT_ONCE) break;
    if (isOff(i, 'review') || hasMore(i, 'review') || tookBy(i, rit) || byHand(i, subjectOf(rit, i)) || ownTaker(i, tagOf(rit.stateId)?.id ?? '', factsOf(rit, i))) continue;
    if (taken.has(about(l)) || !due(i.memory, m, i.now)) continue;
    out.push(m);
    taken.add(about(l));
  }
  if (pausedBecause(i, ls)) return out;
  let room = Math.max(1, Math.min(AT_ONCE_MAX, Math.floor(i.settings.atOnce))) - ls.filter((l) => l.state === 'run').length;
  const busy = new Set(ls.map((l) => l.key));
  // what the person started goes before the new tickets: a free place is kept for it until it begins
  room -= (i.flows?.hand ?? []).filter((h) => h.place && !busy.has(h.key.toUpperCase())).length;
  for (const n of nextTickets(i)) {
    if (room <= 0) break;
    if (n.flow === 'development' && isOff(i, 'development')) continue;
    const it = items.get(n.itemId);
    const m: Move | undefined = n.flow !== 'development' || hasMore(i, 'development') ? it && flowMove(it, i, n.flow, 'ready', n.free) : { do: 'start', key: n.key, itemId: n.itemId, ...(n.free ? { free: true } : {}) };
    if (!m || n.hold || busy.has(n.key) || !due(i.memory, m, i.now)) continue;
    out.push(m);
    room -= 1;
  }
  return out;
}

// -------------------------------------------------------------------------------------------------------------------- the memory

const SLOW = 'a service asked J.O.B.S to slow down';

/** What a move asks for. While one of them wants quiet, the move is not begun: it would only wait, or fail. */
export const NEEDS: Readonly<Record<Move['do'], readonly Service[]>> = { start: ['jira', 'ai'], resume: ['ai'], order: ['jira'], update: ['github'], fix: ['github', 'ai'], address: ['github', 'ai'], conflicts: ['github', 'ai'], review: ['github', 'ai'], refine: ['jira', 'ai'], flow: [] };
/** These begin work of a model. */
export const heavy = (m: Move): boolean => NEEDS[m.do].includes('ai');
/** Its chat stopped because the model said to slow down: no failure of the ticket's. */
export const slowed = (it: QueueItem | undefined): boolean => it?.stateId === 'chat-idle' && it.state === SLOWED;

/**
 * A move was made. It counts as a try at once: a window that dies in the middle does not get a free one. `ok: false` keeps the reason for the card.
 * `limited`: a service said to slow down. That is nobody's failure, so the try is given back.
 */
export function noteTry(mem: FlowMemory, m: Move, now: number, out?: { ok: boolean; why?: string; limited?: boolean }): FlowMemory {
  const id = moveId(m as { do: Move['do']; key: string; mark?: string });
  const had = mem.tries[id];
  if (had && out?.limited) {
    const { [id]: _t, ...tries } = mem.tries;
    // one that went keeps its first try, or it would be made again before it shows
    if (out.ok) return { ...mem, tries: { ...tries, [id]: { n: Math.max(1, had.n - 1), at: had.at, why: '', ok: true } } };
    if (had.n > 1) return { ...mem, tries: { ...tries, [id]: { n: had.n - 1, at: had.at, why: SLOW } } };
    const r = mem.rounds?.[id];
    return { ...mem, tries, ...(r ? { rounds: { ...mem.rounds, [id]: r - 1 } } : {}) };
  }
  // a flow that started is at work on it: no other one takes it for this tag
  if (out?.ok && m.do === 'flow' && had) {
    const { [id]: _t, ...tries } = mem.tries;
    return { ...mem, tries, took: { ...mem.took, [`${m.mark.split('|')[0]}:${m.key}`]: { flow: m.flow, at: now } } };
  }
  if (out) return had ? { ...mem, tries: { ...mem.tries, [id]: { n: had.n, at: had.at, ...(out.ok ? { why: '', ok: true as const } : { why: out.why ?? 'it did not say why' }) } } } : mem;
  return {
    ...mem,
    tries: { ...mem.tries, [id]: { n: (had?.n ?? 0) + 1, at: now, why: '' } },
    ...(!had && (m.do === 'review' || m.do === 'address') ? { rounds: { ...mem.rounds, [id]: (mem.rounds?.[id] ?? 0) + 1 } } : {}),
    ...(m.do === 'start' || (m.do === 'flow' && m.mark.startsWith('ready|')) ? { taken: { ...mem.taken, [m.key.toUpperCase()]: mem.taken[m.key.toUpperCase()] ?? now } } : {}),
  };
}

/** The person started a flow of theirs on it: while it has the tags it has now, no other flow takes it, also after this one ended. */
export const noteHand = (mem: FlowMemory, tags: readonly string[], key: string, flow: string, now: number): FlowMemory =>
  tags.length ? { ...mem, took: { ...mem.took, ...Object.fromEntries(tags.map((t) => [`${t}:${key}`, { flow, at: now }])) } } : mem;

/** A flow began a review, or the answer to one: that is a round like any other, whoever began it. */
export const noteRound = (mem: FlowMemory, m: Move): FlowMemory => (m.do === 'review' || m.do === 'address' ? ((id) => ({ ...mem, rounds: { ...mem.rounds, [id]: (mem.rounds?.[id] ?? 0) + 1 } }))(moveId(m)) : mem);

/** What is over is forgotten: a start whose ticket now has a line, a repair whose pull request is fine again, and every ticket that left the queue. */
export function settle(i: FlowInput): FlowMemory {
  const ls = new Map(workLanes(i).map((l) => [l.key, l] as const));
  const known = new Set([...i.tickets.map((t) => t.key.toUpperCase()), ...ls.keys()]);
  const items = i.items.flatMap((it) => [it, ...(it.children ?? [])]);
  const open = new Set(items.flatMap((it) => { const k = i.keyOf(it) ?? it.ref.key; const m = k ? repairOf(it, k.toUpperCase(), i) : undefined; return m ? [moveId(m)] : []; }));
  const others = new Map(items.filter((it) => othersPr(it, i)).map((it) => [`${it.ref.repo}#${it.ref.number}`.toUpperCase(), it] as const));
  const mine = new Set(items.flatMap((it) => (it.kind === 'pr' && !othersPr(it, i) ? [`${it.ref.repo}#${it.ref.number}`] : [])));
  const rounds = Object.fromEntries(Object.entries(i.memory.rounds ?? {}).filter(([id]) => (id.startsWith('review:') ? others.has(id.split(':')[1]!) : mine.has(id.split(':')[2] ?? ''))));
  const tries: Record<string, Tries> = {};
  const now = new Set(items.flatMap((it) => { const [tag, s] = [tagOf(it.stateId)?.id, subjectOf(it, i)]; return tag && s ? [`${tag}:${s}`] : []; }));
  for (const [id, t] of Object.entries(i.memory.tries)) {
    const [kind, key] = id.split(':') as [Move['do'], string];
    const l = ls.get(key);
    if (kind === 'review') {
      const it = others.get(key);
      if (it && !SEEN.has(it.stateId)) tries[id] = t; // while it reads, the queue may call the pull request something else
      continue;
    }
    if (kind === 'flow' || kind === 'refine') {
      const tag = kind === 'refine' ? 'needs-refinement' : id.split(':')[2]!.split('|')[0]!;
      if (tag === 'ready' ? known.has(key) : [...now].some((x) => x.toUpperCase() === `${tag}:${key}`.toUpperCase()) || i.now - t.at < TOOK_KEPT_MS) tries[id] = t;
      continue;
    }
    const over = kind === 'start' ? !!l || !known.has(key) : kind === 'resume' ? !l || (l.state === 'run' && !l.stopped && i.now - t.at > RETRY_AFTER_MS[2]!) : !open.has(id) && i.now - t.at > RETRY_AFTER_MS[2]!;
    if (!over) tries[id] = t;
  }
  const keep = (k: string): boolean => known.has(k);
  // a tag that is gone ends what a flow took it for; a moment without it (a read that came half) does not
  const took = Object.fromEntries(Object.entries(i.memory.took ?? {}).filter(([k, t]) => now.has(k) || i.now - t.at < TOOK_KEPT_MS || (k.startsWith('ready:') && known.has(k.slice(6)))));
  return { held: i.memory.held.filter(keep), tries, taken: Object.fromEntries(Object.entries(i.memory.taken).filter(([k]) => keep(k))), merged: i.memory.merged.filter((m) => i.now - m.at < MERGED_KEPT_MS), ...(Object.keys(rounds).length ? { rounds } : {}), ...(Object.keys(took).length ? { took } : {}) };
}
const TOOK_KEPT_MS = 10 * 60_000;
/** The review was given: what comes after is another look, not another try. */
const SEEN: ReadonlySet<StateId> = new Set<StateId>(['reviewed', 'ready-to-merge', 'draft']);

const MERGED_KEPT_MS = 36 * 3_600_000;
export const noteMerged = (mem: FlowMemory, m: Merged): FlowMemory => ({ ...mem, merged: [m, ...mem.merged] });

/** "Not now" and "Take it": a held ticket stays in the list, greyed; taking it back also forgets its failed starts. */
export function hold(mem: FlowMemory, key: string, on: boolean): FlowMemory {
  const k = key.toUpperCase();
  const held = mem.held.filter((x) => x !== k);
  if (on) return { ...mem, held: [...held, k] };
  const tries = Object.fromEntries(Object.entries(mem.tries).filter(([id]) => id !== moveId({ do: 'start', key: k }) && !id.startsWith(`flow:${k}:ready|`)));
  return { ...mem, held, tries };
}

/** "Try again": the tries of a ticket start over, and those of its pull request (`pr`), which a flow may have been started on. */
export function retry(mem: FlowMemory, key: string, pr?: string): FlowMemory {
  const k = [key, pr].map((x) => x?.toUpperCase());
  const without = <T>(r: Readonly<Record<string, T>> = {}): Record<string, T> => Object.fromEntries(Object.entries(r).filter(([id]) => !k.includes(id.split(':')[1])));
  return { ...mem, tries: without(mem.tries), ...(mem.rounds ? { rounds: without(mem.rounds) } : {}) };
}
