// Jira's native comment reactions (thumbs up / thumbs down), for the PO's "acknowledge". Data Center has them since 8.18, but ONLY as
// INTERNAL endpoints, "AS-IS, not supported" (Atlassian KB "How to get information about Jira comment reactions"). What the KB documents:
//   GET  /rest/internal/2/reactions/emojis            lists the emoji
//   POST /rest/internal/2/reactions/view   {"commentIds":[...]}   reads the reactions of comments
//   thumbs up `1f44d`, thumbs down `1f44e`
// What it does NOT document, and what no instance reachable from the lab could confirm: the ADD call. Users report POST and DELETE on
// `/rest/internal/2/reactions`; the path and the body below are a BEST GUESS from that, NOT VERIFIED LIVE. The first field use must watch the
// request the browser sends when a thumb is clicked by hand (dev tools, Network) and correct `REACTION_ADD_BEST_GUESS`: that is the one place to edit.
// Leaf module: no imports.

export const REACTION_EMOJIS_PATH = '/rest/internal/2/reactions/emojis';

export const REACTION_EMOJI: Readonly<Record<'up' | 'down', string>> = { up: '1f44d', down: '1f44e' };

/** BEST GUESS, UNVERIFIED: the request that adds a reaction. A field fix is a change to this one constant. */
export const REACTION_ADD_BEST_GUESS: { readonly method: 'POST'; readonly path: string; readonly body: (commentId: string, emoji: string) => unknown } = {
  method: 'POST',
  path: '/rest/internal/2/reactions',
  body: (commentId, emoji) => ({ commentId, emoji }),
};

/** Every emoji id the emojis answer lists, whatever its shape (a list of strings, or of objects with an id / emoji / hex / unicode / name). Lower-case. */
export function emojiIdsOf(answer: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > 4 || v === null || v === undefined) return;
    if (typeof v === 'string') out.add(v.trim().toLowerCase().replace(/^u\+/, ''));
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1);
    else if (typeof v === 'object') for (const x of Object.values(v as Record<string, unknown>)) walk(x, depth + 1);
  };
  walk(answer, 0);
  return [...out];
}
