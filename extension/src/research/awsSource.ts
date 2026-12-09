// The `aws` research source (Dev and Review profiles): the AWS resources the ticket NAMES, read through the person's own AWS CLI, so the
// planner and the code writer see the live configuration and the last day's errors. READ-ONLY: every read is one `checkAwsCommand` accepts
// (aws/readOnly.ts; the allow-list is never widened here). The process lives in aws/ and comes in as a port (`aws`), like `uncommitted`.
//
//   - nothing is called unless the ticket's title or description names an ARN or a CloudWatch log group (`awsRefs`, pure, at most 5);
//   - AWS off in the settings (`aws()` undefined): [] and nothing said;
//   - not installed, no credentials or an expired SSO sign-in: [] and ONE trace line ("run aws sso login ..."), never a prompt;
//   - a ref of a service research does not read is skipped with a trace line;
//   - with several environments (`jobs.aws.profiles`), each environment's account is learnt from whoAmI and an ARN is read in the
//     environment of its account; a log group, or an ARN of an account no environment has, is read in the default one.
// Every block goes through the safety pass (secret mask, injection flag) and the caps. Never throws. No `vscode` import.

import type { AwsIdentity, AwsOutcome } from '../aws/cli.js';
import { ssoLoginCommand, validateAwsRegion } from '../aws/readOnly.js';
import { addFlag, capTotal, cutText, EpisodeOnce, errorText, safeLabel, safetyPass } from './safety.js';
import type { ResearchBlock, ResearchBudget, ResearchFlag, ResearchSource, ResearchTicket } from './sources.js';

/** What the source uses of `AwsCli` (aws/cli.ts). */
export interface AwsLike {
  readonly profile?: string | undefined;
  readonly region?: string | undefined;
  /** The run's optional `env` names an environment of `jobs.aws.profiles` (none: the default one). */
  run(args: readonly string[], opts: { region?: string; env?: string }): Promise<AwsOutcome>;
  whoAmI(): Promise<AwsIdentity>;
  /** The configured environments, and who each is signed in as. Absent (or one): everything is read in the default one. */
  readonly envs?: readonly { name: string; profile?: string | undefined; region?: string | undefined }[];
  readonly defaultEnv?: string | undefined;
  whoAmIEnv?(name: string): Promise<AwsIdentity>;
}

export interface AwsSourceDeps {
  /** The CLI while `jobs.aws.enabled` is on; undefined while it is off. */
  aws: () => AwsLike | undefined;
  report: (what: string) => void;
  trace?: (line: string) => void;
  now?: () => number;
  /** Refs read at most. Default 5. */
  maxRefs?: number;
  /** Characters kept of one block. Default 1_200. */
  maxBlockChars?: number;
}

// ------------------------------------------------------------------------------------------------------------------ refs (pure)

export type AwsRef =
  | { kind: 'arn'; arn: string; partition: string; service: string; region?: string; account?: string; resource: string }
  | { kind: 'log-group'; name: string; region?: string };

const ARN_RE = /\barn:(aws|aws-cn|aws-us-gov):([a-z0-9-]+):([a-z0-9-]*):(\d{12}|aws)?:([A-Za-z0-9_\-/:.+=@,*$#]+)/g;
/** `/aws/<service>/<name>...` (two segments at least) or `/ecs/<name>...`, not inside a URL or a longer path. */
const LOG_PATH_RE = /(?<![\w./:-])(\/aws\/[A-Za-z0-9_\-.#]+\/[A-Za-z0-9_\-./#]+|\/ecs\/[A-Za-z0-9_\-./#]+)/g;
/** "log group /my-app/prod", "log-group: my/app": a path named as a log group (not the `:log-group:` inside an ARN). */
const NAMED_GROUP_RE = /(?<![:\w-])log[- ]group(?:\s+name)?\s*[:=]?\s*[`'"]?(\/?[A-Za-z0-9_\-.#]+\/[A-Za-z0-9_\-./#]+)/gi;
const FILE_LIKE = /\.(ts|js|mjs|json|ya?ml|md|py|java|tf|txt|sh|xml|html?)$/i;

const trimEnd = (s: string): string => s.replace(/[.,;:)\]'"`>]+$/, '');

function logGroupName(raw: string): string | undefined {
  const name = trimEnd(raw).replace(/:\*$/, '');
  if (name.length < 3 || name.length > 512 || FILE_LIKE.test(name) || !name.includes('/')) return undefined;
  return name;
}

/** The ARNs and CloudWatch log groups the text names, in order, without repeats; at most `max`. Conservative: a bare word is never a ref. */
export function awsRefs(text: string, max = 5): AwsRef[] {
  const found: { at: number; ref: AwsRef; key: string }[] = [];
  for (const m of text.matchAll(ARN_RE)) {
    const [, partition, service, region, account, rawResource] = m as unknown as [string, string, string, string, string | undefined, string];
    const resource = trimEnd(rawResource);
    if (!resource) continue;
    const r = region && !validateAwsRegion(region) ? region : undefined;
    if (service === 'logs' && resource.startsWith('log-group:')) {
      const name = logGroupName(resource.slice('log-group:'.length).split(':log-stream:')[0]!);
      if (name) found.push({ at: m.index ?? 0, key: `log:${name}`, ref: { kind: 'log-group', name, ...(r ? { region: r } : {}) } });
      continue;
    }
    const arn = `arn:${partition}:${service}:${region}:${account ?? ''}:${resource}`;
    found.push({ at: m.index ?? 0, key: arn, ref: { kind: 'arn', arn, partition, service, ...(r ? { region: r } : {}), ...(account ? { account } : {}), resource } });
  }
  for (const re of [LOG_PATH_RE, NAMED_GROUP_RE]) {
    for (const m of text.matchAll(re)) {
      const name = logGroupName(m[1]!);
      if (name) found.push({ at: m.index ?? 0, key: `log:${name}`, ref: { kind: 'log-group', name } });
    }
  }
  const seen = new Set<string>();
  const out: AwsRef[] = [];
  for (const f of found.sort((a, b) => a.at - b.at)) {
    if (seen.has(f.key)) continue;
    seen.add(f.key);
    out.push(f.ref);
    if (out.length >= max) break;
  }
  return out;
}

export interface AwsRead {
  /** "lambda my-fn": the block's title without the region. */
  label: string;
  args: string[];
  region?: string;
  /** What the block shows of the answer. */
  shape: 'lambda' | 'ecs' | 'dynamodb' | 'sns' | 'stepfunctions' | 'sqs' | 'logs';
}

export const LOG_WINDOW_MS = 24 * 60 * 60 * 1000;
export const LOG_FILTER = '?ERROR ?Error ?error ?Exception ?exception ?FATAL ?Fatal ?Traceback';
export const LOG_MAX_EVENTS = 15;

const SAFE_NAME = /^[A-Za-z0-9_\-.:/+=@,#]{1,512}$/;

/** The one read for a ref, or undefined (with why) when research does not read it. Pure. */
export function planAwsRead(ref: AwsRef, now: number): AwsRead | { skip: string } {
  const at = ref.region ? { region: ref.region } : {};
  if (ref.kind === 'log-group') {
    if (!SAFE_NAME.test(ref.name)) return { skip: `log group ${ref.name.slice(0, 60)}: not a log group name` };
    return { label: `logs ${ref.name}`, shape: 'logs', ...at, args: ['logs', 'filter-log-events', '--log-group-name', ref.name, '--start-time', String(Math.max(0, now - LOG_WINDOW_MS)), '--filter-pattern', LOG_FILTER, '--max-items', String(LOG_MAX_EVENTS)] };
  }
  const { service, resource, arn } = ref;
  if (!SAFE_NAME.test(resource)) return { skip: `${service} ${resource.slice(0, 60)}: not a resource name` };
  switch (service) {
    case 'lambda': {
      const m = /^function:([A-Za-z0-9_-]+)/.exec(resource);
      if (!m) return { skip: `lambda ${resource.slice(0, 60)}: not a function` };
      return { label: `lambda ${m[1]}`, shape: 'lambda', ...at, args: ['lambda', 'get-function-configuration', '--function-name', arn] };
    }
    case 'ecs': {
      const m = /^service\/(?:([A-Za-z0-9_-]+)\/)?([A-Za-z0-9_-]+)$/.exec(resource);
      if (!m) return { skip: `ecs ${resource.slice(0, 60)}: research reads services only` };
      return { label: `ecs ${m[1] ? `${m[1]}/` : ''}${m[2]}`, shape: 'ecs', ...at, args: ['ecs', 'describe-services', ...(m[1] ? ['--cluster', m[1]] : []), '--services', m[2]!] };
    }
    case 'dynamodb': {
      const m = /^table\/([A-Za-z0-9_.-]+)/.exec(resource);
      if (!m) return { skip: `dynamodb ${resource.slice(0, 60)}: not a table` };
      return { label: `dynamodb ${m[1]}`, shape: 'dynamodb', ...at, args: ['dynamodb', 'describe-table', '--table-name', m[1]!] };
    }
    case 'sns': {
      const topic = resource.split(':')[0]!;
      if (!/^[A-Za-z0-9_.-]+$/.test(topic) || !ref.region || !ref.account) return { skip: `sns ${resource.slice(0, 60)}: not a topic` };
      return { label: `sns ${topic}`, shape: 'sns', ...at, args: ['sns', 'get-topic-attributes', '--topic-arn', `arn:${ref.partition}:sns:${ref.region}:${ref.account}:${topic}`] };
    }
    case 'states': {
      const m = /^(?:stateMachine|execution|express):([A-Za-z0-9_-]+)/.exec(resource);
      if (!m || !ref.region || !ref.account) return { skip: `stepfunctions ${resource.slice(0, 60)}: not a state machine` };
      return { label: `stepfunctions ${m[1]}`, shape: 'stepfunctions', ...at, args: ['stepfunctions', 'describe-state-machine', '--state-machine-arn', `arn:${ref.partition}:states:${ref.region}:${ref.account}:stateMachine:${m[1]}`] };
    }
    case 'sqs': {
      // The queue address follows from the ARN, so one read (get-queue-attributes, on the allow-list) is enough.
      if (!/^[A-Za-z0-9_-]+(\.fifo)?$/.test(resource) || !ref.region || !ref.account) return { skip: `sqs ${resource.slice(0, 60)}: not a queue` };
      const host = `sqs.${ref.region}.amazonaws.com${ref.partition === 'aws-cn' ? '.cn' : ''}`;
      return {
        label: `sqs ${resource}`,
        shape: 'sqs',
        ...at,
        args: ['sqs', 'get-queue-attributes', '--queue-url', `https://${host}/${ref.account}/${resource}`, '--attribute-names', 'ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible', 'ApproximateNumberOfMessagesDelayed', 'VisibilityTimeout', 'MessageRetentionPeriod', 'RedrivePolicy', 'FifoQueue'],
      };
    }
    default:
      return { skip: `${service} ${resource.slice(0, 60)}: research does not read ${service}` };
  }
}

// ------------------------------------------------------------------------------------------------------------------ what a block shows (pure)

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');
const one = (s: string, max = 300): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const line = (label: string, v: unknown): string[] => (str(v) ? [`${label}: ${one(str(v))}`] : []);

/** A few lines of what matters in an answer: never the raw JSON dump (and never an environment variable's VALUE). */
export function awsAnswerLines(shape: AwsRead['shape'], json: unknown): string[] {
  const j = obj(json);
  switch (shape) {
    case 'lambda': {
      const env = Object.keys(obj(obj(j.Environment).Variables));
      return [
        ...line('Runtime', j.Runtime),
        ...line('Handler', j.Handler),
        ...line('Memory (MB)', j.MemorySize),
        ...line('Timeout (s)', j.Timeout),
        ...line('State', [str(j.State), str(j.LastUpdateStatus)].filter(Boolean).join(' / ')),
        ...line('State reason', j.StateReason),
        ...line('Last modified', j.LastModified),
        ...(env.length > 0 ? [`Environment variables (names only): ${one(env.join(', '))}`] : []),
        ...(arr(j.Layers).length > 0 ? [`Layers: ${arr(j.Layers).length}`] : []),
        ...line('Dead-letter target', obj(j.DeadLetterConfig).TargetArn),
      ];
    }
    case 'ecs': {
      const s = obj(arr(j.services)[0]);
      if (!str(s.serviceName)) return arr(j.failures).map((f) => `Not found: ${one(str(obj(f).reason))}`);
      return [
        ...line('Status', s.status),
        `Tasks: ${str(s.runningCount) || '0'} running, ${str(s.pendingCount) || '0'} pending, ${str(s.desiredCount) || '0'} desired`,
        ...line('Task definition', str(s.taskDefinition).split('/').pop()),
        ...line('Launch type', s.launchType),
        ...arr(s.deployments).slice(0, 3).map((d) => `Deployment ${str(obj(d).status)}${str(obj(d).rolloutState) ? ` (${str(obj(d).rolloutState)})` : ''}: ${str(obj(d).runningCount)}/${str(obj(d).desiredCount)} running, ${str(obj(d).failedTasks) || '0'} failed`),
        ...arr(s.events).slice(0, 5).map((e) => `Event ${str(obj(e).createdAt)}: ${one(str(obj(e).message), 240)}`),
      ];
    }
    case 'dynamodb': {
      const t = obj(j.Table);
      return [
        ...line('Status', t.TableStatus),
        ...line('Keys', arr(t.KeySchema).map((k) => `${str(obj(k).AttributeName)} (${str(obj(k).KeyType)})`).join(', ')),
        ...line('Billing', obj(t.BillingModeSummary).BillingMode),
        ...line('Items', t.ItemCount),
        ...line('Global secondary indexes', arr(t.GlobalSecondaryIndexes).map((g) => str(obj(g).IndexName)).join(', ')),
        ...line('Stream', obj(t.StreamSpecification).StreamViewType),
      ];
    }
    case 'sns': {
      const a = obj(j.Attributes);
      return [...line('Display name', a.DisplayName), `Subscriptions: ${str(a.SubscriptionsConfirmed) || '0'} confirmed, ${str(a.SubscriptionsPending) || '0'} pending`, ...line('FIFO', a.FifoTopic)];
    }
    case 'stepfunctions': {
      const def = str(j.definition);
      return [...line('Status', j.status), ...line('Type', j.type), ...line('Created', j.creationDate), ...(def ? [`Definition: ${one(def, 1500)}`] : [])];
    }
    case 'sqs': {
      const a = obj(j.Attributes);
      return [
        `Messages: ${str(a.ApproximateNumberOfMessages) || '0'} visible, ${str(a.ApproximateNumberOfMessagesNotVisible) || '0'} in flight, ${str(a.ApproximateNumberOfMessagesDelayed) || '0'} delayed`,
        ...line('Visibility timeout (s)', a.VisibilityTimeout),
        ...line('Retention (s)', a.MessageRetentionPeriod),
        ...line('Redrive policy', a.RedrivePolicy),
        ...line('FIFO', a.FifoQueue),
      ];
    }
    case 'logs': {
      const events = arr(j.events).slice(0, LOG_MAX_EVENTS);
      if (events.length === 0) return ['No error-like events in the last 24 hours.'];
      return [
        `Error-like events in the last 24 hours (newest ${events.length} read):`,
        ...events.map((e) => {
          const ts = Number(obj(e).timestamp);
          return `${Number.isFinite(ts) ? new Date(ts).toISOString() : '?'} ${one(str(obj(e).message), 300)}`;
        }),
      ];
    }
  }
}

// ------------------------------------------------------------------------------------------------------------------ the source

const SIGNED_OUT = new Set(['sso-expired', 'no-credentials', 'no-profile', 'not-installed']);

export function createAwsSource(deps: AwsSourceDeps): ResearchSource {
  const episode = new EpisodeOnce(deps.report);
  const trace = (l: string): void => {
    try {
      deps.trace?.(l);
    } catch {
      // a broken trace never breaks research
    }
  };
  const maxBlock = deps.maxBlockChars ?? 1_200;
  /** Several environments: who each is (its account), each read in the environment of its ARN's account, else in the default one. */
  async function gatherByEnv(aws: AwsLike & Required<Pick<AwsLike, 'envs' | 'whoAmIEnv'>>, reads: (AwsRead & { ref: string; account?: string })[], budget: ResearchBudget): Promise<ResearchBlock[]> {
    const ids = await Promise.all(aws.envs.map(async (e) => ({ env: e, id: await aws.whoAmIEnv(e.name).catch((err: unknown): AwsIdentity => ({ ok: false, text: errorText(err) })) })));
    const def = aws.defaultEnv ?? aws.envs[0]!.name;
    const byAccount = new Map<string, string>();
    for (const x of ids) if (x.id.ok && x.id.account && !byAccount.has(x.id.account)) byAccount.set(x.id.account, x.env.name);
    const plan = reads.map((r) => ({ r, env: (r.account ? byAccount.get(r.account) : undefined) ?? def }));
    const usable = new Set(ids.filter((x) => x.id.ok).map((x) => x.env.name));
    for (const name of new Set(plan.map((p) => p.env))) {
      const x = ids.find((i) => i.env.name === name);
      if (x && !x.id.ok) trace(`[jobs-research] AWS (${safeLabel(name).text}): ${signedOutLine(x.id.kind, x.env.profile, x.id.text)}`);
    }
    const runnable = plan.filter((p) => usable.has(p.env));
    if (runnable.length === 0) return [];
    const answers = await Promise.all(runnable.map((p) => aws.run(p.r.args, { env: p.env, ...(p.r.region ? { region: p.r.region } : {}) })));
    const blocks: ResearchBlock[] = [];
    const used = new Set<string>();
    const failed: string[] = [];
    runnable.forEach((p, i) => {
      const a = answers[i]!;
      if (!a.ok) {
        failed.push(`${p.r.label} (${a.kind})`);
        return;
      }
      const lines = awsAnswerLines(p.r.shape, a.json);
      if (lines.length === 0) return;
      const where = p.r.region ?? ids.find((x) => x.env.name === p.env)?.env.region;
      used.add(p.env);
      blocks.push(block(`AWS (${p.env}): ${p.r.label}${where ? ` (${where})` : ''}`, lines.join('\n'), p.r.ref, maxBlock));
    });
    if (failed.length > 0) trace(`[jobs-research] AWS: ${failed.length} read${failed.length === 1 ? '' : 's'} failed: ${safeLabel(failed.join(', ')).text}`);
    episode.ok();
    if (blocks.length === 0) return [];
    const heads = ids
      .filter((x) => used.has(x.env.name))
      .map((x) => {
        const id = safeLabel(`AWS account ${x.id.account ?? '?'} as ${x.id.arn ?? '?'} (environment ${x.env.name})`);
        return { source: 'aws' as const, title: id.text, text: '', flags: id.redacted ? (['secret-redacted'] as ResearchFlag[]) : [] };
      });
    return capTotal([...heads, ...blocks], budget.maxChars);
  }

  return {
    id: 'aws',
    async gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      try {
        const refs = awsRefs(`${ticket.title ?? ''}\n${ticket.description ?? ''}`, deps.maxRefs ?? 5);
        if (refs.length === 0) return [];
        const aws = deps.aws();
        if (!aws) return [];
        const now = (deps.now ?? Date.now)();
        const reads: (AwsRead & { ref: string; account?: string })[] = [];
        const skipped: string[] = [];
        for (const r of refs) {
          const p = planAwsRead(r, now);
          if ('skip' in p) skipped.push(p.skip);
          else reads.push({ ...p, ref: r.kind === 'log-group' ? r.name : r.arn, ...(r.kind === 'arn' && r.account ? { account: r.account } : {}) });
        }
        if (skipped.length > 0) trace(`[jobs-research] AWS: skipped ${skipped.map((s) => safeLabel(s).text).join('; ')}`);
        if (reads.length === 0 || signal?.aborted) return [];
        if (aws.envs && aws.envs.length > 1 && aws.whoAmIEnv) return await gatherByEnv(aws as AwsLike & Required<Pick<AwsLike, 'envs' | 'whoAmIEnv'>>, reads, budget);
        // The identity and the reads run together (the step has one short timeout for all sources).
        const [who, ...answers] = await Promise.all([aws.whoAmI(), ...reads.map((r) => aws.run(r.args, r.region ? { region: r.region } : {}))]);
        if (!who!.ok) {
          trace(`[jobs-research] AWS: ${signedOutLine(who!.kind, aws.profile, who!.text)}`);
          return [];
        }
        const blocks: ResearchBlock[] = [];
        const failed: string[] = [];
        reads.forEach((r, i) => {
          const a = answers[i] as AwsOutcome;
          if (!a.ok) {
            failed.push(`${r.label} (${a.kind})`);
            return;
          }
          const lines = awsAnswerLines(r.shape, a.json);
          if (lines.length === 0) return;
          const where = r.region ?? aws.region;
          blocks.push(block(`AWS: ${r.label}${where ? ` (${where})` : ''}`, lines.join('\n'), r.ref, maxBlock));
        });
        if (failed.length > 0) trace(`[jobs-research] AWS: ${failed.length} read${failed.length === 1 ? '' : 's'} failed: ${safeLabel(failed.join(', ')).text}`);
        episode.ok();
        if (blocks.length === 0) return [];
        const id = safeLabel(`AWS account ${who!.account ?? '?'} as ${who!.arn ?? '?'}`);
        return capTotal([{ source: 'aws', title: id.text, text: '', flags: id.redacted ? ['secret-redacted'] : [] }, ...blocks], budget.maxChars);
      } catch (err) {
        episode.failed(`aws research: ${errorText(err).slice(0, 200)}`);
        trace(`[jobs-research] AWS: could not be read (${safeLabel(errorText(err)).text.slice(0, 200)})`);
        return [];
      }
    },
  };
}

function signedOutLine(kind: string | undefined, profile: string | undefined, text: string): string {
  if (kind === 'sso-expired') return `sign-in expired; run ${ssoLoginCommand(profile)}`;
  if (kind && SIGNED_OUT.has(kind)) return `not usable (${kind}); ${safeLabel(text).text.slice(0, 200)}`;
  return `could not check the sign-in: ${safeLabel(text).text.slice(0, 200)}`;
}

function block(title: string, text: string, ref: string, max: number): ResearchBlock {
  const t = safeLabel(title);
  const r = safeLabel(ref);
  const safe = safetyPass(text);
  const flags: ResearchFlag[] = [...safe.flags];
  if (t.redacted || r.redacted) addFlag(flags, 'secret-redacted');
  const cut = cutText(safe.text, max);
  if (cut.truncated) addFlag(flags, 'truncated');
  return { source: 'aws', title: t.text, text: cut.text, ref: r.text, flags };
}
