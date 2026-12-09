// The headless host's approval surface: the same question the editor puts in a modal popup, asked in the terminal.
// A person types `y` and Enter to approve; anything else, or the end of input, DECLINES. There is no flag,
// environment variable or config key that answers for the person: a run with no one at the keyboard (or with
// stdin closed) declines every approval, and the work it asked about stays uncommitted. Tools that drive the
// terminal (a test harness) answer the same prompt through stdin, exactly as a person would.
//
// The wire format is plain lines on stderr so a person (or a program watching the stream) can follow it:
//   [jobs-approval] <title>
//   [jobs-approval]   <detail line>...
//   [jobs-approval] approve? type y and Enter to approve; anything else declines
// and one line is read from stdin.

import * as readline from 'node:readline';
import { parseAnswerInput, STEP_LABEL, type GateRegistry, type PendingGate } from '../../extension/src/devagent/pipeline/gates.js';

export const APPROVAL_TAG = '[jobs-approval]';

export interface ApprovalPort {
  /** True only for an explicit "y" / "yes". */
  confirm(title: string, detail: string, approveLabel: string): Promise<boolean>;
  /** A pipeline question with a third choice. `chat` in place of y leaves the gate pending and returns 'chat'. */
  confirmOrChat?(title: string, detail: string, approveLabel: string): Promise<boolean | 'chat'>;
  /** "Answer in chat" in a terminal: the pending gate is answered by a line `gate {json}` shaped like the `jobs_answerGate` tool's input. */
  answerInChat?(gate: PendingGate, registry: GateRegistry): Promise<void>;
  /** Lets go of stdin, so the process can exit when the run is over even though the terminal's stdin stays open. */
  dispose?(): void;
}

/** Reads one answer line at a time from a stream; the end of the stream answers every later question with "no". */
export class LineReader {
  private readonly lines: string[] = [];
  private waiting: ((line: string | undefined) => void)[] = [];
  private closed = false;
  private readonly rl: readline.Interface;

  constructor(private readonly input: NodeJS.ReadableStream) {
    const rl = readline.createInterface({ input, terminal: false });
    this.rl = rl;
    rl.on('line', (line) => {
      const w = this.waiting.shift();
      if (w) w(line);
      else this.lines.push(line);
    });
    rl.on('close', () => {
      this.closed = true;
      for (const w of this.waiting.splice(0)) w(undefined);
    });
  }

  /** Stops reading and stops holding the process open: a flowing stdin keeps Node alive for as long as it stays open. */
  close(): void {
    this.rl.close();
    this.input.pause?.();
    (this.input as { unref?: () => void }).unref?.();
  }

  next(): Promise<string | undefined> {
    const queued = this.lines.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(undefined);
    return new Promise((resolve) => this.waiting.push(resolve));
  }
}

export class TerminalApprovals implements ApprovalPort {
  private reader: LineReader | undefined;

  constructor(
    private readonly write: (line: string) => void,
    private readonly input: () => NodeJS.ReadableStream = () => process.stdin,
  ) {}

  async confirm(title: string, detail: string, approveLabel: string): Promise<boolean> {
    this.write(`${APPROVAL_TAG} ${title}`);
    for (const line of detail.split(/\r?\n/)) this.write(`${APPROVAL_TAG}   ${line}`);
    this.write(`${APPROVAL_TAG} ${approveLabel.toLowerCase()}? type y and Enter to approve; anything else declines`);
    this.reader ??= new LineReader(this.input());
    const answer = (await this.reader.next())?.trim().toLowerCase();
    const approved = answer === 'y' || answer === 'yes';
    this.write(`${APPROVAL_TAG} ${approved ? 'approved' : 'declined'}`);
    return approved;
  }

  async confirmOrChat(title: string, detail: string, approveLabel: string): Promise<boolean | 'chat'> {
    this.write(`${APPROVAL_TAG} ${title}`);
    for (const line of detail.split(/\r?\n/)) this.write(`${APPROVAL_TAG}   ${line}`);
    this.write(`${APPROVAL_TAG} ${approveLabel.toLowerCase()}? type y and Enter to approve; chat to answer in chat; anything else declines`);
    this.reader ??= new LineReader(this.input());
    const answer = (await this.reader.next())?.trim().toLowerCase();
    if (answer === 'chat') {
      this.write('[jobs-gate] answering in chat');
      return 'chat';
    }
    const approved = answer === 'y' || answer === 'yes';
    this.write(`${APPROVAL_TAG} ${approved ? 'approved' : 'declined'}`);
    return approved;
  }

  /** The terminal's stand-in for the Dev chat: the gate stays pending until a line answers it, shaped like the tool call (`gate {"action":"approve-subset","repos":["api"]}`). The same registry rules apply (a stale id, an unknown repo are refused and asked again); the end of input declines. */
  async answerInChat(gate: PendingGate, registry: GateRegistry): Promise<void> {
    this.reader ??= new LineReader(this.input());
    while (registry.pending().some((g) => g.gateId === gate.gateId)) {
      this.write(`${APPROVAL_TAG} Pending ${STEP_LABEL[gate.step]} question for ${gate.key} (run ${gate.runId}, gate ${gate.gateId}); repos: ${gate.repos.map((r) => r.repo).join(', ')}`);
      this.write(`${APPROVAL_TAG} answer the pending gate? type y and Enter to approve, or gate {json} as the jobs_answerGate tool would take it; anything else declines`);
      const line = (await this.reader.next())?.trim();
      let reply: { ok: boolean; message?: string };
      if (line !== undefined && /^gate\s+\{/.test(line)) {
        let input: Record<string, unknown> | undefined;
        try {
          input = JSON.parse(line.replace(/^gate\s+/, '')) as Record<string, unknown>;
        } catch {
          input = undefined;
        }
        const parsed = input ? parseAnswerInput(input) : ({ ok: false, message: 'the line after "gate" is not JSON.' } as const);
        reply = parsed.ok ? registry.answer(gate.runId, gate.gateId, parsed.answer, 'the chat') : parsed;
      } else {
        const yes = line !== undefined && /^(y|yes)$/i.test(line);
        reply = registry.answer(gate.runId, gate.gateId, yes ? { action: 'approve' } : { action: 'decline' }, 'the terminal');
      }
      this.write(`[jobs-gate] ${reply.ok ? 'answered' : `not answered: ${reply.message ?? 'refused'}`}`);
      if (line === undefined && registry.pending().some((g) => g.gateId === gate.gateId)) registry.answer(gate.runId, gate.gateId, { action: 'decline' }, 'the end of input');
    }
  }

  dispose(): void {
    this.reader?.close();
  }
}
