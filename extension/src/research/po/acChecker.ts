// "is this acceptance criterion testable as written?" is answered by the story checker's own detector
// (`jobs-pipeline/src/po/detector.rs`, reached through the sidecar's `po/detect`), NEVER by a word list kept here. A criterion that is vague
// ("fast", "easy") or open-ended ("etc") comes back with the word that makes it so. No `vscode` import.

export interface DetectSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface AcChecker {
  /** The words that make `ac` untestable (`fast`, `simple`); [] when it is fine; `undefined` when the checker could not be reached. */
  vague(ac: string): Promise<string[] | undefined>;
}

const UNTESTABLE_KEY = /^(vague_quantifier|unbounded_list):(.+)$/;

/** The detector's eval keys -> the words (`vague_quantifier:in_no_time` -> `in no time`). Only the two kinds that make a criterion untestable. */
export function untestableWords(keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const k of keys) {
    const m = UNTESTABLE_KEY.exec(k);
    if (m) {
      const word = m[2]!.replace(/_/g, ' ');
      if (!out.includes(word)) out.push(word);
    }
  }
  return out;
}

export function sidecarAcChecker(sidecar: DetectSidecar): AcChecker {
  return {
    async vague(ac: string): Promise<string[] | undefined> {
      try {
        const r = await sidecar.request<{ status?: string; findings?: unknown }>('po/detect', { text: ac });
        if (r?.status !== 'ok' || !Array.isArray(r.findings)) return undefined;
        return untestableWords(r.findings.filter((k): k is string => typeof k === 'string'));
      } catch {
        return undefined;
      }
    },
  };
}
