// The narrow seam between the @jobs chat (chat/core.ts, which may name no sidecar method and write no file) and the master
// session (context/session.ts, which does). The chat calls these; nothing else of the master is visible to it. `vscode`-free.

import type { ThreadRef, ThreadView } from '../handoff/chat.js';

export interface MasterHistoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface TurnStart {
  prompt: string;
  command?: string;
  history: readonly MasterHistoryTurn[];
  /** The mode read for this turn, when it could be. */
  mode?: string;
}

export interface TurnPlan {
  /** Put at the head of the model context: the rolling summary and the state (the full template on a re-injection). */
  context: string;
  /** Leading history turns already folded into the rolling summary: not replayed. */
  skip: number;
}

export interface TurnEnd extends TurnStart {
  /** What the person saw. */
  answer: string;
  kind: 'answered' | 'refused' | 'failed';
  /** Unused since the cap moved to tokens (the session resolves it); kept so callers need no change. */
  cap?: number | undefined;
}

export interface MasterButton {
  command: string;
  title: string;
  arguments?: unknown[];
}

/** What follows an answer: a compaction proposal or a note that one ran, with its buttons. */
export interface TurnFollowUp {
  markdown: string;
  buttons: MasterButton[];
}

export interface MasterPort {
  begin(t: TurnStart): Promise<TurnPlan>;
  end(t: TurnEnd): Promise<TurnFollowUp | undefined>;
  /** `@jobs /context`: the master state, the size against the cap, credits, handoffs. */
  describe(): Promise<{ markdown: string; buttons: MasterButton[] }>;
  /** `@jobs /compact`: compact now (the person asked). */
  compactNow(): Promise<{ markdown: string; buttons: MasterButton[] }>;
  /** `@jobs /handoff <role> <ticket> <goal>`: hand task work to a role agent. */
  handoff(args: string, invokeTool: (name: string, input: Record<string, unknown>) => Promise<string>, opts?: { id?: string }): Promise<{ markdown: string; buttons: MasterButton[] }>;
  /** Item 12: a dedicated handoff chat. Loads (or creates through the board) the handoff of this chat from J.O.B.S's own store; a string says why it cannot. */
  /** Stage U4: record the item (ticket key) this session is scoped to, so the scope guard compares later keys with it. */
  noteItem?(key: string): void;
  /** Stage U4: a decision of this item's chat, in its own decision log. */
  noteDecision?(text: string, reason: string): void;
  openThread?(ref: ThreadRef): Promise<ThreadView | string>;
  /** Item 12: after a turn in a dedicated chat: the turn goes to the handoff's transcript and a conclusion goes to the master as one entry. */
  endThread?(id: string, turn: { prompt: string; command?: string | undefined; answer: string }): void;
}
