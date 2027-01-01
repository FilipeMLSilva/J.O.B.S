//

import { promises as fsp } from 'node:fs';
import { dirname, join } from 'node:path';
import { createApprovalPort, saidNo, AUTONOMOUS_SETTING, type ApprovalPort, type AutonomousRecord } from '../../autonomy/approvals.js';
import type { PublishLifecycle } from '../../jira/lifecycleFeed.js';
import type { CommandRunner } from '../../live/ports.js';
import { afterProvenanceMarker, hasProvenanceMarker, markWrite } from '../../provenance/index.js';
import { parseRepoRef } from '../../repoRef.js';
import type { DevAgentUi } from '../engine.js';
import { protectedBy } from './branchGuard.js';
import { pushArgs, type GitStep, type PipelineGitPort } from './gitOps.js';
import type { PipelineSidecar, Verdict } from './session.js';
import type { GateAnswer, GateRepo } from './gates.js';
import { skippedLine } from '../../autonomy/perGate.js';
import { emitPhase } from './progress.js';
import { provisionedLines } from '../../provision/handover.js';
import { proofSections, type ProofBundle } from '../../testing/proof.js';
import { isHandedOver } from '../../acceptance/marks.js';
import { withUpdates } from './prUpdates.js';

export const DEFAULT_PR_TITLE = '[{TICKET}] - {title}';
export const AUTO_ALLOW_SETTING = 'jobs.dev.allowPushAndPrWithoutAsking';
export const SUBMISSION_FILE = 'submission.md';
/** Stage W: runs go side by side, so each ticket also keeps its OWN transcript; `submission.md` is the most recent one written. */
export const submissionFileFor = (storagePath: string, key: string): string => join(storagePath, `submission-${key.toUpperCase()}.md`);
const MAX_PROMPT_BODY = 2000;

export interface PublishSettings {
  /** `jobs.git.prTitle`; `{TICKET}` the key in upper case, `{ticket}` in lower case, `{title}` the ticket title verbatim. */
  prTitle: string;
  /** `jobs.dev.allowPushAndPrWithoutAsking`: skips the two approvals (never a guard). Default false. */
  allowWithoutAsking: boolean;
}

export interface PublishDeps {
  /** `gh`, behind the allow-list. */
  gh: CommandRunner;
  /** `[HOST/]owner/name` for `gh --repo`. */
  repo: () => Promise<string>;
  settings: () => PublishSettings;
  cwd?: string;
  /** The one approval port (autonomy/approvals.ts). Absent: a port that asks, plus the allow-all setting above (tests, old hosts). */
  approvals?: ApprovalPort;
  /** @internal built once per publisher when `approvals` is absent. */
  approvalsFallback?: ApprovalPort;
  /** Writes a file (the submission transcript); defaults to the file system. */
  writeFile?: (file: string, text: string) => Promise<void>;
  now?: () => Date;
  /** Stage J: the ticket moves to In Review when J.O.B.S opens the pull request. The sentence is part of the PR approval; the move needs no second question. */
  lifecycle?: PublishLifecycle;
}

export interface VerifiedFacts {
  key: string;
  title: string;
  summary: string;
  branch: string;
  sha: string;
  message: string;
  filesChanged: string[];
  commands: string[];
  /** Of `commands`: the ones that failed only on what the base branch already fails, and how to say it (never "passed"). */
  alreadyFailing?: { command: string; how: string }[];
  verdicts: Verdict[];
  /** Lines the pull request body carries under "Notes" (R9: the docs step failed, so the pull request has no docs). */
  notes?: string[];
  /** What was not verified (the person chose to go on past a check), said under Tests and Acceptance criteria instead of "no test command was run". */
  unverified?: string;
  /** Each suite's result, the environment it needed, and the artifacts it left (the PR's "Test results" and "Proof"). */
  evidence?: Pick<ProofBundle, 'suites' | 'prepared' | 'artifacts'>;
  /** Who let which criterion through unverified (the developer's Proceed anyway, or automatic validation they switched on). */
  accountable?: string[];
  /** What the change does beyond its criteria, for the reviewer (devagent/pipeline/beyond.ts). */
  beyond?: { what: string; detail: string; files: string[]; test?: string }[];
}

/**
 * A summary
 * that reads as instructions to an agent is not a description of the change; the commit message says what changed instead.
 */
export function prSummaryOf(f: Pick<VerifiedFacts, 'summary' | 'message'>): string {
  const s = f.summary.trim();
  const instructions = /^(read|review|check|keep|adopt|use|do not|don't|you|call|run)\b/i.test(s) || /\b(do not rewrite|the hand-made change|the uncommitted diff|jobs[A-Z]\w+)\b/.test(s);
  return s && !instructions ? s : f.message.trim() || s;
}

export type DeliveryResult =
  | { kind: 'delivered'; prUrl: string; reused: boolean }
  /** A person declined an approval: nothing further was published. */
  | { kind: 'not_delivered'; reason: string; pushed: boolean }
  /** Stage Q: the person answered the push or pull request question by sending the work back to the writer. The session runs the fix round and asks again. */
  | { kind: 'revise'; step: 'push' | 'pr'; instructions: string }
  | { kind: 'failed'; step: 'setup' | 'push' | 'pr'; detail: string; pushed: boolean; incidentReport?: string };

/** `{TICKET}`, `{ticket}`, `{title}` (also `{headline}`). The ticket title is used verbatim: the earlier tool's PR-title check reads it. */
export function renderPrTitle(template: string, key: string, title: string): string {
  const t = template.trim() || DEFAULT_PR_TITLE;
  const out = t
    .replace(/\{TICKET\}/g, key.toUpperCase())
    .replace(/\{ticket\}/g, key.toLowerCase())
    .replace(/\{(title|headline)\}/g, () => title);
  return capPrTitle(out.trim() || `[${key.toUpperCase()}] - ${title}`);
}

/** GitHub refuses a pull request title over 256 characters. Cut at a character (not inside an emoji) and end with an ellipsis. */
export const MAX_PR_TITLE = 256;
export function capPrTitle(title: string): string {
  const chars = Array.from(title);
  return chars.length <= MAX_PR_TITLE ? title : `${chars.slice(0, MAX_PR_TITLE - 1).join('').trimEnd()}…`;
}

/** The pull request body: deterministic, from data the run already holds. */
export function renderPrBody(f: VerifiedFacts, diffStat: string): string {
  const stat = diffStat.replace(/^\n+/, '').trimEnd();
  const files = stat ? ['```', stat, '```'] : f.filesChanged.map((p) => `- ${p}`);
  const already = new Map((f.alreadyFailing ?? []).map((x) => [x.command, x.how]));
  const tests = [...f.commands.map((c) => `- \`${c}\`: ${already.get(c) ?? 'passed'}`), ...(f.unverified ? [`- not verified: ${f.unverified}`] : f.commands.length ? [] : ['- no test command was run'])];
  const lines = [
    '## Summary',
    '',
    prSummaryOf(f),
    '',
    `Ticket: ${f.key.toUpperCase()} - ${f.title}`,
    '',
    '## Acceptance criteria',
    '',
    // A table, with who proved each criterion (the tests the checker read, a person's tick, an outside proof)
    ...(f.verdicts.length
      ? ['| Criterion | Result | Proved by | How |', '|---|---|---|---|', ...f.verdicts.map((v) => `| ${v.acc} | ${isHandedOver(v) ? 'Handed over, not built here' : v.met ? 'Met' : 'Not met'} | ${v.proof ? v.proof.who : isHandedOver(v) ? '-' : v.met ? (f.commands.length ? 'J.O.B.S (the tests and the code)' : 'J.O.B.S (the code; no check ran)') : '-'} | ${(v.proof ? `${v.proof.what}${v.proof.ref ? ` (${v.proof.ref})` : ''}` : v.reason).replace(/\s+/g, ' ').replace(/\|/g, '\\|').slice(0, 300) || '-'} |`)]
      : [f.unverified ? `- not judged: ${f.unverified}` : '- none written on the ticket']),
    '',
    // Beyond the criteria, technically, for the reviewer: where it is and what covers it
    ...(f.beyond?.length ? ['## Also addressed', '', ...f.beyond.map((b) => `- **${b.what.replace(/\.$/, '')}.** ${b.detail}${b.detail && !/[.!?]$/.test(b.detail) ? '.' : ''} Files: ${b.files.map((x) => `\`${x}\``).join(', ')}.${b.test ? ` Covered by \`${b.test}\`.` : ' Not covered by a test.'}`), ''] : []),
    '## Files changed',
    '',
    ...files,
    '',
    '## Tests',
    '',
    ...tests,
    '',
    ...proofSections(f.evidence, f.key.toUpperCase()),
    ...(f.notes && f.notes.length > 0 ? ['## Notes', '', ...f.notes.map((n) => `- ${n}`), ''] : []),
    ...(f.accountable?.length ? ['## Accountability', '', ...f.accountable.map((n) => `- ${n}`), ''] : []),
    `Generated by J.O.B.S from ${f.unverified ? '' : 'the verified '}commit ${f.sha} on ${f.branch}. A person reviews and merges this; J.O.B.S never merges.`,
  ];
  return markWrite(lines.join('\n'), `${f.key.toUpperCase()}-${f.sha}`);
}

/** One argv as a shell-looking line, for the transcript. A token with a space, quote or bracket is quoted. */
export function shellLine(argv: string[]): string {
  return argv.map((a) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, '\\$1')}"`)).join(' ');
}

type Approval = 'pending' | 'approved' | 'auto-allowed by setting' | 'autonomous' | 'declined' | 'not asked';

/** Stage M: the push is answered by the Commit & Push question that came before it; this is how that question was answered. */
export type PushApproval = 'approved' | 'auto-allowed by setting' | 'autonomous';

interface Plan {
  facts: VerifiedFacts;
  base: string;
  repo: string;
  host: string;
  remoteUrl?: string;
  title: string;
  body: string;
  pushArgv: string[];
  prArgv: string[];
}

/** The state of one submission, rendered as `submission.md` after every change. */
class Submission {
  push: { approval: Approval; result: string } = { approval: 'pending', result: 'not run' };
  pr: { approval: Approval; result: string; reused?: boolean; url?: string } = { approval: 'pending', result: 'not run' };
  constructor(
    readonly plan: Plan,
    private readonly autoAllow: boolean,
    private readonly autonomous: { on: () => boolean; decisions: () => readonly AutonomousRecord[] },
    private readonly file: string,
    private readonly write: (file: string, text: string) => Promise<void>,
    private readonly now: () => Date,
    /** A multi-repo run writes one file for all of its repos: it saves through here instead. */
    private readonly sink?: () => Promise<void>,
    /** Expose goes live: `LIVE: running from exposed source (diff sha256 ...)` when the sidecar runs the exposed source. */
    private readonly liveMark?: string,
  ) {}

  async save(): Promise<void> {
    if (this.sink) await this.sink().catch(() => undefined);
    else {
      const text = this.render();
      await this.write(this.file, text).catch(() => undefined);
      await this.write(submissionFileFor(dirname(this.file), this.plan.facts.key), text).catch(() => undefined);
    }
  }

  render(): string {
    return [...this.headerLines(1), ...this.sectionLines(0), ...provisionedLines(this.plan.facts.key), ...this.autonomousLines()].join('\n');
  }

  /** Every step taken without asking under `jobs.autonomous`, as the port recorded it. Empty when there were none. */
  autonomousLines(): string[] {
    const records = this.autonomous.decisions();
    if (records.length === 0) return [];
    return ['## Autonomous decisions', '', `Taken without asking under ${AUTONOMOUS_SETTING}; you are accountable for them.`, '', ...records.map((r) => `- ${r.at} ${r.action} autonomous${r.subject ? ` (${r.subject})` : ''}: ${r.title}`), ''];
  }

  headerLines(repos: number): string[] {
    const p = this.plan;
    return [
      `# J.O.B.S submission transcript: ${p.facts.key.toUpperCase()}`,
      '',
      `Written ${this.now().toISOString()}. This is exactly what J.O.B.S sends to GitHub for this run${repos > 1 ? ` (${repos} repositories, each with its own push and pull request)` : ''}. Nothing is merged by J.O.B.S.`,
      `Auto-allow (${AUTO_ALLOW_SETTING}): ${this.autoAllow ? 'ON, so the push and the pull request are not asked first' : 'off, so the push and the pull request each ask first'}.`,
      ...(this.liveMark ? [`${this.liveMark}. The compiled-in guarantees of the shipped build no longer hold: this run used whatever the edited source says.`] : []),
      ...(this.autonomous.on() ? [`Autonomous mode (${AUTONOMOUS_SETTING}): ON, so no step of this run asked first, and you are accountable for all of them. Merging is never done.`] : []),
      '',
    ];
  }

  /** The push and pull request sections; `shift` deepens every heading when they sit under a repository heading. */
  sectionLines(shift: number): string[] {
    const p = this.plan;
    const h = (level: number): string => '#'.repeat(level + shift);
    const bodyShown = ['pr', 'create', '--repo', p.repo, '--base', p.base, '--head', p.facts.branch, '--title', p.title, '--body', '<the body below, verbatim>'];
    const approvalText = (a: Approval): string =>
      a === 'auto-allowed by setting' ? `auto-allowed by setting (${AUTO_ALLOW_SETTING}); you are accountable for what it publishes` : a === 'autonomous' ? `autonomous (${AUTONOMOUS_SETTING}); you are accountable for what it publishes` : a;
    return [
      `${h(2)} Push`,
      '',
      `- Command: \`${shellLine(['git', ...p.pushArgv])}\``,
      `- Remote: origin${p.remoteUrl ? ` (${p.remoteUrl})` : ''}`,
      `- Branch: ${p.facts.branch} (commit ${p.facts.sha}; the default branch is ${p.base})`,
      `- Approval: ${approvalText(this.push.approval)}`,
      `- Result: ${this.push.result}`,
      '',
      `${h(2)} Pull request`,
      '',
      `- Host: ${p.host}`,
      `- Repository: ${p.repo}`,
      `- Base: ${p.base}`,
      `- Head: ${p.facts.branch}`,
      `- \`gh\` argv: \`${shellLine(['gh', ...bodyShown])}\``,
      `- Approval: ${this.pr.approval === 'not asked' && this.pr.reused ? 'not needed: an open pull request for the branch already exists and is reused' : approvalText(this.pr.approval)}`,
      `- Result: ${this.pr.result}`,
      '',
      `${h(3)} Title`,
      '',
      p.title,
      '',
      `${h(3)} Body as sent`,
      '',
      ...p.body.split('\n').map((l) => (l ? `> ${l}` : '>')),
      '',
    ];
  }
}

/** The transcript for a run that never reached the push. Every run leaves a `submission.md`. */
export async function writeNotReached(deps: PublishDeps, storagePath: string, key: string, outcome: string, why?: string): Promise<void> {
  const text = [
    `# J.O.B.S submission transcript: ${key.toUpperCase()}`,
    '',
    `Written ${(deps.now ?? (() => new Date()))().toISOString()}.`,
    '',
    why ? `Nothing was submitted to GitHub: ${why}.` : `Nothing was submitted to GitHub: this run ended as ${outcome}, and J.O.B.S pushes and opens a pull request only for a verified branch.`,
    '',
  ].join('\n');
  const write = deps.writeFile ?? defaultWrite;
  await write(join(storagePath, SUBMISSION_FILE), text).catch(() => undefined);
  await write(submissionFileFor(storagePath, key), text).catch(() => undefined);
}

async function defaultWrite(file: string, text: string): Promise<void> {
  await fsp.mkdir(dirname(file), { recursive: true });
  await fsp.writeFile(file, text, 'utf8');
}

export interface Publisher {
  git: PipelineGitPort;
  ui: DevAgentUi;
  sidecar: PipelineSidecar;
  storagePath: string;
  trace: (line: string) => void;
  protectedBranches?: string[];
  publish: PublishDeps;
  /** Stage Q: the run's id, so the push and pull request questions are gates the chat can answer. Absent: plain questions. */
  runId?: string;
  /** Stage M: the one Commit & Push question was already answered (Yes), so the push is not asked again. Absent: the push asks, as before. */
  pushApproval?: PushApproval;
  /** Flow is at work: a change that is not verified opens its pull request (which says so); the person decides at the merge. */
  unverifiedGoes?: boolean;
}

/** The port this publisher decides with: the host's, else one that asks and honours the allow-all setting. */
function approvalPortOf(p: Publisher): ApprovalPort {
  return (
    p.publish.approvals ??
    (p.publish.approvalsFallback ??= createApprovalPort({
      ask: (title, detail, label) => p.ui.confirm(title, detail, label),
      autonomous: () => false,
      allowPushAndPr: () => p.publish.settings().allowWithoutAsking,
      trace: p.trace,
    }))
  );
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n... (the rest is in ${SUBMISSION_FILE})`;
}

async function deliveryReport(p: Publisher, step: 'push' | 'pr'): Promise<string | undefined> {
  try {
    return (await p.sidecar.request<{ incidentReport?: string | null }>('devagent/deliveryFailed', { storagePath: p.storagePath, step })).incidentReport ?? undefined;
  } catch {
    return undefined;
  }
}

/** Push and pull request for a verified branch; see the header. */
export async function deliver(p: Publisher, facts: VerifiedFacts): Promise<DeliveryResult> {
  const prepared = await prepareDelivery(p, facts);
  if (prepared.kind !== 'ready') return prepared;
  await prepared.sub.save();
  return executeDelivery(p, prepared);
}

/** Everything that is checked and planned before anything is asked or sent. Pure of side effects on the remote. */
async function prepareDelivery(p: Publisher, facts: VerifiedFacts, sink?: () => Promise<void>): Promise<DeliveryResult | { kind: 'ready'; sub: Submission; plan: Plan }> {
  const { git } = p;
  const settings = p.publish.settings();
  const setup = (detail: string): DeliveryResult => ({ kind: 'failed', step: 'setup', detail, pushed: false });

  // Guards. Auto-allow skips approvals only; every one of these still runs.
  const state = await git.currentBranch().catch(() => undefined);
  if (!state || state.kind !== 'branch' || state.name !== facts.branch) {
    return setup(`The checkout is no longer on ${facts.branch}, so nothing was pushed.`);
  }
  const base = await git.defaultBranch().catch(() => undefined);
  if (!base) return setup('J.O.B.S could not tell the default branch, so there is no base for a pull request and nothing was pushed.');
  const rule = facts.branch === base ? 'the default branch' : protectedBy(facts.branch, p.protectedBranches);
  if (rule) return setup(`${facts.branch} is ${rule === 'the default branch' ? rule : `a protected branch (${rule})`}, and J.O.B.S never pushes it.`);
  // A checkout with no `origin` has nowhere to push: the verified work stays local, which is not a failure.
  const remoteUrl = await git.remoteUrl().catch(() => undefined);
  if (!remoteUrl) {
    const why = 'this checkout has no `origin` remote, so there is nowhere to push; the verified work stays committed locally';
    await writeNotReached(p.publish, p.storagePath, facts.key, 'verified', why);
    return { kind: 'not_delivered', reason: `There is no \`origin\` remote, so there is nowhere to push. The verified work stays committed locally. Nothing is pushed.`, pushed: false };
  }
  const diff = await git.branchDiff().catch(() => '');
  if (diff) {
    let scan: { found: boolean; count: number; labels: string[] } | undefined;
    try {
      scan = await p.sidecar.request('review/scanSecrets', { diff });
    } catch (err) {
      return setup(`The secret scan of the branch could not run (${messageOf(err)}), so nothing was pushed.`);
    }
    if (scan?.found) {
      let incidentReport: string | undefined;
      try {
        incidentReport = (await p.sidecar.request<{ incidentReport?: string | null }>('devagent/secretBlocked', { storagePath: p.storagePath })).incidentReport ?? undefined;
      } catch {
        // best effort
      }
      return { kind: 'failed', step: 'setup', pushed: false, detail: `${scan.count} probable secret(s) (${scan.labels.join(', ')}) are in the branch diff, so nothing was pushed.`, ...(incidentReport ? { incidentReport } : {}) };
    }
  }
  let repo: string;
  try {
    repo = await p.publish.repo();
  } catch (err) {
    return setup(`J.O.B.S could not tell which GitHub repository this is, so nothing was pushed. ${messageOf(err)}`);
  }
  const ref = parseRepoRef(repo);
  if (!ref) return setup(`'${repo}' is not a GitHub repository reference, so nothing was pushed.`);

  // The whole submission is planned first, so a person sees exactly what would go out before any approval.
  const diffStat = await git.diffStat().catch(() => '');
  const title = renderPrTitle(settings.prTitle, facts.key, facts.title);
  const body = renderPrBody(facts, diffStat);
  const plan: Plan = {
    facts,
    base,
    repo,
    host: ref.host,
    remoteUrl,
    title,
    body,
    pushArgv: pushArgs(facts.branch),
    prArgv: ['pr', 'create', '--draft', '--repo', repo, '--base', base, '--head', facts.branch, '--title', title, '--body', body],
  };
  const port = approvalPortOf(p);
  // Expose goes live: a run made by the exposed source says so, with the hash of the edits (the trace carries the same hash).
  const liveMark = await p.sidecar
    .request<{ liveMark?: string | null }>('expose/liveInfo', {})
    .then((r) => r?.liveMark ?? undefined)
    .catch(() => undefined);
  const sub = new Submission(plan, settings.allowWithoutAsking, { on: port.autonomousOn, decisions: port.decisions }, join(p.storagePath, SUBMISSION_FILE), p.publish.writeFile ?? defaultWrite, p.publish.now ?? (() => new Date()), sink, liveMark);
  return { kind: 'ready', sub, plan };
}

/** The approvals, the push, the pull request lookup and the pull request, for one prepared repo. */
async function executeDelivery(p: Publisher, prepared: { sub: Submission; plan: Plan }): Promise<DeliveryResult> {
  const { git, ui, trace } = p;
  const settings = p.publish.settings();
  const { sub, plan } = prepared;
  const { facts, base, repo, title, body } = plan;

  // 1. The push.
  const pushQ = await askPush(p, facts.key, {
    title: `J.O.B.S: push ${facts.branch} to origin?`,
    repos: [{ repo: plan.repo, files: [`branch ${facts.branch} (commit ${facts.sha})`, ...facts.filesChanged.slice(0, 10)] }],
    label: 'Push',
    detail: `Command: ${shellLine(['git', ...plan.pushArgv])}\nRemote: origin${plan.remoteUrl ? ` (${plan.remoteUrl})` : ''}\nBranch: ${facts.branch} (commit ${facts.sha})\n\nYour repository's pre-push hooks run and nothing is bypassed or forced. After the push, J.O.B.S opens a pull request into ${base} on ${plan.host} (it asks again) and never merges. What would be sent is in ${SUBMISSION_FILE}.`,
  });
  sub.push.approval = pushQ.approval;
  if (pushQ.answer.action === 'revise') return { kind: 'revise', step: 'push', instructions: pushQ.answer.instructions };
  if (sub.push.approval === 'declined') {
    trace('[jobs-devagent] pipeline push declined');
    sub.push.result = 'declined: nothing was pushed';
    sub.pr.approval = 'not asked';
    sub.pr.result = 'not reached: the push was declined';
    await sub.save();
    return { kind: 'not_delivered', reason: `${saidNo(pushQ.answer, 'push')} The verified work stays committed on ${facts.branch}; nothing was published and no pull request was opened.`, pushed: false };
  }
  emitPhase(p.runId ?? '', 'commit-push', { id: 'push', label: 'Push', status: 'running' });
  const sent = await pushAsking(p, p, plan, { id: 'push' });
  if ('revise' in sent) return { kind: 'revise', step: 'push', instructions: sent.revise };
  const { pushed } = sent;
  if (!pushed.ok) {
    trace('[jobs-devagent] pipeline push rejected');
    sub.push.result = `failed: ${pushed.message}`;
    sub.pr.approval = 'not asked';
    sub.pr.result = 'not reached: the push failed';
    await sub.save();
    return { kind: 'failed', step: 'push', detail: pushed.message, pushed: false, ...optionalReport(await deliveryReport(p, 'push')) };
  }
  trace(`[jobs-devagent] pipeline pushed ${facts.branch}`);
  sub.push.result = 'pushed';
  await sub.save();
  await fixReady(p, facts.key, facts.branch);

  // 2. An existing pull request for the branch is reused, never duplicated.
  const found = await ghAsking(p, plan, `looking for the pull request of ${facts.branch}`, () => openPrOf(p, plan));
  if ('revise' in found) return { kind: 'revise', step: 'pr', instructions: found.revise };
  if (!found.ok) {
    sub.pr.approval = 'not asked';
    sub.pr.result = `failed: could not look for an existing pull request: ${found.why}`;
    await sub.save();
    return { kind: 'failed', step: 'pr', detail: `gh pr list failed: ${found.why}`, pushed: true, ...optionalReport(await deliveryReport(p, 'pr')) };
  }
  const existing = found.value;
  if (existing && typeof existing.url === 'string') {
    trace(`[jobs-devagent] pipeline reused pull request ${existing.url}`);
    // A description J.O.B.S wrote says
    // what THIS delivery proved; one the person wrote (no J.O.B.S marker) is left as it is
    if (typeof existing.number === 'number' && typeof existing.body === 'string' && hasProvenanceMarker(existing.body) && existing.body.trim() !== body.trim()) {
      const added = afterProvenanceMarker(existing.body); // what a person wrote under it stays
      const edited = await p.publish.gh.run('gh', ['pr', 'edit', String(existing.number), '--repo', repo, '--body', added ? `${body}\n\n${added}` : body], { cwd: p.publish.cwd }).catch((err: unknown) => ({ code: 1, stdout: '', stderr: messageOf(err) }));
      trace(edited.code === 0 ? `[jobs-devagent] pipeline: the description of ${existing.url} now says what this delivery proved` : `[jobs-devagent] pipeline: the description of ${existing.url} could not be updated (${edited.stderr.trim().slice(0, 200)})`);
    }
    const movedReused = await ticketMove(p, facts.key, { repo, url: existing.url, title });
    sub.pr = { approval: 'not asked', reused: true, url: existing.url, result: `reused ${existing.url} (the push updated it; nothing was created)${movedReused ? `; ${movedReused}` : ''}` };
    await sub.save();
    return { kind: 'delivered', prUrl: existing.url, reused: true };
  }

  // 3. The pull request.
  const reviewLine = p.publish.lifecycle?.approvalLine(facts.key);
  const prQ = await askGate(p, 'pr', facts.key, {
    title: `J.O.B.S: open a pull request on ${plan.host}?`,
    repos: [{ repo: plan.repo, files: [`${facts.branch} into ${base}`, title] }],
    label: 'Open pull request',
    ...unverifiedGuard(p, facts.unverified),
    detail: `Repository: ${repo}\nFrom ${facts.branch} into ${base}\nTitle: ${title}\n\nBody:\n${clip(body, MAX_PROMPT_BODY)}\n\nJ.O.B.S never merges it. The exact command is in ${SUBMISSION_FILE}.${reviewLine ? `\n\n${reviewLine}` : ''}`,
  });
  sub.pr.approval = prQ.approval;
  if (prQ.approval === 'autonomous') trace(`[jobs-devagent] autonomous: ${skippedLine('pr')}`);
  if (prQ.answer.action === 'revise') return { kind: 'revise', step: 'pr', instructions: prQ.answer.instructions };
  if (sub.pr.approval === 'declined') {
    trace('[jobs-devagent] pipeline pull request declined');
    sub.pr.result = 'declined: no pull request was opened (the branch is already pushed)';
    await sub.save();
    return { kind: 'not_delivered', reason: `${saidNo(prQ.answer, 'pull request')} ${facts.branch} is pushed; no pull request was opened.`, pushed: true };
  }
  const made = await createPrAsking(p, p, plan);
  if ('revise' in made) return { kind: 'revise', step: 'pr', instructions: made.revise };
  if (!made.ok) {
    trace('[jobs-devagent] pipeline pull request failed');
    sub.pr.result = `failed: ${made.why}`;
    await sub.save();
    return { kind: 'failed', step: 'pr', detail: made.why, pushed: true, ...optionalReport(await deliveryReport(p, 'pr')) };
  }
  const url = made.value;
  trace(`[jobs-devagent] pipeline opened pull request ${url}`);
  emitPhase(p.runId ?? '', 'pr', { id: 'open-pr', label: 'Open the pull request', status: 'done', detail: url });
  const moved = await ticketMove(p, facts.key, { repo, url, title });
  sub.pr.result = `opened ${url}${moved ? `; ${moved}` : ''}`;
  sub.pr.url = url;
  await sub.save();
  return { kind: 'delivered', prUrl: url, reused: false };
}

/** One push, and after a rejection the person's question with git's words: push again, send it back, or stop. One repo or one of several. */
async function pushAsking(p: Omit<Publisher, 'git'>, pub: Publisher, plan: Plan, step: { id: string; repo?: string }): Promise<{ pushed: GitStep } | { revise: string }> {
  const { branch, sha, key } = plan.facts;
  const phase = (status: 'running' | 'done' | 'failed', detail?: string): void => emitPhase(p.runId ?? '', 'commit-push', { id: step.id, label: 'Push', ...(step.repo ? { repo: step.repo } : {}), status, ...(detail ? { detail } : {}) });
  const of = step.repo ? ` in ${step.repo}` : '';
  phase('running');
  let pushed = await pub.git.push(branch);
  // A rejected push is put to
  // the person with git's own words, and the run waits at Commit & Push.
  for (let retry = 0; !pushed.ok && retry < MAX_PUSH_RETRIES; retry++) {
    phase('failed', `${branch}: rejected`);
    p.trace(`[jobs-devagent] pipeline push rejected${of}: ${pushed.message.slice(0, 300)}; asking the person`);
    const again = await askGate(p, 'push', key, {
      title: `J.O.B.S: the push of ${branch}${of} was rejected. Push again?`,
      repos: [{ repo: plan.repo, files: [`branch ${branch} (commit ${sha})`] }],
      label: 'Push again',
      detail: `git said:\n${pushed.message.slice(0, 1500)}\n\nThe commit is kept on ${branch}. Fix the cause (a pre-push hook, the sign-in, a branch that moved on the remote), then push again; send it back with instructions; or stop here (nothing more is pushed).`,
    });
    if (again.answer.action === 'revise') return { revise: again.answer.instructions };
    if (again.approval === 'declined') break;
    phase('running');
    pushed = await pub.git.push(branch);
  }
  phase(pushed.ok ? 'done' : 'failed', branch);
  return { pushed };
}

type GhStep<T> = { ok: true; value: T } | { ok: false; why: string };

/** A `gh` step that failed after the push (an expired sign-in, the network) is put to the person with its words, so a whole new run is not the only way on. */
async function ghAsking<T>(p: Omit<Publisher, 'git'>, plan: Plan, what: string, attempt: (again: boolean) => Promise<GhStep<T>>): Promise<GhStep<T> | { revise: string }> {
  let done = await attempt(false);
  for (let retry = 0; !done.ok && retry < MAX_PUSH_RETRIES; retry++) {
    p.trace(`[jobs-devagent] pipeline: ${what} failed: ${done.why}; asking the person`);
    const again = await askGate(p, 'pr', plan.facts.key, {
      title: `J.O.B.S: ${what} failed. Try again?`,
      repos: [{ repo: plan.repo, files: [`${plan.facts.branch} into ${plan.base}`] }],
      label: 'Try again',
      ...unverifiedGuard(p, plan.facts.unverified),
      detail: `${done.why}\n\n${plan.facts.branch} is pushed. Fix the cause (the \`gh\` sign-in, the network), then try again; or stop here.`,
    });
    if (again.answer.action === 'revise') return { revise: again.answer.instructions };
    if (again.approval === 'declined') break;
    done = await attempt(true);
  }
  return done;
}

type OpenPr = { url?: string; number?: number; body?: string } | undefined;

/** The open pull request of the branch, if there is one. */
async function openPrOf(pub: Publisher, plan: Plan): Promise<GhStep<OpenPr>> {
  const listed = await pub.publish.gh.run('gh', ['pr', 'list', '--repo', plan.repo, '--head', plan.facts.branch, '--state', 'open', '--json', 'number,url,title,body', '--limit', '1'], { cwd: pub.publish.cwd });
  if (listed.code !== 0) return { ok: false, why: listed.stderr.trim().slice(0, 300) };
  try {
    return { ok: true, value: (JSON.parse(listed.stdout || '[]') as NonNullable<OpenPr>[])[0] };
  } catch {
    return { ok: true, value: undefined };
  }
}

/** `gh pr create`; a retry looks first, because a connection that dropped on the answer may have left the pull request made. */
function createPrAsking(p: Omit<Publisher, 'git'>, pub: Publisher, plan: Plan): Promise<GhStep<string> | { revise: string }> {
  return ghAsking(p, plan, `opening the pull request of ${plan.facts.branch}`, async (again) => {
    if (again) {
      const found = await openPrOf(pub, plan);
      if (found.ok && found.value?.url) return { ok: true, value: found.value.url };
    }
    const created = await pub.publish.gh.run('gh', plan.prArgv, { cwd: pub.publish.cwd });
    const url = created.code === 0 ? /https?:\/\/\S+/.exec(created.stdout)?.[0] : undefined;
    if (url) return { ok: true, value: url };
    return { ok: false, why: created.code === 0 ? 'gh pr create did not print a pull request URL' : `gh pr create failed: ${created.stderr.trim().slice(0, 300)}` };
  });
}

/** The fix is committed and pushed: an ITSM ticket's progress note is offered. It never fails a delivery. */
async function fixReady(p: Publisher, key: string, branch: string): Promise<void> {
  try {
    await p.publish.lifecycle?.pushed?.(key, branch);
  } catch (err) {
    p.trace(`[jobs-devagent] the fix-ready note for ${key} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The Jira move that goes with an opened or reused pull request (stage J). It never fails a delivery: the pull request exists either way. */
async function ticketMove(p: Publisher, key: string, pr: { repo: string; url: string; title: string }): Promise<string | undefined> {
  try {
    return await p.publish.lifecycle?.opened(key, pr);
  } catch (err) {
    p.trace(`[jobs-devagent] the Jira move for ${key} failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/** One repo of a multi-repo delivery: its own git, its own `gh --repo`, its own checkout, and what it verified. */
export interface RepoDelivery {
  repo: string;
  git: PipelineGitPort;
  ghRepo: () => Promise<string>;
  /** Where `gh` runs for this repo. */
  cwd?: string;
  facts: VerifiedFacts;
}

export type DeliverManyResult =
  /** `notPushed`: repos the person left out of a "push only these" answer (committed, not pushed). `noPr`: pushed, but left out of the pull request answer. */
  | { kind: 'delivered'; results: { repo: string; prUrl: string; reused: boolean }[]; notPushed?: string[]; noPr?: string[] }
  | { kind: 'not_delivered'; reason: string; pushed: boolean }
  | { kind: 'revise'; step: 'push' | 'pr'; instructions: string }
  | { kind: 'failed'; step: 'setup' | 'push' | 'pr'; detail: string; pushed: boolean; incidentReport?: string };

/** Push and pull request for every repo of a verified multi-repo ticket. No partial publish by design: every repo is
 * prepared (guards, secret scan, submission planned) before the first push, so one repo that cannot be published stops
 * the run with nothing pushed anywhere. Once pushing starts, a repo that is declined or fails stops the ones after it. */
export async function deliverMany(p: Omit<Publisher, 'git'>, repos: RepoDelivery[]): Promise<DeliverManyResult> {
  const key = repos[0]?.facts.key ?? '';
  const subs: { d: RepoDelivery; pub: Publisher; sub: Submission; plan: Plan }[] = [];
  const saveAll = async (): Promise<void> => {
    const first = subs[0];
    if (!first) return;
    const lines = [...first.sub.headerLines(subs.length)];
    for (const x of subs) lines.push(`## Repository: ${x.d.repo}`, '', ...x.sub.sectionLines(1));
    lines.push(...provisionedLines(key), ...first.sub.autonomousLines());
    const write = p.publish.writeFile ?? defaultWrite;
    await write(join(p.storagePath, SUBMISSION_FILE), lines.join('\n')).catch(() => undefined);
    await write(submissionFileFor(p.storagePath, key), lines.join('\n')).catch(() => undefined);
  };
  for (const d of repos) {
    const pub: Publisher = { ...p, git: d.git, publish: { ...p.publish, repo: d.ghRepo, cwd: d.cwd } };
    const prepared = await prepareDelivery(pub, d.facts, saveAll);
    if (prepared.kind !== 'ready') {
      // Nothing has been pushed anywhere: say so, and leave a transcript that says why.
      if (prepared.kind === 'delivered') return { kind: 'delivered', results: [{ repo: d.repo, prUrl: prepared.prUrl, reused: prepared.reused }] };
      if (prepared.kind === 'revise') return prepared;
      const why = prepared.kind === 'failed' ? prepared.detail : prepared.reason;
      await writeNotReached(p.publish, p.storagePath, key, 'verified', `${d.repo}: ${why.replace(/\.$/, '')}. No repository was pushed, because a ticket across several repos is published only when all of them can be`);
      if (prepared.kind === 'failed') return { ...prepared, detail: `${d.repo}: ${prepared.detail} No repository was pushed.` };
      return { kind: 'not_delivered', reason: `${d.repo}: ${prepared.reason} No repository was pushed.`, pushed: false };
    }
    subs.push({ d, pub, sub: prepared.sub, plan: prepared.plan });
  }
  await saveAll();

  if (subs.length === 0) return { kind: 'delivered', results: [] };
  return executeBatch(p, subs, saveAll);
}

/** Several repos: ONE push question and ONE pull request question for all of them (Stage Q). The guards, hooks and the
 * push itself still run per repo, in dependency order. After the pushes, an open pull request for a branch is reused; the rest are opened after the one question. */
async function executeBatch(
  p: Omit<Publisher, 'git'>,
  subs: { d: RepoDelivery; pub: Publisher; sub: Submission; plan: Plan }[],
  saveAll: () => Promise<void>,
): Promise<DeliverManyResult> {
  const key = subs[0]!.plan.facts.key;
  const names = (xs: { d: RepoDelivery }[]): string => xs.map((x) => x.d.repo).join(', ');
  const factLines = (x: { plan: Plan }): string[] => [`branch ${x.plan.facts.branch} (commit ${x.plan.facts.sha})`, ...x.plan.facts.filesChanged.slice(0, 10)];
  const markRest = async (list: typeof subs, push: string | undefined, pr: string): Promise<void> => {
    for (const x of list) {
      if (push) x.sub.push = { approval: 'not asked', result: push };
      x.sub.pr = { approval: 'not asked', result: pr };
    }
    await saveAll();
  };

  // 1. The push: one question, listing every repo.
  const pushQ = await askPush(p, key, {
    title: `J.O.B.S: push ${subs.length} branches to origin (${names(subs)})?`,
    detail: `${subs
      .map((x) => `${x.d.repo}\nCommand: ${shellLine(['git', ...x.plan.pushArgv])}\nRemote: origin${x.plan.remoteUrl ? ` (${x.plan.remoteUrl})` : ''}\nBranch: ${x.plan.facts.branch} (commit ${x.plan.facts.sha})`)
      .join('\n\n')}\n\nEach repository's pre-push hooks run and nothing is bypassed or forced. After the pushes, J.O.B.S opens a pull request in each repo (it asks once for all of them) and never merges. What would be sent is in ${SUBMISSION_FILE}.`,
    label: 'Push',
    repos: subs.map((x) => ({ repo: x.d.repo, files: factLines(x) })),
  });
  for (const x of subs) x.sub.push.approval = pushQ.approval;
  if (pushQ.answer.action === 'revise') return { kind: 'revise', step: 'push', instructions: pushQ.answer.instructions };
  if (pushQ.answer.action === 'decline') {
    p.trace('[jobs-devagent] pipeline push declined');
    for (const x of subs) {
      x.sub.push = { approval: 'declined', result: 'declined: nothing was pushed' };
      x.sub.pr = { approval: 'not asked', result: 'not reached: the push was declined' };
    }
    await saveAll();
    return { kind: 'not_delivered', reason: `${saidNo(pushQ.answer, 'push')} The verified work stays committed on its branches (${names(subs)}); nothing was published and no pull request was opened.`, pushed: false };
  }
  const only = pushQ.answer.action === 'approve-subset' ? pushQ.answer.repos : undefined;
  const chosen = only ? subs.filter((x) => only.includes(x.d.repo)) : subs;
  const notPushed = subs.filter((x) => !chosen.includes(x));
  if (notPushed.length > 0) {
    p.trace(`[jobs-devagent] pipeline push approved for ${names(chosen)} only; not pushed: ${names(notPushed)}`);
    await markRest(notPushed, `not pushed: you approved only ${names(chosen)}; the work stays committed on its branch`, 'not reached: not pushed');
  }

  // 2. The pushes, per repo (hooks run), in order. A push that fails stops the ones after it.
  const pushed: typeof subs = [];
  for (let i = 0; i < chosen.length; i++) {
    const x = chosen[i]!;
    const sent = await pushAsking(p, x.pub, x.plan, { id: `push:${x.d.repo}`, repo: x.d.repo });
    if ('revise' in sent) return { kind: 'revise', step: 'push', instructions: sent.revise };
    const r = sent.pushed;
    const earlier = pushed.length > 0 ? ` Already pushed: ${names(pushed)} (no pull request was opened).` : '';
    if (!r.ok) {
      p.trace('[jobs-devagent] pipeline push rejected');
      x.sub.push.result = `failed: ${r.message}`;
      x.sub.pr = { approval: 'not asked', result: 'not reached: the push failed' };
      await markRest(chosen.slice(i + 1), `not reached: ${x.d.repo} was not pushed`, 'not reached: not pushed');
      return { kind: 'failed', step: 'push', detail: `${x.d.repo}: ${r.message}${earlier}`, pushed: pushed.length > 0, ...optionalReport(await deliveryReport(x.pub, 'push')) };
    }
    p.trace(`[jobs-devagent] pipeline pushed ${x.plan.facts.branch}${chosen.length > 1 ? ` (${x.d.repo})` : ''}`);
    x.sub.push.result = 'pushed';
    pushed.push(x);
    await saveAll();
  }
  if (pushed.length === chosen.length && pushed.length > 0) await fixReady(pushed[0]!.pub, pushed[0]!.plan.facts.key, pushed[0]!.plan.facts.branch); // every repo pushed: the fix is ready

  // 3. An existing pull request for a branch is reused, never duplicated.
  const need: typeof subs = [];
  const results: { repo: string; prUrl: string; reused: boolean }[] = [];
  for (const x of pushed) {
    const { plan, pub } = x;
    const found = await ghAsking(p, plan, `looking for the pull request of ${plan.facts.branch} in ${x.d.repo}`, () => openPrOf(pub, plan));
    if ('revise' in found) return { kind: 'revise', step: 'pr', instructions: found.revise };
    if (!found.ok) {
      x.sub.pr = { approval: 'not asked', result: `failed: could not look for an existing pull request: ${found.why}` };
      await saveAll();
      return { kind: 'failed', step: 'pr', detail: `${x.d.repo}: gh pr list failed: ${found.why}`, pushed: true, ...optionalReport(await deliveryReport(pub, 'pr')) };
    }
    const existing = found.value;
    if (existing && typeof existing.url === 'string') {
      p.trace(`[jobs-devagent] pipeline reused pull request ${existing.url}`);
      const moved = await ticketMove(pub, plan.facts.key, { repo: plan.repo, url: existing.url, title: plan.title });
      x.sub.pr = { approval: 'not asked', reused: true, url: existing.url, result: `reused ${existing.url} (the push updated it; nothing was created)${moved ? `; ${moved}` : ''}` };
      results.push({ repo: x.d.repo, prUrl: existing.url, reused: true });
    } else need.push(x);
  }
  await saveAll();

  // 4. The pull requests: one question for the repos that need one.
  let noPr: typeof subs = [];
  let toOpen = need;
  if (need.length > 0) {
    const reviewLine = need[0]!.pub.publish.lifecycle?.approvalLine(key);
    const prQ = await askGate(p, 'pr', key, {
      title: `J.O.B.S: open ${need.length === 1 ? 'a pull request' : `${need.length} pull requests`} on ${need[0]!.plan.host} (${names(need)})?`,
      detail: `${need
        .map((x) => `${x.d.repo}\nRepository: ${x.plan.repo}\nFrom ${x.plan.facts.branch} into ${x.plan.base}\nTitle: ${x.plan.title}\n\nBody:\n${clip(x.plan.body, Math.max(400, Math.floor(MAX_PROMPT_BODY / need.length)))}`)
        .join('\n\n')}\n\nJ.O.B.S never merges them. The exact commands are in ${SUBMISSION_FILE}.${reviewLine ? `\n\n${reviewLine}` : ''}`,
      label: need.length === 1 ? 'Open pull request' : 'Open pull requests',
      ...unverifiedGuard(p, need.map((x) => x.d.facts.unverified).find((u) => u?.trim())),
      repos: need.map((x) => ({ repo: x.d.repo, files: [`${x.plan.facts.branch} into ${x.plan.base}`, x.plan.title] })),
    });
    for (const x of need) x.sub.pr.approval = prQ.approval;
    if (prQ.approval === 'autonomous') p.trace(`[jobs-devagent] autonomous: ${skippedLine('pr')}`);
    if (prQ.answer.action === 'revise') return { kind: 'revise', step: 'pr', instructions: prQ.answer.instructions };
    if (prQ.answer.action === 'decline') {
      p.trace('[jobs-devagent] pipeline pull request declined');
      for (const x of need) x.sub.pr.result = 'declined: no pull request was opened (the branch is already pushed)';
      await saveAll();
      return { kind: 'not_delivered', reason: `${saidNo(prQ.answer, need.length === 1 ? 'pull request' : 'pull requests')} ${names(pushed)} ${pushed.length === 1 ? 'is' : 'are'} pushed; no pull request was opened.${results.length > 0 ? ` Reused: ${results.map((r) => `${r.repo} ${r.prUrl}`).join('; ')}.` : ''}`, pushed: true };
    }
    if (prQ.answer.action === 'approve-subset') {
      const named = prQ.answer.repos;
      toOpen = need.filter((x) => named.includes(x.d.repo));
      noPr = need.filter((x) => !toOpen.includes(x));
      for (const x of noPr) x.sub.pr = { approval: 'not asked', result: `no pull request: you approved only ${names(toOpen)}; the branch is pushed` };
      await saveAll();
    }
  }

  // 5. Open them, in order.
  for (const x of toOpen) {
    const made = await createPrAsking(p, x.pub, x.plan);
    if ('revise' in made) return { kind: 'revise', step: 'pr', instructions: made.revise };
    if (!made.ok) {
      p.trace('[jobs-devagent] pipeline pull request failed');
      x.sub.pr.result = `failed: ${made.why}`;
      await saveAll();
      const earlier = results.length > 0 ? ` Already published: ${results.map((r) => `${r.repo} ${r.prUrl}`).join('; ')}.` : '';
      return { kind: 'failed', step: 'pr', detail: `${x.d.repo}: ${made.why}${earlier}`, pushed: true, ...optionalReport(await deliveryReport(x.pub, 'pr')) };
    }
    const url = made.value;
    p.trace(`[jobs-devagent] pipeline opened pull request ${url}`);
    emitPhase(p.runId ?? '', 'pr', { id: `open-pr:${x.d.repo}`, label: 'Open the pull request', repo: x.d.repo, status: 'done', detail: url });
    const moved = await ticketMove(x.pub, x.plan.facts.key, { repo: x.plan.repo, url, title: x.plan.title });
    x.sub.pr.result = `opened ${url}${moved ? `; ${moved}` : ''}`;
    x.sub.pr.url = url;
    results.push({ repo: x.d.repo, prUrl: url, reused: false });
    await saveAll();
  }
  const order = subs.map((x) => x.d.repo);
  results.sort((a, b) => order.indexOf(a.repo) - order.indexOf(b.repo));
  return { kind: 'delivered', results, ...(notPushed.length > 0 ? { notPushed: notPushed.map((x) => x.d.repo) } : {}), ...(noPr.length > 0 ? { noPr: noPr.map((x) => x.d.repo) } : {}) };
}

/** Said when this host has no reviewer model at all: named in the questions and the pull request, not a doubt about the change. */
export const NO_REVIEWER_NOTE = 'Self-Review not run (no reviewer in this host)';

/**
 * A pull request for a change that is not verified is the person's to open; nobody answers it for them.
 */
function unverifiedGuard(p: Pick<Publisher, 'unverifiedGoes'>, unverified: string | undefined): { guard?: string } {
  return !p.unverifiedGoes && unverified?.trim() && unverified !== NO_REVIEWER_NOTE ? { guard: `the change is not verified (${unverified.trim().slice(0, 200)})` } : {};
}

/** How many times a rejected push (or a failed `gh` step) is put to the person before the run ends on it. */
const MAX_PUSH_RETRIES = 2;

/** The push question: already answered by the Commit & Push question when the session says so (Stage M), else asked as before. */
async function askPush(p: Omit<Publisher, 'git'>, key: string, q: { title: string; detail: string; label: string; repos: GateRepo[] }): Promise<{ approval: Approval; answer: GateAnswer }> {
  if (p.pushApproval) return { approval: p.pushApproval, answer: { action: 'approve' } };
  return askGate(p, 'push', key, q);
}

/** One push or pull request question through the approval port. The answer is Yes, No, a subset or a revision (the last two only from the chat, Stage Q). */
async function askGate(
  p: Omit<Publisher, 'git'>,
  step: 'push' | 'pr',
  key: string,
  q: { title: string; detail: string; label: string; repos: GateRepo[]; guard?: string },
): Promise<{ approval: Approval; answer: GateAnswer }> {
  const port = approvalPortOf(p as Publisher);
  const decision = await port.request({ action: step, title: q.title, detail: q.detail, label: q.label, subject: key, ...(q.guard ? { guard: q.guard } : {}), ...(p.runId ? { gate: { runId: p.runId, step, repos: q.repos } } : {}) });
  const answer: GateAnswer = decision.answer ?? (decision.approved ? { action: 'approve' } : { action: 'decline' });
  if (decision.how === 'autonomous' || decision.how === 'auto-allowed by setting') return { approval: decision.how, answer };
  return { approval: decision.approved ? 'approved' : 'declined', answer };
}

function optionalReport(report: string | undefined): { incidentReport?: string } {
  return report ? { incidentReport: report } : {};
}

/** The warning shown before the opt-in setting is saved (VS Code) and printed once per run (headless). */
export const AUTO_ALLOW_WARNING_TITLE = 'Let J.O.B.S push and open pull requests without asking?';
export const AUTO_ALLOW_WARNING =
  `With ${AUTO_ALLOW_SETTING} on, J.O.B.S will push the ticket branch and open a pull request as soon as a run is verified, without asking you first. ` +
  'You are accountable for everything it publishes under your name: the branch, the commits, the pull request title and body. ' +
  'The secret scan and every other guard still run, and J.O.B.S never merges, force-pushes, or pushes the default or a protected branch. ' +
  `Each push and pull request is written to ${SUBMISSION_FILE} so you can read exactly what was sent.`;

/** The ports of `refreshPrDescription` (prUpdates.ts builds the section; this file is the one pull request writer). */
export interface PrUpdatePorts {
  /** `gh` in the worktree. */
  gh(args: string[]): Promise<{ code: number; stdout: string; stderr: string }>;
  /** `git` in the worktree. */
  git(args: string[]): Promise<{ code: number; stdout: string }>;
  now(): Date;
}

/** After a push of `branch`: the open pull request's description J.O.B.S wrote gets its updates section. Returns what was done, in words. Never throws. */
export async function refreshPrDescription(p: PrUpdatePorts, branch: string, key: string | undefined): Promise<string> {
  try {
    const view = await p.gh(['pr', 'view', branch, '--json', 'number,url,body,baseRefName,state']);
    if (view.code !== 0) return 'no open pull request for the branch: its description was not changed';
    const pr = JSON.parse(view.stdout) as { number?: number; url?: string; body?: string; baseRefName?: string; state?: string };
    if (typeof pr.number !== 'number' || pr.state !== 'OPEN' || typeof pr.body !== 'string') return 'no open pull request for the branch: its description was not changed';
    if (!hasProvenanceMarker(pr.body)) return 'the description was written by a person, so J.O.B.S left it as it is';
    const base = pr.baseRefName && /^[A-Za-z0-9._/-]+$/.test(pr.baseRefName) ? `origin/${pr.baseRefName}` : 'origin/HEAD';
    const log = await p.git(['log', '--no-merges', '--format=%h %s', `${base}..HEAD`]);
    const commits = log.code === 0 ? log.stdout.split(/\r?\n/).filter(Boolean) : [];
    if (!commits.length) return 'nothing on the branch to describe';
    const body = withUpdates(pr.body, commits, p.now().toISOString().slice(0, 16).replace('T', ' ') + ' UTC');
    if (body.trim() === pr.body.trim()) return 'the description already says it';
    // the description keeps J.O.B.S's provenance marker (markWrite is idempotent on a marked text)
    const edited = await p.gh(['pr', 'edit', String(pr.number), '--body', markWrite(body, `${key ?? 'pr'}-${pr.number}-update`)]);
    return edited.code === 0 ? `the description of ${pr.url ?? `#${pr.number}`} now lists the ${commits.length} commit(s) on the branch` : `the description could not be updated (${edited.stderr.trim().slice(0, 200)})`;
  } catch (err) {
    return `the description could not be updated (${err instanceof Error ? err.message : String(err)})`;
  }
}
