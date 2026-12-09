// Bounded parallel map that KEEPS THE ORDER of the input. Used wherever many independent reads would otherwise run one
// after another (a PR listing over ~20 repos took minutes) or all at once (a burst of `gh` processes or sockets).

/** Concurrent reads allowed at once across a PR listing (the field's cap of 8). */
export const LISTING_CONCURRENCY = 8;

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(Math.floor(limit) || 1, items.length)) }, worker));
  return out;
}
