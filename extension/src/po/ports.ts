// The refine engine's injectable seams: narrow, `vscode`-free, so engine.ts
// is unit-tested with fakes (fakePorts.ts) and panel.ts is the only file
// that touches the real editor.

import type { OpenSession, PoAnswer, PoComplete, PoProgress, PoQuestion } from './types.js';

export interface PoSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** The slice of `DegradedMonitor` this needs. */
export interface DegradedGate {
  refusalFor(needs: ('sidecar' | 'mcp')[]): string | undefined;
}

export type ResumeChoice = { kind: 'resume'; sessionId: string } | { kind: 'new' };

export interface PoUi {
  /** The story text to refine (selection, open document or typed in); `undefined` when dismissed. */
  pickStory(): Promise<string | undefined>;
  /** Offered when unfinished sessions exist; `undefined` cancels the command. */
  chooseResume(sessions: OpenSession[]): Promise<ResumeChoice | undefined>;
  /** Shows one stop and resolves with the answer; `undefined` when the user pauses or closes it. */
  askQuestion(question: PoQuestion, progress: PoProgress): Promise<PoAnswer | undefined>;
  showResult(result: PoComplete): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}
