// The `gh` command asks the same GitHub as J.O.B.S itself does, with the same account, so it takes its turn in the same line. `vscode`-free.
import { RateLimitError } from '../inbox/feedTypes.js';
import type { CommandOutcome } from '../resilience/commandPolicy.js';
import { inBackground, type Ask, type Pace } from './pace.js';
import { pace } from './shared.js';

const LIMITED = /rate limit|abuse detection|secondary rate|HTTP 429/i;
/** These ask GitHub nothing. */
const LOCAL = new Set(['auth', 'config', 'version', '--version', 'help', '--help', 'extension', 'completion', 'alias']);

export function ghAsk(args: readonly string[], env: Readonly<Record<string, string | undefined>> = process.env): Ask | undefined {
  if (!args.length || LOCAL.has(args[0]!)) return undefined;
  const at = args.findIndex((a) => a === '--hostname');
  const named = at >= 0 ? args[at + 1] : args.find((a) => a.startsWith('--hostname='))?.slice('--hostname='.length);
  const repo = args.find((a, i) => i > 0 && (args[i - 1] === '-R' || args[i - 1] === '--repo'))?.split('/');
  const host = named ?? (repo?.length === 3 ? repo[0] : undefined) ?? env['GH_HOST']?.trim() ?? '';
  const resource = args[0] === 'api' ? (args[1] === 'graphql' ? 'graphql' : /^\/?search\//.test(args[1] ?? '') ? 'search' : 'core') : args[0] === 'search' ? 'search' : 'graphql';
  return { service: 'github', host: (host || 'github.com').replace(/^api\./, ''), resource };
}

/** One try of a `gh` command in its turn. In the background, one that may be repeated is asked again after a limit; the others answer with what gh said. */
export async function ghTurn(args: readonly string[], repeatable: boolean, run: () => Promise<CommandOutcome>, p: Pace = pace()): Promise<CommandOutcome> {
  const ask = ghAsk(args);
  if (!ask) return run();
  if (!repeatable) ask.write = true;
  for (;;) {
    let done: Awaited<ReturnType<Pace['enter']>>;
    try {
      done = await p.enter(ask);
    } catch (err) {
      if (err instanceof RateLimitError) return { code: 1, stdout: '', stderr: err.message.replace('HTTP 429:', 'HTTP 429 (rate limit):') };
      throw err;
    }
    let out: CommandOutcome | undefined;
    try {
      out = await run();
    } finally {
      done(out && (out.code !== 0 && LIMITED.test(out.stderr) ? { limited: true } : {}));
    }
    if (out.code === 0 || !LIMITED.test(out.stderr) || !repeatable || !inBackground()) return out;
  }
}
