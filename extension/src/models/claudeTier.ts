// "Set the model to the highest-performing one in the Claude family. If it's Sonnet, warn the user with a banner at the top to
// upgrade to advanced models if possible; otherwise Sonnet 5.5 is the best they get." Every J.O.B.S agent file prefers Claude Opus, then Claude
// Sonnet (`model:` in agents/*.agent.md). VS Code never runs a sub-agent on a model that costs more than the chat's own, so the best Claude model
// the person's Copilot plan lists decides what J.O.B.S works with. This reads it from the live Copilot list. `vscode`-free.

import { parseModel, type ModelInfo } from './roles.js';

/** The best Claude family the list offers: `opus`, `sonnet`, `lower` (only an older or smaller one, like Haiku), or `none` (no Claude listed, or no list). */
export type ClaudeTier = 'opus' | 'sonnet' | 'lower' | 'none';

export interface ClaudeTierInfo {
  tier: ClaudeTier;
  /** The best Claude model, as the person reads it ("Claude Sonnet 5.5"). */
  best?: string;
  /** The Claude models listed, sorted: a dismissal holds while this stays the same. */
  signature: string;
}

export const SONNET_BANNER = 'Your Copilot plan offers Sonnet at best. J.O.B.S works best with Claude Opus: ask for advanced models if you can.';

const isClaude = (m: ModelInfo): boolean => /claude/i.test(`${m.id} ${m.family ?? ''} ${m.name ?? ''}`);

const cmp = (a: readonly number[], b: readonly number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
};

export function claudeTier(models: readonly ModelInfo[]): ClaudeTierInfo {
  const claude = models.filter(isClaude);
  const signature = [...new Set(claude.map((m) => m.id))].sort().join(',');
  const of = (family: string): ModelInfo | undefined =>
    claude
      .map((m) => ({ m, p: parseModel(m) }))
      .filter((x) => x.p?.family === family)
      .sort((a, b) => cmp(b.p!.version, a.p!.version))[0]?.m;
  const opus = of('opus');
  if (opus) return { tier: 'opus', best: opus.name ?? opus.id, signature };
  const sonnet = of('sonnet');
  if (sonnet) return { tier: 'sonnet', best: sonnet.name ?? sonnet.id, signature };
  return claude.length ? { tier: 'lower', best: claude[0]!.name ?? claude[0]!.id, signature } : { tier: 'none', signature };
}

/** The banner text, or undefined: shown only when Sonnet is the best Claude model, and not after the person dismissed it for this same list. */
export function modelBanner(info: ClaudeTierInfo | undefined, dismissed: string | undefined): string | undefined {
  if (!info || info.tier !== 'sonnet') return undefined;
  return dismissed === info.signature ? undefined : SONNET_BANNER;
}
