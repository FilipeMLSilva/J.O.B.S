// Item 3: which Copilot model the PR review's read-only session runs on. Pure and `vscode`-free: the live list and the person's own pick arrive as data.
//
//   - Review's step pick (the Agents screen's per-step model select, roster/slots.ts `resolveSlots(...).review`, repo > All > Default) wins when the person made one.
//   - `Default` keeps what the session did in the person's own Copilot pick.
//   - The session needs TOOLS. A model that cannot call tools is not used: the newest OLDER model of the SAME family that can is (the rule of TODO-2.5.0 "Fallback rule for every role",
//     roles.ts `olderSameFamily`); past the family, the person's own pick when it can call tools. Every such step is a line the caller says, never silent.
//   - Nothing usable: no model, with the reason; the caller's session fails closed and the one-shot passes run as before.
//   - A model whose tool support the list does not state (`tools: undefined`) cannot be judged and is accepted, like an unreadable roster list in slots.ts.

import { matchModel, olderSameFamily, type ModelInfo } from '../models/roles.js';

export interface SessionCandidate extends ModelInfo {
  /** `LanguageModelChat.capabilities.toolCalling` (true, false, or a maximum tool count; undefined when the editor does not say). */
  tools?: boolean | number | undefined;
}

export interface SessionModelChoice {
  /** The model id to run the session on; undefined when none can use tools. */
  id?: string;
  /** What to say (Activity trace), one line per step taken instead of the wanted one. */
  lines: string[];
}

/** `toolCalling` false or 0 is "no tools"; true, a count, or unstated is usable. */
export const canUseTools = (m: Pick<SessionCandidate, 'tools'>): boolean => !(m.tools === false || m.tools === 0);

const nameOf = (m: ModelInfo): string => m.name ?? m.id;

export function chooseSessionModel(input: {
  /** Review's model pick: a name, or undefined for `Default`. */
  wanted: string | undefined;
  /** The Copilot models the editor lists now (the routed `Auto` entry already removed by the caller). */
  models: readonly SessionCandidate[];
  /** The person's own Copilot pick (modelSelection.ts `selectConcreteModel`), the 2.5.0 behaviour. */
  current: SessionCandidate | undefined;
}): SessionModelChoice {
  const lines: string[] = [];
  const toolModels = input.models.filter(canUseTools);

  /** The newest older model of the same family as `of` that can call tools. */
  const olderWithTools = (of: ModelInfo): SessionCandidate | undefined => {
    for (const id of olderSameFamily(input.models, of.id.length > 0 ? of.id : nameOf(of))) {
      const m = toolModels.find((x) => x.id === id);
      if (m) return m;
    }
    return undefined;
  };

  /** The person's own pick, or its tool-capable same-family fallback; announced when it is not the pick itself. */
  const fromCurrent = (): SessionModelChoice => {
    const cur = input.current;
    if (!cur) return { lines: [...lines, 'review session: no Copilot model is available to run it'] };
    if (canUseTools(cur)) return { id: cur.id, lines };
    const older = olderWithTools(cur);
    if (older) return { id: older.id, lines: [...lines, `review session: ${nameOf(cur)} cannot use tools, so ${nameOf(older)} (the newest older model of its family) is used instead`] };
    return { lines: [...lines, `review session: ${nameOf(cur)} cannot use tools and no older model of its family can, so the session did not run`] };
  };

  const wanted = input.wanted?.trim();
  if (!wanted || wanted.toLowerCase() === 'default') return fromCurrent();

  const hit = matchModel(input.models, wanted);
  if (!hit) {
    lines.push(`review session: your Review model pick ${wanted} is not a model Copilot offers now, so your own Copilot pick is used instead`);
    return fromCurrent();
  }
  if (canUseTools(hit)) return { id: hit.id, lines };
  const older = olderWithTools(hit);
  if (older) return { id: older.id, lines: [`review session: ${nameOf(hit)} cannot use tools, so ${nameOf(older)} (the newest older model of its family) is used for the Review session instead`] };
  lines.push(`review session: ${nameOf(hit)} cannot use tools and no older model of its family can, so your own Copilot pick is used instead`);
  return fromCurrent();
}
