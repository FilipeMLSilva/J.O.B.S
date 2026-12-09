// The one file in J.O.B.S allowed the `fetch` global, and it can reach this machine only. The no-network lint (jobs-lint) names it
// (LOCAL_HTTP_FILE). Used to ask "does anything answer on this local address?" for a dev server, a container's health or a recipe's `wait`.

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0']);

/** True only for an http(s) URL whose host is exactly a loopback name or address, with no credentials. Parsed with `URL`, never matched on the raw text. */
export function isLoopbackUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
}

/** Did a request to this local address get any answer (`ok` decides which statuses count; default: any)? False, without a request, when the address is not this machine. Redirects are never followed. */
export async function answersLocally(url: string, timeoutMs: number, ok: (status: number) => boolean = () => true): Promise<boolean> {
  if (!isLoopbackUrl(url)) return false;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
    return ok(r.status);
  } catch {
    return false;
  }
}
