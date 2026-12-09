// A card dropped on a column does what Jira does with it. The drop is the person's yes (decided 2026-11): it is written at once and
// can be undone for a minute. What a drop does:
//   - onto a column: the workflow transition that leads to one of that column's statuses (asked when several do; refused in words when none does);
//   - out of a Scrum board's backlog section onto a column: planned into the active sprint (asked when there are several), then moved as above;
//   - onto a Scrum board's Backlog (its backlog section): moved out of the sprint into the backlog.
// Undo takes the transition back to the status it had (and the sprint move back), when the workflow allows it. `vscode`-free.

import type { JiraPort, JiraTransition } from '../../jira/types.js';
import { jiraWrites } from '../../jira/writeFunnel.js';
import { STAGE_NAME, type CanonStage } from './stages.js';
import type { BoardSnapshot, WatchCard } from './watch.js';

export const UNDO_FOR_MS = 60_000;

export interface MovePorts {
  jira: Pick<JiraPort, 'transitions' | 'transition' | 'activeSprints' | 'moveToSprint' | 'moveToBacklog'>;
  /** Which one of several (a transition, a sprint); undefined = cancelled. */
  choose(text: string, options: readonly string[]): Promise<number | undefined>;
  runId(): string;
  now(): number;
}

export interface MoveTarget {
  stage: CanonStage;
  /** The column dropped on; none = the board's backlog section. */
  column?: string;
}

export interface UndoEntry {
  key: string;
  boardId: number;
  at: number;
  /** Where it was. */
  status: string;
  statusId: string;
  stage: CanonStage;
  column?: string;
  /** It was planned into this sprint by the move (Undo puts it back in the backlog). */
  sprinted?: number;
  /** It was taken out of this sprint into the backlog (Undo plans it back). */
  unsprinted?: number;
  /** What the move did, for the Undo bar. */
  said: string;
}

/** What the person picked for the first card of a bulk drop (a transition, a sprint): the next cards take the same without asking again. */
export interface MoveMemo {
  transition?: string;
  sprint?: number;
}

export type MoveResult = { ok: true; message: string; to: { stage: CanonStage; column?: string; status?: string; statusId?: string }; undo: UndoEntry } | { ok: false; message: string };

const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The transitions that lead to one of the column's statuses. */
export function transitionsInto(offered: readonly JiraTransition[], statusNames: readonly string[]): JiraTransition[] {
  return offered.filter((t) => t.to && statusNames.some((n) => same(n, t.to!)));
}

async function pickTransition(p: MovePorts, key: string, into: readonly string[], where: string, memo?: MoveMemo): Promise<JiraTransition | { refused: string } | undefined> {
  const offered = await p.jira.transitions(key);
  const hits = transitionsInto(offered, into);
  if (!hits.length) return { refused: `Jira's workflow offers no way for ${key} into ${where}${offered.length ? ` (from here it can go: ${offered.map((t) => t.to ?? t.name).join(', ')})` : ''}. Nothing was changed.` };
  if (hits.length === 1) return hits[0];
  const known = memo?.transition ? hits.find((t) => same(t.name, memo.transition!)) : undefined;
  if (known) return known;
  const at = await p.choose(`${key}: which way into ${where}?`, hits.map((t) => (t.to && !same(t.to, t.name) ? `${t.name} (to ${t.to})` : t.name)));
  if (at !== undefined && memo) memo.transition = hits[at]!.name;
  return at === undefined ? undefined : hits[at];
}

async function pickSprint(p: MovePorts, boardId: number, key: string, memo?: MoveMemo): Promise<number | { refused: string } | undefined> {
  if (!p.jira.activeSprints || !p.jira.moveToSprint) return { refused: `This Jira connection cannot plan ${key} into a sprint. Nothing was changed.` };
  const sprints = await p.jira.activeSprints(boardId);
  if (!sprints.length) return { refused: `The board has no active sprint to plan ${key} into: start one in Jira first. Nothing was changed.` };
  if (sprints.length === 1) return sprints[0]!.id;
  if (memo?.sprint !== undefined && sprints.some((s) => s.id === memo.sprint)) return memo.sprint;
  const at = await p.choose(`${key}: plan it into which sprint?`, sprints.map((s) => s.name));
  if (at !== undefined && memo) memo.sprint = sprints[at]!.id;
  return at === undefined ? undefined : sprints[at]!.id;
}

export async function moveCard(p: MovePorts, snap: BoardSnapshot, card: WatchCard, target: MoveTarget, memo?: MoveMemo): Promise<MoveResult> {
  const write = { runId: p.runId() };
  const boardId = snap.board.id;
  const was: UndoEntry = { key: card.key, boardId, at: p.now(), status: card.status, statusId: card.statusId, stage: card.stage, ...(card.column ? { column: card.column } : {}), said: '' };
  const inBacklogSection = snap.map.virtualBacklog && !card.column;
  // onto the backlog section (a Scrum board)
  if (!target.column) {
    if (!snap.map.virtualBacklog) return { ok: false, message: 'Drop it on one of the Backlog columns.' };
    if (inBacklogSection) return { ok: false, message: `${card.key} is already in the backlog.` };
    if (!p.jira.moveToBacklog) return { ok: false, message: 'This Jira connection cannot move tickets to the backlog. Nothing was changed.' };
    const sprints = (await p.jira.activeSprints?.(boardId).catch(() => [])) ?? [];
    await jiraWrites(p.jira).moveToBacklog!([card.key], write);
    const said = `Moved ${card.key} to the backlog.`;
    return { ok: true, message: said, to: { stage: 'backlog' }, undo: { ...was, ...(sprints.length === 1 ? { unsprinted: sprints[0]!.id } : {}), said } };
  }
  const col = snap.map.columns.find((c) => same(c.name, target.column!));
  if (!col) return { ok: false, message: `The board has no column "${target.column}" any more: refresh it.` };
  if (col.name === card.column && !inBacklogSection) return { ok: false, message: `${card.key} is already in ${col.name}.` };
  let sprinted: number | undefined;
  if (inBacklogSection) {
    const s = await pickSprint(p, boardId, card.key, memo);
    if (s === undefined) return { ok: false, message: 'Cancelled: nothing was changed.' };
    if (typeof s === 'object') return { ok: false, message: s.refused };
    sprinted = s;
  }
  const names = col.statusIds.map((id) => snap.statusNames[id] ?? id);
  const already = col.statusIds.includes(card.statusId);
  let t: JiraTransition | undefined;
  if (!already) {
    const picked = await pickTransition(p, card.key, names, col.name, memo);
    if (picked === undefined) return { ok: false, message: 'Cancelled: nothing was changed.' };
    if ('refused' in picked) return { ok: false, message: picked.refused };
    t = picked;
  }
  if (sprinted !== undefined) await jiraWrites(p.jira).moveToSprint!(sprinted, [card.key], write);
  if (t) await jiraWrites(p.jira).transition(card.key, { id: t.id }, write);
  const status = t?.to ?? card.status;
  const statusId = col.statusIds.find((id) => same(snap.statusNames[id] ?? '', status)) ?? (already ? card.statusId : col.statusIds[0]!);
  const said = `Moved ${card.key} to ${col.name}${sprinted !== undefined ? ' (planned into the sprint)' : ''}${t && !same(t.to ?? '', col.name) ? `, status ${t.to}` : ''}.`;
  return { ok: true, message: said, to: { stage: col.stage, column: col.name, status, statusId }, undo: { ...was, ...(sprinted !== undefined ? { sprinted } : {}), said } };
}

/** Takes a move back. Refused in words when the workflow has no way back (or the minute is over). */
export async function undoMove(p: MovePorts, u: UndoEntry, now: { status: string }): Promise<MoveResult> {
  if (p.now() - u.at > UNDO_FOR_MS) return { ok: false, message: 'Undo is only offered for a minute after a move.' };
  const write = { runId: p.runId() };
  if (!same(now.status, u.status)) {
    const offered = await p.jira.transitions(u.key);
    const back = transitionsInto(offered, [u.status]);
    if (!back.length) return { ok: false, message: `Jira's workflow has no way for ${u.key} back to ${u.status}: move it in Jira. Nothing was changed.` };
    await jiraWrites(p.jira).transition(u.key, { id: back[0]!.id }, write);
  }
  if (u.sprinted !== undefined && p.jira.moveToBacklog) await jiraWrites(p.jira).moveToBacklog!([u.key], write);
  if (u.unsprinted !== undefined && p.jira.moveToSprint) await jiraWrites(p.jira).moveToSprint!(u.unsprinted, [u.key], write);
  const message = `Undone: ${u.key} is back in ${u.column ?? STAGE_NAME[u.stage]}.`;
  return { ok: true, message, to: { stage: u.stage, ...(u.column ? { column: u.column } : {}), status: u.status, statusId: u.statusId }, undo: u };
}
