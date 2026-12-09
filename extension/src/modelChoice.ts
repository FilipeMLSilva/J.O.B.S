// Which Copilot model J.O.B.S uses. `vscode`-free so it can be tested.
//
// Rule: the model the person picked in the Copilot Chat picker is used as it is.
// Only when the picker is on "Auto" (a router, not a model: it cannot answer a
// request that carries tools and no routing hints) is a concrete model chosen,
// in this order: the `jobs.chat.model` setting, the last concrete model used,
// then the first available Copilot model.

export interface ModelLike {
  id: string;
  family?: string;
  name?: string;
}

/** Copilot's "Auto" entry in the model picker is a router, not a model. */
export function isAutoModel(m: ModelLike): boolean {
  return /(^|[-_/])auto$/i.test(m.id) || /^auto$/i.test(m.family ?? '') || /^auto$/i.test(m.name ?? '');
}

export type ChoiceSource = 'setting' | 'remembered' | 'first';

export interface ChoiceInput {
  /** `jobs.chat.model`: an id, family or name. Empty means "same as the chat picker". */
  configured?: string;
  /** The id of the last concrete model used with @jobs. */
  remembered?: string;
}

const matches = (m: ModelLike, want: string): boolean => {
  const w = want.trim().toLowerCase();
  return w.length > 0 && [m.id, m.family, m.name].some((v) => v?.toLowerCase() === w);
};

export function pickConcrete<T extends ModelLike>(models: readonly T[], input: ChoiceInput): { model: T; source: ChoiceSource } | undefined {
  const concrete = models.filter((m) => !isAutoModel(m));
  if (input.configured) {
    const m = concrete.find((x) => matches(x, input.configured!));
    if (m) return { model: m, source: 'setting' };
  }
  if (input.remembered) {
    const m = concrete.find((x) => matches(x, input.remembered!));
    if (m) return { model: m, source: 'remembered' };
  }
  const first = concrete[0];
  return first ? { model: first, source: 'first' } : undefined;
}

export function describeChoice(source: ChoiceSource, name: string): string {
  const why = source === 'setting' ? 'the jobs.chat.model setting' : source === 'remembered' ? 'the model you last used with @jobs' : 'the first available Copilot model';
  return `The chat model picker is on Auto, which J.O.B.S cannot use directly, so this answer came from ${name} (${why}). Pick a model in the picker, or set jobs.chat.model, to choose.`;
}
