// The runner's `session`: a READ-ONLY tool loop run by J.O.B.S itself, through `vscode.lm` `sendRequest` with tools, behind a port (`SessionModelPort`)
// so tests script it. The rules, each tested:
//   - the tools are ONLY `toolsFor(contract.capabilities)` (contract/resolver.ts): the model is offered nothing else, and a call to anything else is REFUSED, recorded,
//     answered with the refusal, and the loop goes on;
//   - it finishes on `jobs_submit`, whose input schema is the contract's output schema; the submission is validated and verified (hardlines.check) like a `call`;
//   - the limits (maxTurns, maxToolCalls, maxTokens, wallMs) end it with the outcome "stopped: <limit>" (for Needs you), never as a silent pass;
//   - the kill switch (floor `kill-switch`) stops it at the next turn;
//   - no session contract may hold a write capability or `edit.worktree` in refused before anything is sent;
//   - text the model is given is secret-scanned first (floor `secrets-stay-local`): a tool result with a probable secret is withheld, the prompt is never sent.
// Every turn and every tool call appends to the action record. Never throws. `vscode`-free (the editor adapter is sessionVscode.ts).

import type { CatalogueEntry } from '../contract/catalogue.js';
import { checkCapabilities, toolsFor } from '../contract/resolver.js';
import { WRITE_CAPABILITIES, type ActionContract, type Finding, type RunCtx } from '../contract/types.js';
import { hardlines } from '../hardlines/index.js';
import { estimateTokens, type ActionPart, type ActionRecorder } from './record.js';

export const SUBMIT_TOOL = 'jobs_submit';
export const TOOL_RESULT_MAX = 3000;

export interface ToolOffer {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface TranscriptItem {
  role: 'user' | 'assistant' | 'tool';
  text: string;
  /** assistant: the tool calls it made; tool: the call this answers. */
  callId?: string;
  toolName?: string;
  toolInput?: unknown;
}

export interface SessionToolCall {
  callId: string;
  name: string;
  input: unknown;
}

export interface SessionTurn {
  text?: string;
  toolCalls: SessionToolCall[];
  tokensIn?: number;
  tokensOut?: number;
  model?: string;
}

/** One model request WITH tools. Production: sessionVscode.ts over `LanguageModelChat.sendRequest`; tests: a script. */
export interface SessionModelPort {
  send(req: { instructions: string; transcript: readonly TranscriptItem[]; tools: readonly ToolOffer[] }): Promise<SessionTurn>;
}

/** Runs a granted tool. Production: the J.O.B.S tool of that name (through `vscode.lm.invokeTool`, so the guards run again). */
export interface SessionToolPort {
  /** Description and input schema of a tool that is not one of the runner's own (the editor's tool list). */
  describe?(name: string): { description?: string; inputSchema?: Record<string, unknown> } | undefined;
  invoke(name: string, input: unknown): Promise<string>;
}

export interface SessionPorts {
  model: SessionModelPort;
  tools: SessionToolPort;
  scan(text: string): Promise<boolean>;
  killed?: () => string | undefined;
  record?: ActionRecorder;
  now?: () => number;
  /** Tests narrow the catalogue; production uses the real one. */
  catalogue?: readonly CatalogueEntry[];
}

export type SessionOutcome = 'submitted' | `stopped: ${'maxTurns' | 'maxToolCalls' | 'maxTokens' | 'wallMs' | 'kill switch'}` | 'refused' | 'error';

export interface SessionResult<O> {
  ok: boolean;
  outcome: SessionOutcome;
  value?: O;
  reason?: string;
  warned: Finding[];
  turns: number;
  toolCalls: number;
  /** Calls to a tool outside the grant, each refused and recorded. */
  refusedCalls: { name: string }[];
  tokens: number;
  findings?: Finding[];
}

/** Why a contract may not run as a 2.5.0 session, or undefined. Used by `runSession` and tested alone. */
export function sessionContractProblem(contract: Pick<ActionContract<never, unknown>, 'kind' | 'capabilities' | 'id'>): string | undefined {
  if (contract.kind !== 'session') return `the ${contract.id} contract is a ${contract.kind}, not a session`;
  try {
    checkCapabilities(contract.capabilities);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  const writes = contract.capabilities.filter((c) => (WRITE_CAPABILITIES as readonly string[]).includes(c));
  if (writes.length > 0) return `a session may not hold a write capability in 2.5.0 (${writes.join(', ')}): sessions read, writers edit`;
  return undefined;
}

const cap = (s: string, n = TOOL_RESULT_MAX): string => (s.length <= n ? s : `${s.slice(0, n)}\n[shortened to ${n} characters]`);
const fileOf = (input: unknown): string | undefined => {
  const p = input && typeof input === 'object' ? (input as { path?: unknown; file?: unknown }).path ?? (input as { file?: unknown }).file : undefined;
  return typeof p === 'string' ? p : undefined;
};

export async function runSession<I, O>(contract: ActionContract<I, O>, input: I, instructions: string, ports: SessionPorts, ctx: RunCtx): Promise<SessionResult<O>> {
  const now = ports.now ?? Date.now;
  const started = now();
  const prompt = `${instructions.trim()}\n\n${contract.inputs(input)}`.trim();
  const result = (r: Partial<SessionResult<O>> & Pick<SessionResult<O>, 'ok' | 'outcome'>): SessionResult<O> => ({ warned: [], turns, toolCalls, refusedCalls, tokens, ...r });
  let turns = 0;
  let toolCalls = 0;
  let tokens = 0;
  const refusedCalls: { name: string }[] = [];
  const rec = (e: ActionPart): Promise<unknown> | undefined => ports.record?.append({ ...e, action: contract.id, inputs: prompt });

  const problem = sessionContractProblem(contract as ActionContract<never, unknown>);
  if (problem) {
    await rec({ outcome: 'refused', result: problem });
    return result({ ok: false, outcome: 'refused', reason: problem });
  }
  const grant = toolsFor(contract.capabilities, ports.catalogue);
  const offers: ToolOffer[] = grant.map((e) => {
    if (e.id === SUBMIT_TOOL) return { name: e.id, description: e.description ?? 'Finish with the answer.', inputSchema: contract.output.json ?? { type: 'object' } };
    const d = ports.tools.describe?.(e.id);
    return { name: e.id, description: d?.description ?? e.description ?? e.id, inputSchema: d?.inputSchema ?? e.inputSchema ?? { type: 'object' } };
  });
  const granted = new Set(offers.map((o) => o.name));

  try {
    if (await ports.scan(prompt)) {
      await rec({ outcome: 'refused', result: 'a probable secret is in the text: nothing was sent' });
      return result({ ok: false, outcome: 'refused', reason: 'a probable secret is in the text, so nothing was sent to the model' });
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    await rec({ outcome: 'error', result: reason });
    return result({ ok: false, outcome: 'error', reason });
  }

  const transcript: TranscriptItem[] = [{ role: 'user', text: prompt }];
  const stop = async (limit: 'maxTurns' | 'maxToolCalls' | 'maxTokens' | 'wallMs' | 'kill switch', detail: string): Promise<SessionResult<O>> => {
    const outcome = `stopped: ${limit}` as const;
    await rec({ outcome, result: detail });
    return result({ ok: false, outcome, reason: detail });
  };

  for (;;) {
    const killed = ports.killed?.();
    if (killed !== undefined) return stop('kill switch', killed);
    if (now() - started >= contract.limits.wallMs) return stop('wallMs', `the session ran ${contract.limits.wallMs} ms`);
    if (turns >= contract.limits.maxTurns) return stop('maxTurns', `${turns} turns without a submission`);
    if (tokens >= contract.limits.maxTokens) return stop('maxTokens', `${tokens} tokens used`);

    let turn: SessionTurn;
    try {
      turn = await ports.model.send({ instructions: instructions.trim(), transcript, tools: offers });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      await rec({ outcome: 'error', result: reason });
      return result({ ok: false, outcome: 'error', reason });
    }
    turns += 1;
    const tin = turn.tokensIn ?? estimateTokens(transcript.map((t) => t.text).join('\n'));
    const tout = turn.tokensOut ?? estimateTokens(turn.text ?? JSON.stringify(turn.toolCalls));
    tokens += tin + tout;
    await rec({ ...(turn.model ? { model: turn.model } : {}), outcome: 'ok', result: `turn ${turns}: ${turn.toolCalls.length} tool call(s)`, tokensIn: tin, tokensOut: tout });
    transcript.push({ role: 'assistant', text: turn.text ?? '' });

    if (turn.toolCalls.length === 0) {
      transcript.push({ role: 'user', text: `Finish by calling ${SUBMIT_TOOL} with your answer.` });
      continue;
    }
    for (const call of turn.toolCalls) {
      if (toolCalls >= contract.limits.maxToolCalls) return stop('maxToolCalls', `${toolCalls} tool calls used`);
      toolCalls += 1;
      const answer = (text: string): void => void transcript.push({ role: 'tool', text, callId: call.callId, toolName: call.name, toolInput: call.input });
      if (!granted.has(call.name)) {
        refusedCalls.push({ name: call.name });
        const why = `"${call.name}" is not a tool this session was given, so it was not run.`;
        await rec({ tool: call.name, outcome: 'refused', result: why });
        answer(why);
        continue;
      }
      if (call.name === SUBMIT_TOOL) {
        const parsed = contract.output.validate ? contract.output.validate(call.input) : contract.output.parse(JSON.stringify(call.input ?? {}));
        if (!parsed.ok) {
          await rec({ tool: call.name, outcome: 'malformed', result: parsed.error });
          answer(`The submission was refused: ${parsed.error} Submit again with a valid answer.`);
          continue;
        }
        const refused: Finding[] = [];
        const warned: Finding[] = [];
        for (const f of await contract.verify(parsed.value, ctx)) (hardlines.check(f.check, f.text) === 'warn' ? warned : refused).push(f);
        if (refused.length > 0) {
          await rec({ tool: call.name, outcome: 'refused', result: refused.map((f) => `${f.check}: ${f.text}`).join('; ') });
          answer(`The submission was refused: ${refused.map((f) => f.text).join('; ')} Submit again.`);
          continue;
        }
        await rec({ tool: call.name, outcome: 'submitted', result: 'answer accepted' });
        return result({ ok: true, outcome: 'submitted', value: parsed.value, warned });
      }
      let text: string;
      try {
        text = cap(await ports.tools.invoke(call.name, call.input));
        if (await ports.scan(text)) text = '[withheld: a probable secret is in this result]';
        await rec({ tool: call.name, ...(fileOf(call.input) !== undefined ? { file: fileOf(call.input)! } : {}), outcome: 'ok', result: text });
      } catch (err) {
        text = `The tool failed: ${err instanceof Error ? err.message : String(err)}`;
        await rec({ tool: call.name, ...(fileOf(call.input) !== undefined ? { file: fileOf(call.input)! } : {}), outcome: 'error', result: text });
      }
      answer(text);
    }
  }
}
