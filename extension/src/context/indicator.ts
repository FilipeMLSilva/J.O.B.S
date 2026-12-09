// Item 9: the master chat's context readout, shown in the status bar and on Home: master context size against the cap,
// credits used today, handoffs in flight. This file is pure wording over a snapshot; the numbers come from the session
// (context/session.ts `readout()`) and `creditsSummary()` (budget/index.ts). `vscode`-free.

export interface ContextReadout {
  contextTokens: number;
  /** The cap in tokens; undefined or 0 means none. */
  capTokens?: number;
  /** Percent of the cap, when there is one. */
  pct?: number;
  /** False when the credit budget could not be read: the readout says so instead of showing zero. */
  creditsAvailable: boolean;
  creditsToday?: number;
  creditsCapDay?: number;
  inFlight: number;
}

export type ReadoutTone = 'none' | 'decide' | 'degraded';

const kilo = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

export function contextText(r: ContextReadout): string {
  return r.capTokens && r.capTokens > 0 ? `${kilo(r.contextTokens)} of ${kilo(r.capTokens)} tokens (${r.pct ?? 0}%)` : `${kilo(r.contextTokens)} tokens (no cap)`;
}

export function creditsText(r: ContextReadout): string {
  if (!r.creditsAvailable) return 'credits unavailable';
  const cap = r.creditsCapDay ? ` of ${r.creditsCapDay}` : '';
  return `${r.creditsToday ?? 0}${cap} credits today`;
}

export function handoffsText(r: ContextReadout): string {
  return r.inFlight === 1 ? '1 handoff in flight' : `${r.inFlight} handoffs in flight`;
}

/** Amber from the near-cap line, so the person sees compaction coming. */
export function readoutTone(r: ContextReadout, nearCapPct: number): ReadoutTone {
  return r.pct !== undefined && r.pct >= nearCapPct ? 'decide' : 'none';
}
