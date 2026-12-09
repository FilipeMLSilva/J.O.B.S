// The runner's `call`. ONE model request, no tools, a JSON answer (the shape the pipeline already uses where it is proven). The agent file is rendered
// into the prompt as its instructions; the contract's ONE input builder builds the rest. Order, and why:
//   1. kill switch   (floor `kill-switch`): while it is engaged nothing is sent;
//   2. secret scan   (floor `secrets-stay-local`): a probable secret stops the call before it leaves;
//   3. ask           through the existing model routing (the host's `ask` port), with the contract's recommended role;
//   4. parse         the answer against the contract's output schema: a malformed answer is REFUSED, never partly used;
//   5. verify        the contract's deterministic checks, each finding through `hardlines.check`: Enforce refuses, Warn is an amber line and a count and the call goes on.
// Never throws. Every step appends to the action record when one is given. `vscode`-free.

import { CreditCapError } from '../budget/credits.js';
import { hardlines } from '../hardlines/index.js';
import type { ActionContract, Finding, ModelRole, RunCtx } from '../contract/types.js';
import { ActionRecorder, estimateTokens, type ActionPart } from './record.js';

export interface CallAnswer {
  text: string;
  /** The model that answered. */
  model?: string;
  /** It fell back (the wanted model was not available). */
  note?: string;
  tokensIn?: number;
  tokensOut?: number;
}

export interface CallPorts {
  /** Sends the prompt through the model routing. `role` is the contract's recommended model role (a person's own pick still wins in the router). */
  ask(prompt: string, meta: { role: ModelRole; slot: string }): Promise<CallAnswer>;
  /** Is a probable secret in this text? (The sidecar's scan.) */
  scan(text: string): Promise<boolean>;
  /** The kill switch's reason while it is engaged, else undefined. */
  killed?: () => string | undefined;
  record?: ActionRecorder;
}

export type CallFailure = 'killed' | 'secret' | 'ask-failed' | 'malformed' | 'refused';

/** The error code a failure carries when the model call was refused by a credit cap (a `CreditCapError`, recognised by its TYPE, never by its words). */
export const CREDIT_CAP_CODE = 'credit-cap';
export const codeOf = (e: unknown): { code: typeof CREDIT_CAP_CODE } | Record<string, never> => (e instanceof CreditCapError ? { code: CREDIT_CAP_CODE } : {});

export type CallResult<O> =
  | { ok: true; value: O; model?: string; note?: string; /** Warn-mode findings: each one already wrote its amber line and was counted. */ warned: Finding[] }
  | { ok: false; kind: CallFailure; reason: string; code?: typeof CREDIT_CAP_CODE; model?: string; note?: string; findings?: Finding[] };

export interface CallOptions {
  /** The agent file's text, rendered as the instructions before the contract's own input. */
  instructions?: string;
  /** The action id in the record (default: the contract id). */
  action?: string;
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The prompt: the agent file's instructions (if any), then the contract's input. With no instructions it is EXACTLY the input builder's text. */
export function renderPrompt(contract: Pick<ActionContract<never, unknown>, 'inputs'>, input: never, instructions?: string): string {
  const body = (contract.inputs as (i: unknown) => string)(input);
  return instructions && instructions.trim() ? `${instructions.trim()}\n\n${body}` : body;
}

export async function runCall<I, O>(contract: ActionContract<I, O>, input: I, ports: CallPorts, ctx: RunCtx, opts: CallOptions = {}): Promise<CallResult<O>> {
  const action = opts.action ?? contract.id;
  const prompt = renderPrompt(contract as ActionContract<never, unknown>, input as never, opts.instructions);
  const rec = (e: ActionPart): Promise<unknown> | undefined => ports.record?.append({ ...e, action, inputs: prompt });
  const killed = ports.killed?.();
  if (killed !== undefined) {
    await rec({ outcome: 'killed', result: killed });
    return { ok: false, kind: 'killed', reason: killed };
  }
  try {
    if (await ports.scan(prompt)) {
      await rec({ outcome: 'refused', result: 'a probable secret is in the text: nothing was sent' });
      return { ok: false, kind: 'secret', reason: 'a probable secret is in the text, so nothing was sent to the model' };
    }
  } catch (err) {
    await rec({ outcome: 'error', result: msg(err) });
    return { ok: false, kind: 'ask-failed', reason: msg(err) };
  }
  let answer: CallAnswer;
  try {
    answer = await ports.ask(prompt, { role: contract.recommendedModel, slot: contract.id });
  } catch (err) {
    await rec({ outcome: 'error', result: msg(err) });
    return { ok: false, kind: 'ask-failed', reason: msg(err), ...codeOf(err) };
  }
  const meta = { ...(answer.model ? { model: answer.model } : {}), ...(answer.note ? { note: answer.note } : {}) };
  const tokens = { tokensIn: answer.tokensIn ?? estimateTokens(prompt), tokensOut: answer.tokensOut ?? estimateTokens(answer.text) };
  const parsed = contract.output.parse(answer.text);
  if (!parsed.ok) {
    await rec({ ...(answer.model ? { model: answer.model } : {}), ...tokens, outcome: 'malformed', result: parsed.error });
    return { ok: false, kind: 'malformed', reason: parsed.error, ...meta };
  }
  const refused: Finding[] = [];
  const warned: Finding[] = [];
  for (const f of await contract.verify(parsed.value, ctx)) (hardlines.check(f.check, f.text) === 'warn' ? warned : refused).push(f);
  if (refused.length > 0) {
    await rec({ ...(answer.model ? { model: answer.model } : {}), ...tokens, outcome: 'refused', result: refused.map((f) => `${f.check}: ${f.text}`).join('; ') });
    return { ok: false, kind: 'refused', reason: refused.map((f) => f.text).join('; '), findings: refused, ...meta };
  }
  await rec({ ...(answer.model ? { model: answer.model } : {}), ...tokens, outcome: warned.length > 0 ? 'warned' : 'ok', result: warned.length > 0 ? warned.map((f) => `${f.check}: ${f.text}`).join('; ') : 'answer accepted' });
  return { ok: true, value: parsed.value, warned, ...meta };
}
