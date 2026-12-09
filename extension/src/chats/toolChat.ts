// Which item a chat is, decided from a J.O.B.S LM tool call (the only signal a chat that is not `@jobs` gives the extension: the call's
// `toolInvocationToken.sessionResource`). A chat the person opened themselves (plain Copilot, an agent, the Copilot CLI host) that uses J.O.B.S is
// ad-hoc work: "Ad-Hoc #n", Running, "Ongoing", exactly like a plain `@jobs` chat. A dedicated handoff chat (Review / Dev / PO) is recorded under
// its handoff title by its handoff tools. A chat already recorded under a title keeps it: a handoff tool called from it to INSPECT another item
// never takes it over. Pure (`vscode`-free).

import { ADHOC_TITLE_RE } from './adhocNames.js';

export type ToolChatAction =
  | { kind: 'none' }
  /** Record this chat under the handoff's title. `releaseAdhoc`: the ad-hoc title it was given by mistake a moment before (its record is dropped). */
  | { kind: 'handoff'; title: string; releaseAdhoc?: string }
  /** A chat J.O.B.S has never seen: ad-hoc work. */
  | { kind: 'adhoc' };

export interface ToolChatInput {
  /** The calling chat's session (`sessionUriOf(token)`); undefined when the host did not say. */
  uri: string | undefined;
  /** The title this session is already recorded under, if any. */
  recordedAs: string | undefined;
  /** The handoff a handoff tool (`jobs_handoffContext`, `jobs_handoffNote`) named, by its chat title; undefined for any other tool. */
  handoffTitle?: string | undefined;
  /** The session the handoff's title is recorded with, if any. */
  handoffUri?: string | undefined;
  /** J.O.B.S opened a chat for that handoff a moment ago (`ChatSwitcher.expecting`): only then may a chat become the handoff's own. */
  handoffExpected?: boolean;
  /** VS Code titles this session as something else than the handoff (`sessionState.contradicts`): it is not the handoff's chat. */
  contradicted?: boolean;
  /** An `@jobs` turn is running in this chat: the participant records it itself, after the turn. */
  participantTurn?: boolean;
  /**
   * What VS Code titles this session (`sessionOf(uri)?.label`). A chat J.O.B.S opened itself as `Scaffold Agent - <repo>[ - <step>]` (roster/scaffold.ts) is not a handoff
   * and is not ad-hoc work: it is never filed as "Ad-Hoc #n", whichever J.O.B.S tool it calls first (`jobs_agentFacts` is step 1 of its prompt).
   */
  sessionLabel?: string | undefined;
  /** whether a recorded title is ad-hoc work (an `Ad-Hoc #n`, or a name the person gave it). Absent: `Ad-Hoc #n` only. */
  isAdhoc?: (title: string) => boolean;
}

/** The title of a Scaffold Agent chat (the same two forms as chats/sessionState.ts `isOpenedTitle`, which only protects a title the switcher already knows). */
export const SCAFFOLD_CHAT_RE = /^Scaffold Agent - \S/;

export function toolChatAction(i: ToolChatInput): ToolChatAction {
  if (!i.uri || i.participantTurn) return { kind: 'none' };
  if (i.recordedAs === undefined && i.sessionLabel !== undefined && SCAFFOLD_CHAT_RE.test(i.sessionLabel.trim())) return { kind: 'none' };
  // A chat that calls a handoff tool is that handoff's own only when J.O.B.S just opened it for it and its title does not say otherwise;
  // any other chat is only looking at the handoff (2026-10-22: a chat inspecting a review was filed as the review's chat).
  if (i.handoffTitle && (i.handoffExpected !== true || i.contradicted === true)) return i.recordedAs === undefined ? { kind: 'adhoc' } : { kind: 'none' };
  if (i.handoffTitle) {
    if (i.recordedAs === i.handoffTitle) return { kind: 'none' };
    if (i.recordedAs === undefined) return { kind: 'handoff', title: i.handoffTitle };
    // A dedicated chat whose first J.O.B.S call was not its handoff tool was taken for ad-hoc work; its handoff has no chat yet, so it is this one.
    if ((i.isAdhoc ?? ((t: string) => ADHOC_TITLE_RE.test(t)))(i.recordedAs) && i.handoffUri === undefined) return { kind: 'handoff', title: i.handoffTitle, releaseAdhoc: i.recordedAs };
    return { kind: 'none' };
  }
  return i.recordedAs === undefined ? { kind: 'adhoc' } : { kind: 'none' };
}

/** The `@jobs` turns running now, by session: a tool the participant calls inside its own turn is not a second registration. */
export class ParticipantTurns {
  private readonly open = new Map<string, number>();
  begin(uri: string | undefined): void {
    if (uri) this.open.set(uri, (this.open.get(uri) ?? 0) + 1);
  }
  end(uri: string | undefined): void {
    if (!uri) return;
    const n = (this.open.get(uri) ?? 0) - 1;
    if (n > 0) this.open.set(uri, n);
    else this.open.delete(uri);
  }
  has(uri: string | undefined): boolean {
    return uri !== undefined && this.open.has(uri);
  }
}

export const participantTurns = new ParticipantTurns();

/**
 * Which ad-hoc row a `jobs_adhocStatus` call is
 * about. The calling chat's session first (its ledger id); when the call carries no session, the id J.O.B.S gave the chat when it recorded it
 * (`chat-...`) or the row's current name (a rename keeps the id and changes the name). Only open ad-hoc rows. `why`: what was missing, for the answer.
 */
export function resolveAdhocChat(
  records: readonly { id: string; kind: string; title?: string; status?: string }[],
  fromSession: string | undefined,
  hint: string | undefined,
  recent?: string,
): { id: string } | { other: { id: string; title: string } } | { why: 'no-session' | 'not-adhoc' } {
  const open = records.filter((r) => r.kind === 'adhoc' && r.status !== 'done' && r.status !== 'failed');
  const named = (): { id: string; title: string; byId: boolean } | undefined => {
    const h = hint?.trim();
    if (!h) return undefined;
    const byId = open.find((r) => r.id === h);
    if (byId) return { id: byId.id, title: byId.title ?? byId.id, byId: true };
    const byName = open.filter((r) => (r.title ?? '').trim().toLowerCase() === h.toLowerCase());
    return byName.length === 1 ? { id: byName[0]!.id, title: byName[0]!.title ?? byName[0]!.id, byId: false } : undefined;
  };
  // F2b (N10): a chat whose own session is a known row changes only that row. A hint that names another row is a question for the person.
  if (fromSession && open.some((r) => r.id === fromSession)) {
    const other = named();
    return other && other.id !== fromSession ? { other: { id: other.id, title: other.title } } : { id: fromSession };
  }
  const hit = named();
  // No session to prove whose call it is: an id J.O.B.S gave the chat, or a name that exactly ONE open ad-hoc row carries (named() is undefined for two), is
  // accepted without a modal (ruling 2026-11-20); anything else is not guessed.
  if (hit) return { id: hit.id };
  // No session and no hint: the one chat that called J.O.B.S lately (RecentToolChats), when it is open ad-hoc work.
  if (!fromSession && !hint?.trim() && recent && open.some((r) => r.id === recent)) return { id: recent };
  return { why: fromSession ? 'not-adhoc' : 'no-session' };
}

/**
 * The chats that called a J.O.B.S tool with a session, for a `jobs_adhocStatus` call whose token carries none. A token with only a session id
 * finds the chat recorded with it; with no id at all, the one chat seen in the last `windowMs`. Two chats in that window, or a session id never
 * recorded, are not guessed (undefined).
 */
export class RecentToolChats {
  private readonly seen = new Map<string, number>();
  private readonly bySession = new Map<string, string>();
  constructor(private readonly windowMs = 30 * 60_000) {}
  note(chatId: string, sessionId: string | undefined, now: number): void {
    for (const [id, at] of this.seen) if (now - at > this.windowMs) this.seen.delete(id);
    this.seen.set(chatId, now);
    if (sessionId) this.bySession.set(sessionId, chatId);
  }
  lookup(sessionId: string | undefined, now: number): string | undefined {
    if (sessionId) return this.bySession.get(sessionId);
    const live = [...this.seen].filter(([, at]) => now - at <= this.windowMs);
    return live.length === 1 ? live[0]![0] : undefined;
  }
}

/**
 * A Setup tool (jobs_setupApply, ...) re-files the calling chat as the Setup chat only when it IS one:
 * VS Code titles it as a Setup chat (`Agentic Setup Wizard`, `Configure J.O.B.S`), or J.O.B.S just opened it as one. Ad-hoc work that saves
 * a setting stays ad-hoc work (its row, its name, its chat), and the Setup chat's own link is never moved onto it.
 */
export function setupToolClaims(i: { sessionLabel?: string; expecting: boolean; titles: readonly string[] }): boolean {
  if (i.expecting) return true;
  const label = (i.sessionLabel ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return !!label && i.titles.some((t) => label.startsWith(t.toLowerCase()));
}
