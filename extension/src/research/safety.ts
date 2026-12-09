// (R4) for the archive and docs sources (and the gather step): the safety pass every block goes through before it can reach a
// prompt. Pure, no `vscode`. The Jira source has its own copy of the same steps (jiraContext.ts); both use the same two scanners
// (`record/masking.ts`, `injection.ts`), so what counts as a secret or an injection marker is decided in one place each.

import { containsProbableSecret, maskSecrets } from '../record/masking.js';
import { detectInjection } from './injection.js';
import type { ResearchBlock, ResearchFlag } from './sources.js';

export function addFlag(flags: ResearchFlag[], f: ResearchFlag): void {
  if (!flags.includes(f)) flags.push(f);
}

/** Secret scan (mask, flag `secret-redacted`), then injection scan (keep, flag `injection-suspect`). Does not cut. */
export function safetyPass(text: string): { text: string; flags: ResearchFlag[] } {
  const flags: ResearchFlag[] = [];
  let out = text;
  if (containsProbableSecret(out)) {
    out = maskSecrets(out);
    flags.push('secret-redacted');
  }
  if (detectInjection(out).length > 0) flags.push('injection-suspect');
  return { text: out, flags };
}

/** A name (title, ref) is masked too, but never injection-flagged: a name is not a prompt. */
export function safeLabel(s: string): { text: string; redacted: boolean } {
  return containsProbableSecret(s) ? { text: maskSecrets(s), redacted: true } : { text: s, redacted: false };
}

export function cutText(text: string, max: number): { text: string; truncated: boolean } {
  if (max <= 0) return { text: '', truncated: text.length > 0 };
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, Math.max(0, max - 1))}…`, truncated: true };
}

/** Keeps the summed `text` length of `blocks` within `maxChars`, in order; a block that is cut, or dropped for room, is named by `truncated`. */
export function capTotal(blocks: ResearchBlock[], maxChars: number): ResearchBlock[] {
  const out: ResearchBlock[] = [];
  let left = Math.max(0, maxChars);
  let dropped = false;
  for (const b of blocks) {
    if (b.text.length === 0) {
      out.push(b);
      continue;
    }
    if (left <= 0) {
      dropped = true;
      continue;
    }
    const c = cutText(b.text, left);
    left -= c.text.length;
    out.push(c.truncated ? { ...b, text: c.text, flags: b.flags.includes('truncated') ? b.flags : [...b.flags, 'truncated'] } : b);
  }
  if (dropped && out.length > 0) {
    const last = out[out.length - 1]!;
    if (!last.flags.includes('truncated')) out[out.length - 1] = { ...last, flags: [...last.flags, 'truncated'] };
  }
  return out;
}

/** Reports a failure once per episode: the first failure is reported, later ones are silent until a success ends the episode. */
export class EpisodeOnce {
  private open = false;
  constructor(private readonly sink: (what: string) => void) {}
  failed(what: string): void {
    if (this.open) return;
    this.open = true;
    try {
      this.sink(what);
    } catch {
      // a broken sink never breaks research
    }
  }
  ok(): void {
    this.open = false;
  }
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
