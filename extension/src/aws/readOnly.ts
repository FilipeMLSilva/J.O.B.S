// What J.O.B.S lets a chat run through the person's own AWS CLI, and how it cleans what comes back. Pure; `vscode`-free; no I/O.
//
// J.O.B.S does not port the AWS CLI: it drives the installed `aws` binary (like gh and git), with the person's own profile or SSO sign-in. A chat
// only READS: `checkAwsCommand` is an allow-list, not a deny-list. A command passes only when
//   - it starts with a service and an operation (lower-case words), no global option first;
//   - the operation is a read: describe-*, list-*, get-*, lookup-*, or one of a few named reads (s3 ls, logs filter-log-events, logs tail
//     without --follow);
//   - the operation does not hand out a secret or a credential (get-secret-value, get-login-password, get-session-token, get-password-data...),
//     and does not save a local file (s3api get-object);
//   - no option changes where the request goes or how it is signed (--endpoint-url; --profile and --region: J.O.B.S sets those), prints the
//     signed request (--debug), reads a local file (--cli-input-json, file://, fileb://), decrypts (--with-decryption) or never ends (--follow).
// Anything else is refused with the reason. A change to AWS is not a read: it goes through writeCheck.ts, J.O.B.S Dev's jobs_awsWrite and the
// Planner check, never through here.

/** Services a chat never reaches: the CLI's own configuration and sign-in (they print or change credentials), its history and help (a pager). */
const DENIED_SERVICES = new Set(['configure', 'sso', 'sso-oidc', 'login', 'logout', 'history', 'help']);

const READ_PREFIXES = ['describe-', 'list-', 'get-', 'lookup-'] as const;

/** Reads whose names do not start with a read prefix. */
const READ_EXACT = new Set(['s3 ls', 'logs filter-log-events', 'logs tail']);

/** Operations that hand out a secret, a credential or a signed link, even though they are named like a read. */
const SECRET_OPERATION = /(secret-value|password|credential|token|login|private-key|access-details|presign|download-url)/;

/** Reads that save a local file (the object goes to a path given on the command line). */
const SAVES_A_FILE = new Set(['s3api get-object', 's3api get-object-torrent', 'glacier get-job-output']);

/** Options J.O.B.S sets itself, or that do more than one read. */
const DENIED_OPTIONS = new Set([
  '--profile',
  '--region',
  '--output',
  '--endpoint-url',
  '--no-verify-ssl',
  '--ca-bundle',
  '--debug',
  '--cli-input-json',
  '--cli-input-yaml',
  '--cli-auto-prompt',
  '--with-decryption',
  '--follow',
  '--outfile',
]);

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
export const MAX_AWS_ARGS = 60;
const MAX_ARG_CHARS = 2000;

export type AwsCheck = { ok: true; service: string; operation: string; args: string[] } | { ok: false; reason: string };

/** Is this argument list (everything after `aws`) a read J.O.B.S may run? The reason is one sentence the chat can show. */
export function checkAwsCommand(input: unknown): AwsCheck {
  if (!Array.isArray(input) || input.length < 2) return { ok: false, reason: 'Give the command as a list of words after "aws": the service, the operation, then its options (for example ["ec2", "describe-instances"]).' };
  if (input.length > MAX_AWS_ARGS) return { ok: false, reason: `At most ${MAX_AWS_ARGS} words.` };
  const args: string[] = [];
  for (const a of input) {
    if (typeof a !== 'string') return { ok: false, reason: 'Every word of the command must be text.' };
    if (a.length > MAX_ARG_CHARS) return { ok: false, reason: `A word of the command is longer than ${MAX_ARG_CHARS} characters.` };
    if (CONTROL.test(a)) return { ok: false, reason: 'A word of the command has a control character (a line break or a tab) in it.' };
    args.push(a);
  }
  const [service, operation] = args as [string, string];
  if (!NAME.test(service)) return { ok: false, reason: `The command must start with an AWS service name (like ec2, s3, logs), not "${service.slice(0, 40)}". J.O.B.S sets the profile, region and output itself.` };
  if (!NAME.test(operation)) return { ok: false, reason: `The second word must be the operation (like describe-instances), not "${operation.slice(0, 40)}".` };
  if (DENIED_SERVICES.has(service)) return { ok: false, reason: `"aws ${service}" is the CLI's own setup, sign-in or help, which a chat never runs. The person runs it in a terminal.` };
  const pair = `${service} ${operation}`;
  const isRead = READ_EXACT.has(pair) || (service !== 's3' && READ_PREFIXES.some((p) => operation.startsWith(p)));
  if (!isRead) return { ok: false, reason: `"aws ${pair}" is not a read. J.O.B.S only runs describe-*, list-*, get-* and lookup-* operations (and s3 ls, logs filter-log-events, logs tail). A change to AWS is for the person to run in a terminal.` };
  if (SECRET_OPERATION.test(operation)) return { ok: false, reason: `"aws ${pair}" hands out a secret, a credential or a signed link. J.O.B.S never fetches one into a chat.` };
  if (SAVES_A_FILE.has(pair)) return { ok: false, reason: `"aws ${pair}" saves a file on this machine. J.O.B.S only reads.` };
  for (const a of args.slice(2)) {
    const option = a.startsWith('--') ? a.split('=')[0]! : undefined;
    if (option && DENIED_OPTIONS.has(option)) return { ok: false, reason: `The option ${option} is not allowed: ${optionReason(option)}` };
    if (/(^|=)fileb?:\/\//i.test(a)) return { ok: false, reason: 'A value that reads a local file (file:// or fileb://) is not allowed.' };
  }
  return { ok: true, service, operation, args };
}

function optionReason(option: string): string {
  switch (option) {
    case '--profile':
    case '--region':
      return 'J.O.B.S uses the profile and region of its settings (a region can be given as its own input).';
    case '--output':
      return 'J.O.B.S always reads JSON (use --query to narrow it).';
    case '--follow':
      return 'it never ends.';
    case '--with-decryption':
      return 'it decrypts secret values.';
    case '--debug':
      return 'it prints the signed request.';
    default:
      return 'it changes where the request goes or how it is checked, or reads or writes a local file.';
  }
}

// --- What comes back ---------------------------------------------------------------------------------------------------------------------

/** JSON keys whose value is a secret wherever it appears (a Lambda's environment, a task definition, an STS answer). */
const SENSITIVE_KEY = /(secret|passw(or)?d|token|api[_-]?key|private[_-]?key|credential|session[_-]?key)/i;
/** Keys that look sensitive but only page through a list (nextToken, nextForwardToken, NextContinuationToken...). */
const PAGING_KEY = /^(next[a-z]*|continuation|starting|pagination|upload[a-z]*sequence)token$/i;

/** The output with every secret-looking value replaced by `[redacted]`. Never shows a credential, whatever command produced it. */
export function redactAwsSecrets(text: string): string {
  return text
    .replace(/"([^"\\]{1,120})"(\s*:\s*)"((?:[^"\\]|\\.)*)"/g, (whole, key: string, sep: string, value: string) => (value && SENSITIVE_KEY.test(key) && !PAGING_KEY.test(key) ? `"${key}"${sep}"[redacted]"` : whole))
    .replace(/\b(aws_secret_access_key|aws_session_token|aws_security_token)(\s*[=:]\s*)\S+/gi, '$1$2[redacted]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted private key]')
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[redacted access key id]');
}

// --- Why a command failed ------------------------------------------------------------------------------------------------------------------

export type AwsFailureKind = 'refused' | 'not-installed' | 'sso-expired' | 'no-credentials' | 'no-profile' | 'denied' | 'timeout' | 'too-large' | 'error';

/** What kind of failure the CLI's own error text describes. */
export function classifyAwsError(stderr: string): AwsFailureKind {
  if (/the sso session associated with this profile has expired|token has expired|error loading sso token|error when retrieving token from sso|unauthorizedssotokenerror|sso.{0,40}(expired|invalid)|refresh (failed|token has expired)|expiredtoken|security token included in the request is expired/i.test(stderr)) return 'sso-expired';
  if (/the config profile \(.*\) could not be found/i.test(stderr)) return 'no-profile';
  if (/unable to locate credentials|no credentials|partial credentials found/i.test(stderr)) return 'no-credentials';
  if (/accessdenied|access denied|unauthorizedoperation|not authorized to perform|invalidclienttokenid|signaturedoesnotmatch/i.test(stderr)) return 'denied';
  return 'error';
}

/** The command a person runs to sign in again with SSO. The profile is checked by `validateAwsProfile`, so it is safe on a terminal line. */
export function ssoLoginCommand(profile: string | undefined): string {
  return profile ? `aws sso login --profile ${profile}` : 'aws sso login';
}

/** A profile name J.O.B.S may pass on (letters, digits and . _ - @ +): undefined when it is fine (or empty: the default credentials), else why not. */
export function validateAwsProfile(value: string): string | undefined {
  const v = value.trim();
  if (!v) return undefined;
  return /^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,127}$/.test(v) ? undefined : 'A profile name is letters, digits and . _ - @ +, like dev or my-sso-profile.';
}

/** A region like eu-west-1 or us-gov-west-1: undefined when it is fine (or empty: the profile's own region), else why not. */
export function validateAwsRegion(value: string): string | undefined {
  const v = value.trim();
  if (!v) return undefined;
  return /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/.test(v) ? undefined : 'A region looks like eu-west-1 or us-east-1.';
}
