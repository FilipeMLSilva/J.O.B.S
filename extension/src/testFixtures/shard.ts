// A test file whose cases build real repositories takes minutes, because the cases of one file run one after the other. Such a file takes its `test` from here:
// `x.test.ts` runs the first of `parts` shares of its cases, and `x.part2.test.ts` ... `x.partN.test.ts` (one line: `import './x.test.js'`) run the others, side by
// side. A new case needs nothing but `test(...)`. shard.test.ts checks that no share is missing.
import { test as nodeTest } from 'node:test';

/** The share this process runs, from the test file it was started with: 1 for the file itself. */
export const partOf = (file: string): number => Number(/\.part(\d+)\.test\.ts$/.exec(file)?.[1] ?? 1);

export function sharded(parts: number, part = partOf(process.argv[1] ?? '')): typeof nodeTest {
  let seen = 0;
  return ((...args: Parameters<typeof nodeTest>) => ((seen++ % parts) + 1 === part ? nodeTest(...args) : undefined)) as typeof nodeTest;
}
