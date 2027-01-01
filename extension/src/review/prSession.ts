//

import { hasProvenanceMarker } from '../provenance/marker.js';
import { jsonSchema } from '../contract/schema.js';
import type { ActionContract, Capability, Finding as ContractFinding } from '../contract/types.js';
import type { ChecksRunResult } from '../devagent/pipeline/checks.js';
import { hardlines } from '../hardlines/index.js';
import { runSession, type SessionModelPort, type SessionResult } from '../runner/session.js';
import type { ActionRecorder } from '../runner/record.js';
import { diffPaths, type CheckoutReader } from './checkout.js';
import { parsePass, proposedOf, type DeepPr, type DeepReviewPorts, type PassResult, type PrReview } from './deepReview.js';
import { buildReviewInput, renderReviewInput, type ReviewInput } from './input.js';
import { CATALOGUE } from '../contract/catalogue.js';
import { REVIEW_TOOL_IDS, reviewToolPort } from './reviewTools.js';

// ---------------------------------------------------------------------------------------------------------------- ownership and capabilities

export type PrOwnership = 'own' | 'jobs' | 'foreign';

/**
 * Whose pull request it is: the person's own (the author is the signed-in user), one J.O.B.S delivered (its provenance marker closes the description), or
 * foreign. Anything that cannot be shown is foreign: the safe answer.
 */
export function prOwnership(x: { author?: string; me?: string; body?: string }): PrOwnership {
  const me = (x.me ?? '').trim().toLowerCase();
  const author = (x.author ?? '').trim().toLowerCase();
  if (me !== '' && author !== '' && me === author) return 'own';
  if (x.body && hasProvenanceMarker(x.body)) return 'jobs';
  return 'foreign';
}

const READ_CAPABILITIES: Capability[] = ['read.worktree', 'search.worktree', 'callgraph', 'read.ticket', 'read.research', 'submit'];

/**
 * The review session's capabilities. `run.checks` only when the code is the person's or J.O.B.S's (hardline `no-foreign-code-exec`); with the rule on Warn it is
 * granted anyway, with the amber line and the count.
 */
export function prReviewCapabilities(ownership: PrOwnership, where = 'a read-only review session was asked for run.checks on a pull request that is not yours or J.O.B.S\'s'): Capability[] {
  const caps = [...READ_CAPABILITIES];
  if (ownership !== 'foreign') caps.push('run.checks');
  else if (hardlines.check('no-foreign-code-exec', where) === 'warn') caps.push('run.checks');
  return caps;
}

// ---------------------------------------------------------------------------------------------------------------- the instructions

export const PR_MODE_HEADING = '## PR mode (the in-depth review\'s read-only session)';

/** The agent file's "PR mode" section: the instructions of the review session. Undefined when it is not there. */
export function prModeInstructions(agentFile: string): string | undefined {
  const lines = agentFile.replace(/\r\n/g, '\n').split('\n');
  const at = lines.findIndex((l) => /^## PR mode/.test(l));
  if (at < 0) return undefined;
  const rest = lines.slice(at + 1);
  const end = rest.findIndex((l) => /^## /.test(l));
  const text = (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
  return text || undefined;
}

// ---------------------------------------------------------------------------------------------------------------- the contract

export interface PrSessionRequest {
  key: string;
  pr: DeepPr;
  ticket: { title: string; description: string };
  /** `ACC-n: text` lines from `acceptanceFor`. */
  criteria: string[];
  /** The approved plan, when the ticket has one. */
  plan?: string;
  research: string;
  diff: string;
  /** Confined to the kept worktree. */
  reader: CheckoutReader;
  ownership: PrOwnership;
  /** What GitHub's CI says about the head (the evidence carries it); the only check results a foreign review gets. */
  ci?: string;
  /** Runs the repository's configured checks in the worktree (the F1a inspector runs inside). Only ever offered where the rule allows. */
  runChecks?: () => Promise<ChecksRunResult>;
}

export interface PrSessionPorts {
  model: SessionModelPort;
  scan(text: string): Promise<boolean>;
  instructions: string;
  killed?: () => string | undefined;
  record?: ActionRecorder;
  now?: () => number;
}

export type PrSessionOutcome =
  | { ok: true; pass: PassResult; proposed: NonNullable<PrReview['proposed']>; floorRead: string[]; turns: number; toolCalls: number; tokens: number }
  | { ok: false; reason: string; outcome: string };

export const PR_REVIEW_LIMITS = { maxTurns: 30, maxToolCalls: 45, maxTokens: 400_000, wallMs: 20 * 60_000 } as const;

const SUBMIT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    criteria: { type: 'array', items: { type: 'object', properties: { acc: { type: 'string' }, verdict: { type: 'string', enum: ['met', 'not met', 'partly', 'unclear'] }, evidence: { type: 'string', description: 'path:line what the code does there' }, reason: { type: 'string' } }, required: ['acc', 'verdict'] } },
    findings: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, line: { type: 'number' }, severity: { type: 'string', enum: ['blocking', 'minor'] }, text: { type: 'string' } }, required: ['file', 'severity', 'text'] } },
    intent: { type: 'object', properties: { match: { type: 'string', enum: ['yes', 'partly', 'no', 'unclear'] }, summary: { type: 'string' } } },
    edgeCases: { type: 'array', items: { type: 'string' } },
  },
  required: ['criteria', 'findings'],
};

const record = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** Reads the submission: the shape, then the same strict criteria rules the model-pass parser has (met needs file:line, a missing criterion is unclear). The model has no overall verdict to give. */
function readSubmission(v: unknown, criteria: readonly string[]): PassResult | string {
  const o = record(v);
  if (!o || !Array.isArray(o.criteria) || !Array.isArray(o.findings)) return 'the submission needs "criteria" and "findings" arrays';
  const findings: Record<string, unknown>[] = [];
  for (const raw of o.findings) {
    const f = record(raw);
    if (!f || typeof f.file !== 'string' || f.file.trim() === '' || typeof f.text !== 'string' || f.text.trim() === '') return 'every finding needs a "file" and a "text" (and a "severity" and, when you can, a "line")';
    findings.push({ severity: f.severity, file: f.file, line: f.line, problem: f.text, impact: '', fix: '' });
  }
  try {
    return parsePass(JSON.stringify({ criteria: o.criteria, findings, intent: o.intent, edgeCases: o.edgeCases }), criteria);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

const EVIDENCE_AT = /((?:[\w.-]+\/)*[\w.-]*\.[A-Za-z0-9]+):(\d+)/g;

export function prReviewContract(req: PrSessionRequest, capabilities: Capability[], built: ReviewInput): ActionContract<ReviewInput, PassResult> {
  const lineCounts = new Map<string, number | undefined>();
  const linesOf = async (path: string): Promise<number | undefined> => {
    const p = path.replace(/^\.\//, '');
    if (!lineCounts.has(p)) {
      const v = await req.reader.view(p, 2_000_000);
      lineCounts.set(p, v.ok ? v.content.split(/\r?\n/).length - (v.content.endsWith('\n') ? 1 : 0) : undefined);
    }
    return lineCounts.get(p);
  };
  const cite = async (path: string, line: number | undefined, out: ContractFinding[]): Promise<void> => {
    const n = await linesOf(path);
    if (n === undefined) out.push({ check: 'cited-location-exists', text: `${path} is not in the worktree (cite a file you read, by its path from the worktree root).` });
    else if (line !== undefined && (line < 1 || line > n)) out.push({ check: 'cited-location-exists', text: `${path} has ${n} lines, so line ${line} does not exist.` });
  };
  return {
    id: 'review',
    version: 1,
    kind: 'session',
    inputs: (i) => [renderReviewInput(i), ...(req.ci ? [`GitHub CI results for the head commit (${req.ownership === 'foreign' ? "this pull request is not yours, so its code is not run here: these are its checks" : 'for reference'}):`, '```ci', req.ci.replace(/```/g, "'''").slice(0, 3000), '```'] : [])].join('\n'),
    capabilities,
    output: jsonSchema<PassResult>((v) => readSubmission(v, req.criteria), SUBMIT_SCHEMA),
    async verify(pass) {
      const out: ContractFinding[] = [];
      for (const c of pass.criteria) for (const m of c.evidence.matchAll(EVIDENCE_AT)) await cite(m[1]!, Number(m[2]), out);
      for (const f of pass.findings) if (f.file !== '(configured checks)') await cite(f.file, f.line, out);
      return out;
    },
    gates: [],
    writes: [],
    limits: { ...PR_REVIEW_LIMITS },
    recommendedModel: 'review',
  };
}

// ---------------------------------------------------------------------------------------------------------------- the floor, as read

/** The callers and callees the CODE put in the first message, as short lines (`caller: path (around line n)`, `callee: path (name, level n)`). */
export function floorRead(built: ReviewInput): string[] {
  const out: string[] = [];
  for (const g of built.graph) {
    if (g.title.startsWith("The callers' code")) for (const m of g.text.matchAll(/^(\S+) \(around line (\d+)\)$/gm)) out.push(`caller: ${m[1]} (around line ${m[2]})`);
    const level = /^Callees, level (\d+)/.exec(g.title);
    if (level) for (const m of g.text.matchAll(/^(\S+) \((\S+?):(\d+)\)$/gm)) out.push(`callee: ${m[2]} (${m[1]}, level ${level[1]})`);
  }
  return [...new Set(out)];
}

export async function reviewPrSession(req: PrSessionRequest, ports: PrSessionPorts): Promise<PrSessionOutcome> {
  const capabilities = prReviewCapabilities(req.ownership, `${req.pr.repo}#${req.pr.number}: a review session asked for run.checks on a pull request that is not yours or J.O.B.S's`);
  const built = await buildReviewInput({
    key: req.key,
    title: req.ticket.title,
    description: req.ticket.description,
    diff: req.diff,
    files: diffPaths(req.diff),
    roots: [{ reader: req.reader }],
    criteria: req.criteria,
    ...(req.plan ? { plan: req.plan } : {}),
  });
  const floor = floorRead(built);
  const contract = prReviewContract(req, capabilities, built);
  const toolPort = reviewToolPort({
    reader: req.reader,
    ticket: async () => `${req.key}: ${req.ticket.title}\n\n${req.ticket.description}\n\nAcceptance criteria:\n${req.criteria.join('\n')}`,
    research: async () => req.research,
    ...(capabilities.includes('run.checks') && req.runChecks ? { runChecks: req.runChecks } : {}),
    ...(req.ci ? { ci: req.ci } : {}),
  });
  if (ports.record) {
    const callers = floor.filter((f) => f.startsWith('caller: ')).map((f) => f.slice(8).replace(/ \(around line \d+\)/, ''));
    const callees = floor.filter((f) => f.startsWith('callee: ')).map((f) => f.slice(8).replace(/ \(.*$/, ''));
    await ports.record.append({ action: 'review', inputs: `${req.key} ${req.pr.repo}#${req.pr.number}`, tool: 'floor', outcome: 'ok', result: `read in the first message: callers: ${[...new Set(callers)].join('; ') || 'none'}; callees: ${[...new Set(callees)].join('; ') || 'none'}` });
  }
  const r: SessionResult<PassResult> = await runSession(
    contract,
    built,
    ports.instructions,
    { model: ports.model, tools: toolPort, catalogue: CATALOGUE.filter((e) => REVIEW_TOOL_IDS.includes(e.id)), scan: ports.scan, ...(ports.killed ? { killed: ports.killed } : {}), ...(ports.record ? { record: ports.record } : {}), ...(ports.now ? { now: ports.now } : {}) },
    { runId: `${req.key}-${req.pr.number}`, ticket: req.key, repo: req.pr.repo },
  );
  if (!r.ok || !r.value) return { ok: false, reason: r.reason ?? r.outcome, outcome: r.outcome };
  return { ok: true, pass: r.value, proposed: proposedOf(r.value.criteria, r.value.findings), floorRead: floor, turns: r.turns, toolCalls: r.toolCalls, tokens: r.tokens };
}

// ---------------------------------------------------------------------------------------------------------------- the engine's port

export interface PrSessionDeps {
  /** The review-role model as a session port (production: runner/sessionVscode.ts `lmSessionModel`). Undefined: none is up. */
  model(ctx: { repo: string; number?: number }): Promise<SessionModelPort | undefined>;
  /** The Review agent file's PR section (see `prModeInstructions`). Undefined: it could not be read. */
  instructions(): Promise<string | undefined>;
  scan(text: string): Promise<boolean>;
  killed?: () => string | undefined;
  /** The run's action record (`actions.jsonl`). */
  recorder?: (key: string, pr: DeepPr) => ActionRecorder | undefined;
  trace(line: string): void;
}

/** `DeepReviewPorts.sessionReview`: reads the evidence's KEPT worktree through the read-only session. Never throws. */
export function createPrSessionReviewer(deps: PrSessionDeps): NonNullable<DeepReviewPorts['sessionReview']> {
  return async (x) => {
    try {
      const kept = x.evidence.kept;
      if (!kept) return { ok: false, reason: 'no worktree was kept for the session' };
      const model = await deps.model({ repo: x.pr.repo, number: x.pr.number }); // The host resolves Review's step pick for this repo (review/sessionModel.ts)
      if (!model) return { ok: false, reason: 'the model services are not up yet' };
      const instructions = await deps.instructions();
      if (!instructions) return { ok: false, reason: 'the PR mode section of agents/jobs-review.agent.md could not be read' };
      const ownership = x.evidence.ownership ?? 'foreign';
      const record = deps.recorder?.(x.key, x.pr);
      const out = await reviewPrSession(
        { key: x.key, pr: x.pr, ticket: x.ticket, criteria: x.criteria, ...(x.plan ? { plan: x.plan } : {}), research: x.research, diff: x.diff, reader: kept.reader, ownership, ...(x.evidence.ciText ? { ci: x.evidence.ciText } : {}), ...(kept.runChecks ? { runChecks: kept.runChecks } : {}) },
        { model, scan: deps.scan, instructions, ...(deps.killed ? { killed: deps.killed } : {}), ...(record ? { record } : {}) },
      );
      deps.trace(`[jobs-review] ${x.pr.repo}#${x.pr.number}: read-only session (${ownership}): ${out.ok ? `${out.turns} turns, ${out.toolCalls} tool calls, ${out.tokens} tokens` : `stopped (${out.outcome})`}`);
      return out.ok ? { ok: true, pass: out.pass, floorRead: out.floorRead } : { ok: false, reason: out.reason };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
  };
}
