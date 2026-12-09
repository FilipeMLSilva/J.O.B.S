// A loopback HTTP stand-in for the GitHub Enterprise API, for the sandbox.
//
// J.O.B.S's own GitHub client talks HTTPS to the configured host. In the sandbox there is no such host, so the runner starts this relay
// on 127.0.0.1 and points the client at it (JOBS_GITHUB_API_URL). The relay does not know GitHub: for every request it runs the SAME
// `gh` stand-in the scenarios already use (`bin/gh.mjs api ...`, with the scenario's env), so the worlds, ETags, 304s, frames, failure
// injection and the command journal stay exactly as they were. It only translates `gh api --include` output into an HTTP answer.
//   GET  /api/v3/<path>   ->  gh api --include --hostname <HOST> [-H If-None-Match: ..] <path>
//   POST /api/graphql     ->  gh api graphql --hostname <HOST> -f query=<q> -F owner=.. -F name=.. -F after=..
// A request without `Authorization: Bearer <token>` is a 401, as on a real host, so the credential chain is exercised too.
import * as http from 'node:http';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOST = 'ghe.example.test';
const GH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'gh.mjs');

function runGh(args, env) {
  return new Promise((resolve) => {
    execFile(process.execPath, [GH, ...args], { env, maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 120_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** `gh api --include` output as { status, headers, body }, or undefined when it holds no status line. */
export function parseInclude(stdout) {
  const m = /^HTTP\/[\d.]+ (\d{3})/.exec(stdout);
  if (!m) return undefined;
  const split = /\r?\n\r?\n/.exec(stdout);
  const head = split ? stdout.slice(0, split.index) : stdout;
  const body = split ? stdout.slice(split.index + split[0].length) : '';
  const headers = {};
  for (const line of head.split(/\r?\n/).slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { status: Number(m[1]), headers, body };
}

function send(res, status, headers, body) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(status === 304 ? undefined : body);
}

/** What a failed `gh` process (no HTTP answer on stdout) looks like from the network. */
function failureAnswer(stderr) {
  const m = /HTTP (\d{3})/.exec(stderr);
  const status = m ? Number(m[1]) : 502;
  return { status, body: JSON.stringify({ message: stderr.trim().split('\n')[0] || 'sandbox host error' }) };
}

export async function startGhRelay(env) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const auth = String(req.headers.authorization ?? '');
        if (!/^Bearer \S+/.test(auth)) return send(res, 401, {}, JSON.stringify({ message: 'Requires authentication' }));
        const url = new URL(req.url, 'http://relay');
        if (req.method === 'POST' && url.pathname === '/api/graphql') {
          const { query, variables } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const args = ['api', 'graphql', '--hostname', HOST, '-f', `query=${query}`];
          for (const [k, v] of Object.entries(variables ?? {})) if (v !== null && v !== undefined) args.push('-F', `${k}=${v}`);
          const r = await runGh(args, env);
          if (r.code !== 0) {
            const f = failureAnswer(r.stderr);
            return send(res, f.status, {}, f.body);
          }
          return send(res, 200, {}, r.stdout);
        }
        if (req.method === 'GET' && url.pathname.startsWith('/api/v3/')) {
          const args = ['api', '--include', '--hostname', HOST];
          if (req.headers['if-none-match']) args.push('-H', `If-None-Match: ${req.headers['if-none-match']}`);
          if (req.headers['if-modified-since']) args.push('-H', `If-Modified-Since: ${req.headers['if-modified-since']}`);
          args.push(url.pathname.slice('/api/v3/'.length) + url.search);
          const r = await runGh(args, env);
          const parsed = parseInclude(r.stdout);
          if (!parsed) {
            const f = failureAnswer(r.stderr);
            return send(res, f.status, {}, f.body);
          }
          const keep = {};
          for (const [k, v] of Object.entries(parsed.headers)) if (['etag', 'last-modified', 'x-poll-interval', 'retry-after', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'content-type'].includes(k)) keep[k] = v;
          return send(res, parsed.status, keep, parsed.body);
        }
        send(res, 404, {}, JSON.stringify({ message: 'Not Found' }));
      } catch (err) {
        send(res, 500, {}, JSON.stringify({ message: String(err?.message ?? err) }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => (server.closeAllConnections?.(), server.close(() => resolve()))) };
}
