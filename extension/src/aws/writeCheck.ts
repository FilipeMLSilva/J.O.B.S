//   - never --endpoint-url, --debug, --profile or --region (J.O.B.S sets those), never a TLS bypass;
//   - a local file (file://, fileb://, an s3 cp/mv/sync path, --body, --outfile, an output file) only inside the open workspace folders or the
//     worktree, with no `..` or symlink escape. Relative paths are made absolute against the first root, and the CLI runs in that root, so it
//     reads and writes what was checked.
// Then the live check (devagent/liveCheck.ts: the Planner in development) checks the change, and the person decides when it asks.

import path from 'node:path';
import { checkAwsCommand, MAX_AWS_ARGS } from './readOnly.js';

export type AwsWriteCheck = { ok: true; service: string; operation: string; args: string[] } | { ok: false; reason: string; read?: boolean };

export interface AwsWriteRoots {
  /** The open workspace folders and the worktree: absolute paths. */
  roots: readonly string[];
  /** The real path of an existing file or folder (symlinks followed); throws when it does not exist. Absent: the check is lexical only. */
  realpath?: (p: string) => string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_ARG_CHARS = 8000;

const CLI_OWN = new Set(['configure', 'sso', 'sso-oidc', 'login', 'logout', 'history', 'help']);
/** Who may do what, the organisation, the account, and temporary credentials: never from a chat. */
const DENIED_SERVICES = new Set(['iam', 'organizations', 'account', 'sts', 'identitystore', 'sso-admin']);
/** Operations that create or hand out a credential, a key or a secret. */
const SECRET_OPERATION = /(secret|password|credential|token|login|private-key|access-key|key-pair|signing-certificate|decrypt|data-key|presign|download-url|access-details|initiate-auth|auth-challenge)/;
const DENIED_OPTIONS = new Set(['--profile', '--region', '--output', '--endpoint-url', '--no-verify-ssl', '--ca-bundle', '--debug', '--cli-auto-prompt', '--with-decryption']);
/** Options whose value is a local path (without file://). */
const PATH_OPTIONS = new Set(['--body', '--outfile', '--template-file', '--output-template-file']);
/** Operations with a positional local file they write. */
const OUTFILE_LAST = new Set(['lambda invoke', 's3api get-object', 's3api get-object-torrent', 'glacier get-job-output']);
/** s3 transfer commands: their two positional words are paths, local or s3://. */
const S3_TRANSFER = new Set(['cp', 'mv', 'sync']);
/** s3 options that take no value (every other option takes the next word). */
const S3_FLAGS = new Set(['--recursive', '--dryrun', '--quiet', '--no-progress', '--only-show-errors', '--follow-symlinks', '--no-follow-symlinks', '--no-guess-mime-type', '--delete', '--exact-timestamps', '--size-only', '--force-glacier-transfer', '--ignore-glacier-warnings', '--no-overwrite', '--metadata-directive', '--copy-props']);

/** `p` is `root` or inside it (both absolute and normalised). */
function inside(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The real path of `p`: of its nearest existing ancestor, with the rest appended (a file about to be written does not exist yet). */
function realOf(p: string, realpath: (p: string) => string): string {
  let head = p;
  const tail: string[] = [];
  for (;;) {
    try {
      return path.join(realpath(head), ...tail.reverse());
    } catch {
      const up = path.dirname(head);
      if (up === head) return p;
      tail.push(path.basename(head));
      head = up;
    }
  }
}

/** The local path made absolute, when it is inside a root; else why not. */
function localPath(raw: string, where: AwsWriteRoots): { path: string } | { reason: string } {
  if (!raw || raw === '-') return { reason: 'A local stream ("-") is not allowed: give a file inside the workspace.' };
  if (raw.startsWith('~')) return { reason: `The local path ${raw.slice(0, 80)} starts with ~: give a path inside the open workspace or the worktree.` };
  if (raw.split(/[\\/]/).includes('..')) return { reason: `The local path ${raw.slice(0, 80)} climbs out with "..": give a path inside the open workspace or the worktree.` };
  const roots = where.roots.filter((r) => path.isAbsolute(r)).map((r) => path.resolve(r));
  if (!roots.length) return { reason: 'No workspace folder is open, so no local file may be read or written.' };
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(roots[0]!, raw);
  if (!roots.some((r) => inside(abs, r))) return { reason: `The local path ${raw.slice(0, 80)} is outside the open workspace folders and the worktree.` };
  if (where.realpath) {
    const real = realOf(abs, where.realpath);
    const realRoots = roots.map((r) => realOf(r, where.realpath!));
    if (!realRoots.some((r) => inside(real, r))) return { reason: `The local path ${raw.slice(0, 80)} leads outside the workspace through a link.` };
  }
  return { path: abs };
}

/** Is this argument list (everything after `aws`) a change Dev may propose? The reason is one sentence the chat can show. */
export function checkAwsWrite(input: unknown, where: AwsWriteRoots): AwsWriteCheck {
  if (!Array.isArray(input) || input.length < 2) return { ok: false, reason: 'Give the command as a list of words after "aws": the service, the operation, then its options.' };
  if (input.length > MAX_AWS_ARGS) return { ok: false, reason: `At most ${MAX_AWS_ARGS} words.` };
  const args: string[] = [];
  for (const a of input) {
    if (typeof a !== 'string') return { ok: false, reason: 'Every word of the command must be text.' };
    if (a.length > MAX_ARG_CHARS) return { ok: false, reason: `A word of the command is longer than ${MAX_ARG_CHARS} characters.` };
    if (CONTROL.test(a)) return { ok: false, reason: 'A word of the command has a control character (a line break or a tab) in it.' };
    args.push(a);
  }
  const [service, operation] = args as [string, string];
  if (!NAME.test(service) || !NAME.test(operation)) return { ok: false, reason: 'The command must start with an AWS service and an operation (like "lambda update-function-configuration"). J.O.B.S sets the profile, region and output itself.' };
  if (checkAwsCommand(args).ok) return { ok: false, read: true, reason: `"aws ${service} ${operation}" is a read: use jobs_awsRun for it.` };
  if (CLI_OWN.has(service)) return { ok: false, reason: `"aws ${service}" is the CLI's own setup or sign-in, which a chat never runs. The person runs it in a terminal.` };
  if (DENIED_SERVICES.has(service)) return { ok: false, reason: `"aws ${service}" (identities, permissions, the organisation, the account or credentials) is never changed from a chat. The person does it.` };
  if (SECRET_OPERATION.test(operation)) return { ok: false, reason: `"aws ${service} ${operation}" creates or hands out a credential, a key or a secret. J.O.B.S never does that from a chat.` };
  const pair = `${service} ${operation}`;
  const out = [service, operation];
  const positional: number[] = [];
  for (let i = 2; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const option = eq > 0 ? a.slice(0, eq) : a;
      if (DENIED_OPTIONS.has(option)) return { ok: false, reason: `The option ${option} is not allowed: J.O.B.S sets the profile, region and output, and never changes where a request goes or how it is checked.` };
      // ssm put-parameter --type SecureString: a secret value on the command line.
      if (option === '--type' && /securestring/i.test((eq > 0 ? a.slice(eq + 1) : args[i + 1]) ?? '')) return { ok: false, reason: 'A SecureString parameter is a secret: J.O.B.S never writes one from a chat.' };
      if (PATH_OPTIONS.has(option)) {
        const raw = eq > 0 ? a.slice(eq + 1) : args[i + 1];
        if (raw === undefined) return { ok: false, reason: `${option} needs a local path.` };
        const lp = localPath(raw.replace(/^fileb?:\/\//i, ''), where);
        if ('reason' in lp) return { ok: false, reason: lp.reason };
        if (eq > 0) out.push(`${option}=${lp.path}`);
        else {
          out.push(option, lp.path);
          i++;
        }
        continue;
      }
      if (eq > 0) {
        const value = a.slice(eq + 1);
        const f = fileValue(value, where);
        if (f && 'reason' in f) return { ok: false, reason: f.reason };
        out.push(f ? `${option}=${f.value}` : a);
        continue;
      }
      out.push(a);
      // An s3 transfer option takes the next word as its value unless it is a flag.
      if (service === 's3' && !S3_FLAGS.has(option) && i + 1 < args.length && !args[i + 1]!.startsWith('--')) {
        const f = fileValue(args[i + 1]!, where);
        if (f && 'reason' in f) return { ok: false, reason: f.reason };
        out.push(f ? f.value : args[i + 1]!);
        i++;
      }
      continue;
    }
    const f = fileValue(a, where);
    if (f && 'reason' in f) return { ok: false, reason: f.reason };
    out.push(f ? f.value : a);
    if (!f) positional.push(out.length - 1);
  }
  if (service === 's3' && S3_TRANSFER.has(operation)) {
    if (positional.length !== 2) return { ok: false, reason: `"aws s3 ${operation}" takes a source and a destination.` };
    for (const at of positional) {
      const raw = out[at]!;
      if (/^s3:\/\//i.test(raw) || /^arn:aws[a-z-]*:s3/i.test(raw)) continue;
      const lp = localPath(raw, where);
      if ('reason' in lp) return { ok: false, reason: lp.reason };
      out[at] = lp.path;
    }
  }
  // Which bare word is the output file cannot be told from option values without the CLI's model, so every bare word of such an operation must
  // be a path inside the workspace (the CLI runs in the first root, so a plain relative word lands there). Nothing is rewritten.
  if (OUTFILE_LAST.has(pair)) {
    for (const at of positional) {
      const lp = localPath(out[at]!, where);
      if ('reason' in lp) return { ok: false, reason: lp.reason };
    }
  }
  return { ok: true, service, operation, args: out };
}

/** A file:// or fileb:// value, checked and made absolute; undefined when the value is not a file reference. */
function fileValue(value: string, where: AwsWriteRoots): { value: string } | { reason: string } | undefined {
  const m = /^(fileb?):\/\/(.*)$/i.exec(value);
  if (!m) return undefined;
  const lp = localPath(m[2]!, where);
  return 'reason' in lp ? lp : { value: `${m[1]!.toLowerCase()}://${lp.path}` };
}
