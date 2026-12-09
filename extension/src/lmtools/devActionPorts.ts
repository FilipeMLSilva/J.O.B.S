// The production `ActionPorts` over the real tool definitions. J.O.B.S, not the model, calls the tool, and only after the tool's EXISTING live path says run:
//   - a tool with `live` (jobs_awsWrite, the ITSM writes): `liveGateOutcome` (liveGate.ts), which is the one decision the tool call itself uses: the AWS allow-list (empty by default, so
//     it asks the person), then the Planner check, prod always to the person, ITSM through its consent. A refusal comes back with its reason; a wait is a Needs you gate;
//   - a Jira write: the person's click (`jira.ask`), then `JiraPoWriter.apply` with a `panel-click` consent (its own funnel and re-checks). Until the click is given, or with no
//     consent path wired, it is refused, never run;
//   - any other tool: the person's consent (`consent`), then the tool, which keeps its own funnel. With no consent path wired it is refused, never run.
// The kill switch, degraded mode and the mode lock (`refusalFor`) apply first, as they do to every tool call. `vscode`-free.

import type { ActionGate, ActionPorts } from '../devagent/pipeline/devActions.js';
import type { ActionRecorder } from '../runner/record.js';
import { refusalFor, sanitize, type LmToolDef, type LmToolDeps } from './core.js';
import { liveGateOutcome, settledReason } from './liveGate.js';
import { DEV_ACTION_JIRA_ALLOWANCE } from '../po/actions/jiraWriter.js';
import type { PoWriter, PoWriteOp } from '../po/actions/types.js';
import { hardlines } from '../hardlines/index.js';
import { runProvision, type ProvisionPort, type ProvisionResult } from '../provision/executor.js';
import { applyLikeRepo } from '../provision/likeRepo.js';
import { approvalHash, approvalText, parseProvisionSpec, repoLabel, type LikeInfo, type ProvisionSpec, type ReadState } from '../provision/spec.js';

/** The repository-provision path. `ask` is the PERSON's answer on a consent card (the gate's buttons carry its gate id): nothing else ever answers it, so autonomy and the `skip.*` switches cannot. */
export interface ProvisionWiring {
  port: ProvisionPort;
  ask: (text: string, hash: string) => Promise<boolean>;
  /** `jobs.provision.namePattern`, tested against `owner/name`. */
  namePattern?: RegExp;
  runId?: (ticket: string) => string;
  /** The finished (or stopped) run, for the Provisioned section of submission.md and jobsHandoffContext. */
  onResult?: (ticket: string, result: ProvisionResult) => void;
}

export const REPO_CREATE_RULE = 'repo-create-asks';

/** The Jira writes a Developer action may ask for, as the writer's own ops. Anything else maps to nothing and is refused. */
export function jiraOpOf(tool: string, input: Record<string, unknown>): PoWriteOp | undefined {
  const key = typeof input.key === 'string' ? input.key.trim().toUpperCase() : '';
  if (!/^[A-Z][A-Z0-9]+-\d+$/.test(key)) return undefined;
  if (tool === 'jobs_jiraComment') return typeof input.text === 'string' && input.text.trim() ? { kind: 'comment', key, text: input.text } : undefined;
  if (tool === 'jobs_jiraLink') return typeof input.to === 'string' && /^[A-Z][A-Z0-9]+-\d+$/i.test(input.to.trim()) ? { kind: 'link', key, to: input.to.trim().toUpperCase() } : undefined;
  return undefined;
}

export interface LmToolActionPortsOptions {
  defs: readonly LmToolDef[];
  deps: LmToolDeps;
  /** The person's consent for a tool with no live path (a Jira write): resolves true only on their yes. */
  consent?: (tool: string, input: Record<string, unknown>) => Promise<boolean>;
  record?: ActionRecorder;
  /** The Jira writes' consent path: `ask` shows the person the exact write (their click is the consent), `writer` is the JiraPoWriter that performs it. */
  jira?: { writer: Pick<PoWriter, 'apply'>; ask: (text: string, op: PoWriteOp) => Promise<boolean> };
  /** `jobs_provisionRepo`. Absent: a repository create is refused ("not wired"), never run. */
  provision?: ProvisionWiring;
}

const FAILED = /^(?:Refused|Not done|Nothing was done)/;

export function lmToolActionPorts(o: LmToolActionPortsOptions): ActionPorts {
  /** The Jira writes the person agreed to, once each (tool + input). A run without one is refused. */
  const consented = new Map<string, { op: PoWriteOp; text: string }>();
  const consentKey = (tool: string, input: Record<string, unknown>): string => `${tool}|${JSON.stringify(input)}`;
  const textOf = (op: PoWriteOp): string => (op.kind === 'comment' ? `Comment on ${op.key}:
${op.text}` : op.kind === 'link' ? `Link ${op.key} to ${op.to} (relates to)` : `${op.kind} ${op.key}`);
  const find = (tool: string): LmToolDef | undefined => o.defs.find((d) => d.name === tool);
  /** B9p: the approvals the person gave, by hash of (spec + read state). One approval, one run. */
  const provisioned = new Set<string>();
  const readProvision = async (input: Record<string, unknown>): Promise<{ spec: ProvisionSpec; state: ReadState; hash: string; text: string; like?: LikeInfo } | string> => {
    const pv = o.provision!;
    const parsed = parseProvisionSpec(input, pv.namePattern ? { namePattern: pv.namePattern } : {});
    if (!parsed.ok) return parsed.reason;
    // `likeRepo` fills ONLY the unset fields, by reading the reference (never writing it). The hash below covers the FILLED spec, so a reference that changed since the approval asks again.
    const filled = await applyLikeRepo(parsed.spec, pv.port);
    if (!filled.ok) return filled.reason;
    const spec = filled.spec;
    const like = parsed.spec.likeRepo ? filled.like : undefined;
    let state: ReadState;
    try {
      const found = await pv.port.getRepo({ host: spec.host, owner: spec.owner, name: spec.name });
      state = found ? { exists: true, visibility: found.visibility, ...(found.defaultBranch ? { defaultBranch: found.defaultBranch } : {}) } : { exists: false };
    } catch (err) {
      return `the owner and name of ${repoLabel(spec)} could not be read (${err instanceof Error ? err.message : String(err)}), so nothing was asked or created`;
    }
    return { spec, state, hash: approvalHash(spec, state), text: approvalText(spec, state, like), ...(like ? { like } : {}) };
  };
  return {
    ...(o.record ? { record: o.record } : {}),
    async gate(tool, input): Promise<ActionGate> {
      if (tool === 'jobs_provisionRepo') {
        const pv = o.provision;
        if (!pv) return { kind: 'refuse', reason: 'jobs_provisionRepo needs the person\'s approval, and no way to ask or to reach GitHub is wired in this window' };
        const refusal = await refusalFor({ mode: 'dev' }, o.deps);
        if (refusal) return { kind: 'refuse', reason: refusal };
        const read = await readProvision(input);
        if (typeof read === 'string') return { kind: 'refuse', reason: read };
        // `repo-create-asks` is STRUCTURAL (R0): the question is ALWAYS the person's. A jobs.rules.warn value for it is ignored with an amber line; it never removes the question, and no mode or switch answers it.
        hardlines.check('repo-create-asks', `creating ${repoLabel(read.spec)}`);
        return {
          kind: 'wait',
          text: `Waiting for your approval to ${read.state.exists ? 'complete' : 'create'} the repository ${repoLabel(read.spec)}.`,
          take: () => true,
          settled: pv.ask(read.text, read.hash).then(
            (yes) => {
              if (yes) provisioned.add(read.hash);
              return yes ? { approved: true } : { approved: false, reason: 'the person did not approve creating the repository' };
            },
            () => ({ approved: false, reason: 'the approval could not be asked' }),
          ),
        };
      }
      if (/^jobs_jira/.test(tool) && !find(tool)) {
        if (!o.jira) return { kind: 'refuse', reason: `${tool} is a Jira write and needs the person's consent, and no consent path is wired here` };
        const op = jiraOpOf(tool, input);
        if (!op) return { kind: 'refuse', reason: `${tool} is not a Jira write J.O.B.S can perform for the Developer (or its input is incomplete)` };
        const text = textOf(op);
        const ask = o.jira.ask;
        return {
          kind: 'wait',
          text: `Waiting for your consent to write to Jira: ${text}`,
          take: () => true,
          settled: ask(text, op).then(
            (yes) => {
              if (yes) consented.set(consentKey(tool, input), { op, text });
              return yes ? { approved: true } : { approved: false, reason: 'the person did not consent' };
            },
            () => ({ approved: false, reason: 'the consent could not be asked' }),
          ),
        };
      }
      const def = find(tool);
      if (!def) return { kind: 'refuse', reason: `${tool} has no handler J.O.B.S can call` };
      const refusal = await refusalFor(def, o.deps);
      if (refusal) return { kind: 'refuse', reason: refusal };
      if (def.live) {
        const out = await liveGateOutcome(def, input, o.deps);
        if (out.kind !== 'wait') return out.kind === 'run' ? { kind: 'run', by: out.by } : { kind: 'refuse', reason: out.reason };
        return { kind: 'wait', text: out.text, take: out.take, settled: out.settled.then((a) => ({ approved: settledReason(a) === undefined, ...(settledReason(a) ? { reason: settledReason(a)! } : {}) })) };
      }
      if (!o.consent) return { kind: 'refuse', reason: `${tool} writes outside the live path and needs the person's consent, and no consent path is wired here` };
      return { kind: 'wait', text: `Waiting for your consent for ${tool}.`, take: () => true, settled: o.consent(tool, input).then((yes) => (yes ? { approved: true } : { approved: false, reason: 'the person did not consent' })) };
    },
    async run(tool, input) {
      if (tool === 'jobs_provisionRepo') {
        const pv = o.provision;
        if (!pv) return { ok: false, text: 'Refused: jobs_provisionRepo has no approval path wired' };
        const read = await readProvision(input);
        if (typeof read === 'string') return { ok: false, text: `Refused: ${read}` };
        // The approval is tied to the spec AND the state that was read. If either changed since, it is not the same question: ask again.
        if (!provisioned.delete(read.hash)) {
          let yes = false;
          try {
            yes = await pv.ask(read.text, read.hash);
          } catch {
            yes = false;
          }
          if (!yes) return { ok: false, text: 'Refused: the spec or the state of the repository changed since it was approved, and the person did not approve the new one. Nothing was created.' };
        }
        const ticket = typeof input.ticket === 'string' ? input.ticket : 'TASK-0000';
        const result = await runProvision(read.spec, { port: pv.port, runId: pv.runId ? pv.runId(ticket) : `${ticket.replace(/[^A-Za-z0-9_.-]/g, '-')}-provision`, ticket, confirmedVisibility: true, record: o.record });
        try {
          pv.onResult?.(ticket, result);
        } catch {
          /* the handover never stops a run */
        }
        return { ok: result.ok, text: result.text };
      }
      if (/^jobs_jira/.test(tool) && !find(tool)) {
        const k = consentKey(tool, input);
        const c = consented.get(k);
        if (!c || !o.jira) return { ok: false, text: `Refused: ${tool} has no consent from the person` };
        consented.delete(k); // one consent, one write
        try {
          const out = await o.jira.writer.apply(c.op, { via: 'panel-click', text: c.text }, DEV_ACTION_JIRA_ALLOWANCE);
          return out.kind === 'written' ? { ok: true, text: out.summary } : { ok: false, text: out.kind === 'refused' ? `Refused: ${out.reason}` : `Not done: ${out.message}` };
        } catch (err) {
          return { ok: false, text: err instanceof Error ? err.message : String(err) };
        }
      }
      const def = find(tool);
      if (!def) return { ok: false, text: `${tool} has no handler J.O.B.S can call` };
      try {
        const text = sanitize(await def.run(input, o.deps), def.maxChars);
        return { ok: !FAILED.test(text), text };
      } catch (err) {
        return { ok: false, text: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
