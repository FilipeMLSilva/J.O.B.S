// The model choices of the Settings page (the four `jobs.models.*` rows) and the wizard's Copilot step: what Copilot lists, de-duplicated by id and in a stable
// order (family, then version). `vscode`-free: the probe itself is CopilotPort.listModels (vscodePorts.ts); this only shapes its answer.

import type { CopilotModelInfo, CopilotPort } from './ports.js';

/** What a settings render knows about Copilot's models: the list, or 'failed' when the probe threw. Absent means "not probed" (the common list, no hint). */
export type CopilotModelProbe = readonly CopilotModelInfo[] | 'failed';

export const MODELS_FALLBACK_HINT = "Couldn't list Copilot models: showing the common ones.";

/** De-duplicated by id (first one wins), sorted by family then version (numeric-aware), then name and id so the order is stable. */
export function normaliseModels(models: readonly CopilotModelInfo[]): CopilotModelInfo[] {
  const seen = new Set<string>();
  const out: CopilotModelInfo[] = [];
  for (const m of models) {
    if (!m || typeof m.id !== 'string' || m.id === '' || seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
  }
  const cmp = (a: string, b: string): number => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
  return out.sort((a, b) => cmp(a.family ?? a.id, b.family ?? b.id) || cmp(a.version ?? '', b.version ?? '') || cmp(a.name, b.name) || cmp(a.id, b.id));
}

/** The probe, never throwing: the normalised list, or 'failed'. A timeout counts as a failure so the page never waits on a stuck host. */
export async function probeCopilotModels(port: Pick<CopilotPort, 'listModels'>, timeoutMs = 4000): Promise<CopilotModelProbe> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
    });
    return normaliseModels(await Promise.race([port.listModels(), timeout]));
  } catch {
    return 'failed';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Loose match of a set value against a model: equal to its id, or contained in its id or name (so "haiku-4.5" finds "claude-haiku-4.5"). */
export function modelMatches(value: string, m: CopilotModelInfo): boolean {
  const v = value.trim().toLowerCase();
  if (v === '') return false;
  return m.id.toLowerCase() === v || m.id.toLowerCase().includes(v) || m.name.toLowerCase().includes(v);
}

/** The one-line result of a (re-)probe: how many models, which are new since `before`, or the fallback hint. */
export function reprobeText(before: CopilotModelProbe | undefined, after: CopilotModelProbe): string {
  if (after === 'failed' || after.length === 0) return MODELS_FALLBACK_HINT;
  const n = `Found ${after.length} Copilot model${after.length === 1 ? '' : 's'}`;
  if (!Array.isArray(before) || before.length === 0) return `${n}.`;
  const known = new Set(before.map((m) => m.id));
  const fresh = after.filter((m) => !known.has(m.id));
  return fresh.length === 0 ? `${n}, none new.` : `${n}, ${fresh.length} new: ${fresh.map((m) => m.name).join(', ')}.`;
}

/** The model a set value stands for: an exact id first, then the first loose match. */
export function findModel(value: string, models: readonly CopilotModelInfo[]): CopilotModelInfo | undefined {
  const v = value.trim().toLowerCase();
  return models.find((m) => m.id.toLowerCase() === v) ?? models.find((m) => modelMatches(value, m));
}
