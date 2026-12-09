// Two steps in one place. REVERT is a memory wipe: J.O.B.S's records of the ticket and its local work (worktrees, branches)
// go, but the ticket stays assigned to the person and In Progress. LET GO, the second click, unassigns it and moves it back to Ready (never
// In Progress), and back where it was on the board. What follows is the 2.2.2 description of the whole, which Let Go still is on the Jira side.
//
//
// Where it was is read from the ticket's own Jira history, not from J.O.B.S's memory (the Undo toast's memory is gone after a reload, and a
// ticket started days ago has none): the last time it was assigned to the person is the start; the first change of each field from then on
// says what that field was before. A field that did not change since is left as it is. Then J.O.B.S's own records of the ticket are cleared,
// and its local branches and worktrees that hold no work of their own are removed (anything with work is kept and named). Pure; the cockpit
// wires the ports.

export interface HistoryItem {
  field: string;
  from: string | null;
  fromString: string | null;
  to: string | null;
  toString: string | null;
}

export interface History {
  at: number;
  items: HistoryItem[];
}

const s = (v: unknown): string | null => (typeof v === 'string' ? v : v === null || v === undefined ? null : String(v));

/** The histories of an `expand=changelog` issue, oldest first. Anything unreadable is left out. */
export function historiesOf(raw: unknown): History[] {
  const log = (raw as { changelog?: { histories?: unknown } } | null)?.changelog?.histories;
  if (!Array.isArray(log)) return [];
  return log
    .map((h) => {
      const o = (h ?? {}) as { created?: unknown; items?: unknown };
      const at = typeof o.created === 'string' ? Date.parse(o.created) : NaN;
      const items = (Array.isArray(o.items) ? o.items : []).map((i) => {
        const x = (i ?? {}) as Record<string, unknown>;
        return { field: String(x.field ?? ''), from: s(x.from), fromString: s(x.fromString), to: s(x.to), toString: s(x.toString) };
      });
      return { at, items };
    })
    .filter((h) => Number.isFinite(h.at) && h.items.length > 0)
    .sort((a, b) => a.at - b.at);
}

export interface PriorState {
  /** When the ticket was assigned to the person (the start). */
  since: number;
  /** The status before the start; absent when it did not change since. */
  status?: string;
  /** Who had it before: `null` for nobody. */
  assignee: { name: string | null; display: string | null };
  /** The sprint before the start: the backlog, or a sprint; absent when its sprint did not change since. */
  sprint?: { backlog: true } | { backlog: false; id: number; name: string };
}

const isSprint = (field: string): boolean => field.toLowerCase() === 'sprint';

/** What the ticket was before the person last took it; `undefined` when its history does not show it assigned to them. */
export function priorState(histories: readonly History[], me: string): PriorState | undefined {
  const who = me.trim().toLowerCase();
  if (!who) return undefined;
  let anchor = -1;
  histories.forEach((h, n) => {
    if (h.items.some((i) => i.field === 'assignee' && (i.to ?? '').toLowerCase() === who)) anchor = n;
  });
  if (anchor < 0) return undefined;
  const since = histories.slice(anchor);
  const firstOf = (match: (f: string) => boolean): HistoryItem | undefined => {
    for (const h of since) for (const i of h.items) if (match(i.field)) return i;
    return undefined;
  };
  const assigned = histories[anchor]!.items.find((i) => i.field === 'assignee')!;
  const status = firstOf((f) => f === 'status');
  const sprint = firstOf(isSprint);
  const out: PriorState = { since: histories[anchor]!.at, assignee: { name: assigned.from || null, display: assigned.fromString || null } };
  if (status?.fromString) out.status = status.fromString;
  if (sprint) {
    const ids = (sprint.from ?? '').split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
    const names = (sprint.fromString ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    out.sprint = ids.length ? { backlog: false, id: ids[ids.length - 1]!, name: names[names.length - 1] ?? `sprint ${ids[ids.length - 1]}` } : { backlog: true };
  }
  return out;
}

/** The plan in words, for the confirmation: what Jira gets back, and what J.O.B.S clears. */
export function planLines(key: string, prior: PriorState | undefined): string[] {
  if (!prior) return [`Jira: ${key}'s history does not show it assigned to you, so you are unassigned and it is moved to Ready; its sprint stays as it is.`];
  return [
    `Status: back to ${prior.status && !WORKING.test(prior.status) ? prior.status : 'Ready'} (not In Progress).`,
    prior.sprint ? (prior.sprint.backlog ? 'Board: out of the sprint, back to the backlog.' : `Board: back to ${prior.sprint.name}.`) : 'Board: its sprint did not change since you took it, so it stays where it is.',
    prior.assignee.name ? `Assignee: back to ${prior.assignee.display ?? prior.assignee.name}.` : 'Assignee: you are unassigned; nobody has it.',
  ];
}

/** A status a ticket is worked in, not one it waits in. */
const WORKING = /progress|review|^develop|in develop|doing|testing|\bqa\b|blocked|done|closed|resolved/i;
/** Ready-like statuses, the first match wins. */
const READY = [/^ready\b/i, /ready/i, /selected for development/i, /^to ?do$/i, /^open$/i, /backlog/i];

/** Where Let Go moves the ticket: its status before you took it when that was a waiting one, else the first Ready-like transition. */
export function readyTransition(options: readonly { id: string; name: string; to?: string }[], prior?: string): { id: string; to: string } | undefined {
  const target = (t: { name: string; to?: string }): string => t.to ?? t.name;
  if (prior && !WORKING.test(prior)) {
    const back = options.find((t) => target(t).toLowerCase() === prior.toLowerCase());
    if (back) return { id: back.id, to: target(back) };
  }
  for (const re of READY) {
    const hit = options.find((t) => re.test(target(t)) && !WORKING.test(target(t)));
    if (hit) return { id: hit.id, to: target(hit) };
  }
  return undefined;
}

export interface LetGoPorts {
  history(key: string): Promise<unknown>;
  me(): Promise<string | undefined>;
  transitions(key: string): Promise<{ id: string; name: string; to?: string }[]>;
  transition(key: string, id: string, runId: string): Promise<void>;
  assign(key: string, user: string, runId: string): Promise<void>;
  unassign(key: string, runId: string): Promise<void>;
  moveToBacklog?(key: string, runId: string): Promise<void>;
  moveToSprint?(sprintId: number, key: string, runId: string): Promise<void>;
  /** The person confirms the plan (the click is not enough: this writes to Jira and clears J.O.B.S's records). */
  confirm(title: string, lines: string[]): Promise<boolean>;
  /** J.O.B.S's own records of the ticket; returns what was cleared, in words. */
  clearRecords(key: string): Promise<string[]>;
  /** Local branches and worktrees with no work of their own are removed; returns what was removed and what was kept, in words. */
  tidyGit(key: string): Promise<{ removed: string[]; kept: string[] }>;
  /** Who has the ticket now (its Jira user name; null:
   * nobody). A ticket you never took and that is not yours is not touched in Jira: it stays where it is, for whoever picks it up. */
  assignee?(key: string): Promise<string | null>;
  /** The ticket's local work, discarded whole (its worktrees and local branches, as Revert does) instead of tidied; the plan lists it. */
  discard?: { lines: string[]; kept?: string[]; apply(): Promise<{ removed: string[]; kept: string[] }> };
  /** Archives the ticket's chat; returns its title when it did. */
  archiveChat?(key: string): Promise<string | undefined>;
  now?: () => number;
}

export type LetGoOutcome = { status: 'done'; lines: string[] } | { status: 'cancelled' } | { status: 'error'; message: string };

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Reads the history, asks once, then: the status, the sprint, the assignee (each said, a failure noted and the rest carried on), the records, git. */
export async function letGo(key: string, ports: LetGoPorts): Promise<LetGoOutcome> {
  let prior: PriorState | undefined;
  let notMine = false;
  try {
    const me = await ports.me();
    if (!me) return { status: 'error', message: 'J.O.B.S does not know your Jira user yet, so it cannot tell when you took the ticket. Nothing was changed.' };
    prior = priorState(historiesOf(await ports.history(key)), me);
    if (!prior && ports.assignee) {
      const who = await ports.assignee(key);
      notMine = !who || who.toLowerCase() !== me.toLowerCase();
    }
  } catch (err) {
    return { status: 'error', message: `J.O.B.S could not read ${key}'s history, so nothing was changed: ${msg(err)}` };
  }
  const plan = [
    ...(notMine ? [`Jira: nothing changes: ${key} is not assigned to you and you never took it, so it stays where it is for whoever picks it up.`] : planLines(key, prior)),
    'J.O.B.S: anything it still holds of the ticket is cleared (its run, plan, questions and research).',
    ...(ports.discard ? [...(ports.discard.lines.length ? ports.discard.lines.map((l) => `Git: discarded: ${l}.`) : ['Git: no local work of the ticket to discard.']), ...(ports.discard.kept ?? []).map((l) => `Git: kept: ${l}.`)] : ['Git: its local branches and worktrees with no work of their own are removed; any with commits, a push or uncommitted changes are kept.']),
    ...(ports.archiveChat ? ['Chat: its Dev chat is archived (unarchive it from the sessions list to read it again).'] : []),
  ];
  if (!(await ports.confirm(`Let go of ${key}?`, plan))) return { status: 'cancelled' };
  const runId = `letgo-${key.toLowerCase()}-${(ports.now ?? Date.now)().toString(36)}`;
  const done: string[] = [];
  if (!notMine) try {
    const options = await ports.transitions(key);
    const back = readyTransition(options, prior?.status);
    if (back) {
      await ports.transition(key, back.id, runId);
      done.push(`${key} is back in ${back.to}.`);
    } else done.push(`Jira offers no way from its current status to Ready: move it by hand.`);
  } catch (err) {
    done.push(`The move back to Ready failed (${msg(err)}): move it by hand.`);
  }
  if (!notMine && prior?.sprint) {
    try {
      if (prior.sprint.backlog) {
        if (!ports.moveToBacklog) throw new Error('this Jira has no backlog API');
        await ports.moveToBacklog(key, runId);
        done.push(`${key} is back in the backlog.`);
      } else {
        if (!ports.moveToSprint) throw new Error('this Jira has no sprint API');
        await ports.moveToSprint(prior.sprint.id, key, runId);
        done.push(`${key} is back in ${prior.sprint.name}.`);
      }
    } catch (err) {
      done.push(`It could not be put back ${prior.sprint.backlog ? 'in the backlog' : `in ${prior.sprint.name}`} (${msg(err)}): move it on the board by hand.`);
    }
  }
  if (notMine) done.push(`${key} is left as it is in Jira.`);
  else try {
    if (prior?.assignee.name) {
      await ports.assign(key, prior.assignee.name, runId);
      done.push(`It is back with ${prior.assignee.display ?? prior.assignee.name}.`);
    } else {
      await ports.unassign(key, runId);
      done.push('You are unassigned.');
    }
  } catch (err) {
    done.push(`The assignee could not be changed (${msg(err)}): change it by hand.`);
  }
  const cleared = await ports.clearRecords(key).catch((err: unknown) => [`J.O.B.S's records could not all be cleared: ${msg(err)}`]);
  if (cleared.length) done.push(`Cleared: ${cleared.join(', ')}.`);
  const git = await (ports.discard ? ports.discard.apply() : ports.tidyGit(key)).catch((err: unknown) => ({ removed: [] as string[], kept: [`git could not be read (${msg(err)})`] }));
  if (git.removed.length) done.push(`Removed: ${git.removed.join(', ')}.`);
  if (git.kept.length) done.push(`Kept: ${git.kept.join(', ')}.`);
  const chat = ports.archiveChat ? await ports.archiveChat(key).catch(() => undefined) : undefined;
  if (chat) done.push(`${chat} is archived.`);
  return { status: 'done', lines: done };
}

export interface RevertPorts {
  /** What the git side would discard (letGoGit.ts `discardTicketGit`). */
  planGit(key: string): Promise<{ discard: string[]; kept: string[]; apply(): Promise<{ removed: string[]; kept: string[] }> }>;
  confirm(title: string, lines: string[]): Promise<boolean>;
  clearRecords(key: string): Promise<string[]>;
}

/** Revert, the first click: asks once with exactly what goes, then wipes J.O.B.S's records and the local work. Jira is not touched. */
export async function revert(key: string, ports: RevertPorts): Promise<LetGoOutcome> {
  let git: Awaited<ReturnType<RevertPorts['planGit']>>;
  try {
    git = await ports.planGit(key);
  } catch (err) {
    return { status: 'error', message: `J.O.B.S could not read ${key}'s branches, so nothing was changed: ${msg(err)}` };
  }
  const plan = [
    `Jira: nothing changes. ${key} stays assigned to you and In Progress; Let Go (the next click) gives it back.`,
    'J.O.B.S forgets it: its run, open questions, plan, research memory, setup, takeover and pairing records, handoffs and Jira orders.',
    ...(git.discard.length ? git.discard.map((d) => `Discarded: ${d}.`) : ['Git: no local branch or worktree of the ticket to discard.']),
    ...git.kept.map((k) => `Kept: ${k}.`),
  ];
  if (!(await ports.confirm(`Revert ${key}? Its work and J.O.B.S's memory of it are discarded.`, plan))) return { status: 'cancelled' };
  const done: string[] = [];
  const cleared = await ports.clearRecords(key).catch((err: unknown) => [`J.O.B.S's records could not all be cleared: ${msg(err)}`]);
  if (cleared.length) done.push(`Cleared: ${cleared.join(', ')}.`);
  const out = await git.apply().catch((err: unknown) => ({ removed: [] as string[], kept: [`git failed (${msg(err)})`] }));
  if (out.removed.length) done.push(`Discarded: ${out.removed.join(', ')}.`);
  if (out.kept.length) done.push(`Kept: ${out.kept.join(', ')}.`);
  done.push(`${key} is still yours and In Progress: Start begins it again from a clean default branch, or Let Go gives it back.`);
  return { status: 'done', lines: done };
}
