//

export function latestChecks<T extends { name: string; conclusion: string | null }>(checks: readonly (T & { at?: string })[]): T[] {
  const order = (c: { conclusion: string | null; at?: string }): string => c.at || (c.conclusion === null ? '\uffff' : '');
  const live = (c: { conclusion: string | null }): number => (c.conclusion === 'cancelled' ? 0 : 1);
  const newer = (a: T & { at?: string }, b: T & { at?: string }): boolean => order(a) > order(b) || (order(a) === order(b) && live(a) > live(b));
  const best = new Map<string, T & { at?: string }>();
  for (const c of checks) {
    const prev = best.get(c.name);
    if (!prev || newer(c, prev)) best.set(c.name, c);
  }
  return [...best.values()].map(({ at: _at, ...rest }) => rest as unknown as T);
}
