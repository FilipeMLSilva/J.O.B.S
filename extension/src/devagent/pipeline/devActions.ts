// The Developer's `actions[]`: J.O.B.S validates, double-checks and EXECUTES them; the model never does. Each action is {tool, operation?, args, createRef}, where `createRef`
// points at the plan's `creates[]`. In this order, all in code:
//   1. the tool is in the sub-plan's territory (B8b `conductor/territory.ts`, the `plan-territory` hardline);
//   2. the tool and operation match that creates entry (and it is carried out once);
//   3. the args stay inside the entry's spec and playbook: the same environment, the same names, no other operation. This is the Planner's re-check, done deterministically;
//   4. a repo create (B9p): its spec is parsed strictly (provision/spec.ts); the approval and the fixed executor follow in the action ports (lmtools/devActionPorts.ts).
// Then the double checks through the EXISTING live paths (`ActionPorts.gate`: the AWS allow-list, which is empty by default so it asks the person, then the Planner check, prod always to the
// person; ITSM and Jira through their consent and funnel). Only when all of that says run does J.O.B.S call the tool (`ActionPorts.run`). Every action lands in the action record.
// A refused action goes BACK to Development with its reason (`back: true`): a writer re-entry that passes Self-Review again. The person's own "no" is final and is not sent back.
// `vscode`-free.

import type { ActionRecorder } from '../../runner/record.js';
import type { Territory } from '../conductor/territory.js';
import type { DevAction } from './developer.js';
import type { PlanCreate } from './planContract.js';
import { inputOfSpec, parseProvisionSpec } from '../../provision/spec.js';

export interface ActionScope {
  territory: Territory;
  /** The creates of this sub-plan with their 0-based index in `plan.creates` (`createRef`). */
  creates: { ref: number; create: PlanCreate }[];
  /** The run's ticket: every action is filed under it, whatever the model wrote. */
  key: string;
  /** The creates already carried out in this run (by index), across writer rounds: a create is never run twice. Filled when an action runs. */
  done?: Set<number>;
}

export type ActionGate =
  | { kind: 'run'; by: string }
  | { kind: 'refuse'; reason: string }
  /** The person decides (a Needs you gate). `settled` resolves with their answer; `take()` spends the approval (true once). */
  | { kind: 'wait'; text: string; settled: Promise<{ approved: boolean; reason?: string }>; take(): boolean };

export interface ActionPorts {
  /** The tool's EXISTING double checks. Never throws (an error is a refusal). */
  gate(tool: string, input: Record<string, unknown>): Promise<ActionGate>;
  /** Calls the tool. Only ever after `gate` said run. */
  run(tool: string, input: Record<string, unknown>): Promise<{ ok: boolean; text: string }>;
  record?: ActionRecorder;
}

export type ActionStatus = 'ran' | 'refused' | 'declined' | 'failed' | 'skipped';
export interface ActionReport {
  action: DevAction;
  status: ActionStatus;
  reason?: string;
  text?: string;
  /** Goes back to Development with `reason` (a refusal by the code or by a check). The person's "no" and a failed run do not. */
  back: boolean;
}

/** Keys of a tool input J.O.B.S sets or owns: the model's values for them are never passed on as they are. */
const RESERVED = new Set(['args', 'why', 'ticket', 'handoff', 'env', 'environment', 'region', 'confirmedByPerson']);
const NAME_OPTION = /^--(?:[a-z-]*-)?(?:name|cluster|service|task-definition|family|repository|identifier|arn|bucket|table|queue|topic|function|stack)s?$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const lc = (s: string): string => s.trim().toLowerCase();
const kebab = (op: string): string => op.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();

/** Every string and number in a spec, lowercased: the names the plan gives. */
function leaves(v: unknown, out: Set<string> = new Set()): Set<string> {
  if (typeof v === 'string') out.add(lc(v));
  else if (typeof v === 'number') out.add(String(v));
  else if (Array.isArray(v)) for (const x of v) leaves(x, out);
  else if (isObj(v)) for (const x of Object.values(v)) leaves(x, out);
  return out;
}

const specOf = (c: PlanCreate): Record<string, unknown> => (isObj(c.spec) ? c.spec : {});

/** Checks 3: the args against the create's spec and playbook. Returns the reason, or undefined. */
function checkArgs(a: DevAction, c: PlanCreate): string | undefined {
  const spec = specOf(c);
  const pb = c.playbook ?? {};
  const env = typeof a.args.env === 'string' ? a.args.env : typeof a.args.environment === 'string' ? a.args.environment : undefined;
  const planEnv = pb.environment?.trim() || (typeof spec.environment === 'string' ? spec.environment : undefined);
  if (planEnv) {
    if (env === undefined) return `the action must name the environment ${planEnv} (the plan's environment)`;
    if (lc(env) !== lc(planEnv)) return `the action's environment ${env}, but the plan's is ${planEnv}`;
  } else if (env !== undefined && typeof spec.environment === 'string' && lc(env) !== lc(spec.environment)) return `the action's environment ${env}, but the plan's is ${spec.environment}`;
  if (a.args.region !== undefined) {
    const planned = [spec.region, pb.region].filter((x): x is string => typeof x === 'string');
    if (typeof a.args.region !== 'string' || !planned.some((r) => lc(r) === lc(a.args.region as string))) return `region ${String(a.args.region).slice(0, 40)} is not in the plan (the plan names ${planned.length ? planned.join(', ') : 'no region'})`;
  }
  for (const [k, v] of Object.entries(a.args)) {
    if (RESERVED.has(k)) continue;
    const sv = spec[k];
    if (sv !== undefined && (typeof sv === 'string' || typeof sv === 'number') && (typeof v === 'string' || typeof v === 'number') && lc(String(v)) !== lc(String(sv))) return `${k} ${String(v).slice(0, 60)}, but the plan's spec says ${String(sv)}`;
  }
  if (a.tool === 'jobs_awsWrite') {
    const argv = a.args.args;
    if (!Array.isArray(argv) || !argv.every((x) => typeof x === 'string') || argv.length < 2) return "the action's args name no service and operation (args.args is the words after `aws`)";
    const [service, operation] = [argv[0] as string, argv[1] as string];
    const [planService, planOp] = (c.operation ?? '').split(':');
    if (!planOp || lc(service) !== lc(planService ?? '') || lc(operation) !== kebab(planOp)) return `the action runs ${service} ${operation}, the plan creates ${c.operation ?? '(no operation named)'}`;
    const listed = (pb.operations ?? '').split(/[,;\s]+/).map(lc).filter(Boolean);
    if (listed.length > 0 && !listed.includes(lc(c.operation ?? ''))) return `the playbook's operations (${pb.operations}) do not include ${c.operation}`;
    const names = leaves(c.spec);
    for (let i = 2; i < argv.length - 1; i++) {
      const opt = argv[i] as string;
      const val = argv[i + 1] as string;
      if (NAME_OPTION.test(opt) && !names.has(lc(val))) return `${val.slice(0, 60)} is not a name the plan's spec gives (${opt})`;
    }
  }
  return undefined;
}

type One = { ok: true; create: PlanCreate; input: Record<string, unknown> } | { ok: false; reason: string };

function checkOne(a: DevAction, scope: ActionScope, used: Set<number>): One {
  if (!scope.territory.allows(a.tool)) return { ok: false, reason: scope.territory.refusals().at(-1)?.reason ?? `plan-territory: ${a.tool} is outside the sub-plan's toolset` };
  const hit = scope.creates.find((c) => c.ref === a.createRef);
  if (!hit) return { ok: false, reason: `createRef ${a.createRef} is not one of this sub-plan's creates (it has ${scope.creates.length ? scope.creates.map((c) => c.ref).join(', ') : 'none'})` };
  const c = hit.create;
  if (c.tool !== a.tool) return { ok: false, reason: `createRef ${a.createRef} is a ${c.tool} create, not ${a.tool}` };
  if (c.operation) {
    if (!a.operation || lc(a.operation) !== lc(c.operation)) return { ok: false, reason: `operation ${a.operation ?? '(none)'} is not the plan's ${c.operation}` };
  } else if (a.operation) return { ok: false, reason: `operation ${a.operation} is not in the plan: the create names none` };
  if (used.has(a.createRef) || scope.done?.has(a.createRef)) return { ok: false, reason: `createRef ${a.createRef} was already carried out by an earlier action` };
  const bad = checkArgs(a, c);
  if (bad) return { ok: false, reason: bad };
  let input: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(a.args)) if (!RESERVED.has(k) || k === 'args' || k === 'env' || k === 'region' || k === 'environment') input[k] = v;
  if (a.tool === 'jobs_provisionRepo') {
    // B9p: the spec is parsed strictly here (an unknown field, a secret value, a bad visibility is refused with the reason). The approval and the executor come after, in the action ports.
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input)) if (k !== 'env' && k !== 'environment' && k !== 'region' && k !== 'args') own[k] = v;
    const parsed = parseProvisionSpec(own, { playbook: { name: c.playbook?.name, owner: c.playbook?.owner, visibility: c.playbook?.visibility } });
    if (!parsed.ok) return { ok: false, reason: parsed.reason };
    input = inputOfSpec(parsed.spec);
  }
  used.add(a.createRef);
  input.ticket = scope.key;
  input.why = typeof a.args.why === 'string' && a.args.why.trim() ? a.args.why.trim() : c.playbook?.why?.trim() || `The plan's ${c.kind}.`;
  return { ok: true, create: c, input };
}

export interface Validated {
  accepted: { action: DevAction; create: PlanCreate; input: Record<string, unknown> }[];
  refused: { action: DevAction; reason: string }[];
}

/** Steps 1 to 4, in order, for every action. Pure apart from the territory's own refusal record. */
export function validateActions(actions: readonly DevAction[], scope: ActionScope): Validated {
  const used = new Set<number>();
  const out: Validated = { accepted: [], refused: [] };
  for (const action of actions) {
    const r = checkOne(action, scope, used);
    if (r.ok) out.accepted.push({ action, create: r.create, input: r.input });
    else out.refused.push({ action, reason: r.reason });
  }
  return out;
}

const clip = (s: string, n = 240): string => (s.length <= n ? s : `${s.slice(0, n)}...`);

/** Validates each action, has it double-checked, executes it, records it. Sequential; never throws. A failed run skips the rest (they may depend on it). */
export async function executeActions(actions: readonly DevAction[], scope: ActionScope, ports: ActionPorts): Promise<ActionReport[]> {
  const used = new Set<number>();
  const reports: ActionReport[] = [];
  const rec = async (a: DevAction, input: unknown, outcome: 'ok' | 'refused' | 'error', result: string): Promise<void> => {
    try {
      await ports.record?.append({ action: `action:${a.tool}`, inputs: JSON.stringify(input ?? a), tool: a.tool, outcome, result: clip(result) });
    } catch {
      /* the record never stops a run */
    }
  };
  let failed = false;
  for (const action of actions) {
    if (failed) {
      reports.push({ action, status: 'skipped', reason: 'an earlier action failed, so this one was not run', back: false });
      await rec(action, action.args, 'refused', 'skipped: an earlier action failed');
      continue;
    }
    const v = checkOne(action, scope, used);
    if (!v.ok) {
      reports.push({ action, status: 'refused', reason: v.reason, back: true });
      await rec(action, action.args, 'refused', v.reason);
      continue;
    }
    let gate: ActionGate;
    try {
      gate = await ports.gate(action.tool, v.input);
    } catch (err) {
      gate = { kind: 'refuse', reason: `the double check failed (${err instanceof Error ? err.message : String(err)})` };
    }
    if (gate.kind === 'refuse') {
      reports.push({ action, status: 'refused', reason: gate.reason, back: true });
      await rec(action, v.input, 'refused', gate.reason);
      continue;
    }
    if (gate.kind === 'wait') {
      const answer = await gate.settled.catch((err: unknown) => ({ approved: false, reason: err instanceof Error ? err.message : String(err) }));
      if (!answer.approved) {
        const reason = answer.reason ?? 'the person refused it';
        reports.push({ action, status: 'declined', reason, back: false });
        await rec(action, v.input, 'refused', `declined: ${reason}`);
        continue;
      }
      if (!gate.take()) {
        const reason = "the person's approval was already used or has lapsed";
        reports.push({ action, status: 'refused', reason, back: true });
        await rec(action, v.input, 'refused', reason);
        continue;
      }
    }
    let ran: { ok: boolean; text: string };
    try {
      ran = await ports.run(action.tool, v.input);
    } catch (err) {
      ran = { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
    if (ran.ok) {
      scope.done?.add(action.createRef);
      reports.push({ action, status: 'ran', text: ran.text, back: false });
      await rec(action, v.input, 'ok', ran.text);
    } else {
      failed = true;
      reports.push({ action, status: 'failed', reason: ran.text, back: false });
      await rec(action, v.input, 'error', ran.text);
    }
  }
  return reports;
}

/** What Development is told when actions were refused or failed: one line each, with the reason. Empty when nothing needs saying. */
export function actionFeedback(reports: readonly ActionReport[]): string {
  const lines = reports
    .filter((r) => r.status === 'refused' || r.status === 'failed' || r.status === 'declined')
    .map((r) => `- ${r.action.tool}${r.action.operation ? ` ${r.action.operation}` : ''} (createRef ${r.action.createRef}): ${r.status === 'refused' ? 'REFUSED' : r.status === 'failed' ? 'FAILED' : 'the person said no'}: ${clip(r.reason ?? '', 400)}`);
  return lines.length ? `J.O.B.S did not run these actions of yours:\n${lines.join('\n')}` : '';
}
