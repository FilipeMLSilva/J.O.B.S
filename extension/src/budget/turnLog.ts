// Every chat turn J.O.B.S itself starts, one line each in `turns.jsonl` (the extension's global storage): who asked for it, for which ticket, in which agent and on
// which model. The model named here is the one ASKED for; what the turn really ran on and used is VS Code's own record (budget/chatCredits.ts), and the token
// report (budget/tokenMeter.ts) puts the two side by side. No question, answer or file text is ever written here. Free of `vscode`.

import * as fs from 'node:fs';
import * as path from 'node:path';

export const TURNS_FILE = 'turns.jsonl';

export interface TurnLine {
  at: number;
  /** The chat's title (`Dev - ABC-1`). */
  title: string;
  /** The agent-host session's id. */
  session: string;
  /** What started it: the job's kind (`review`, `address`, `fix`...) or `chat`. */
  trigger: string;
  agent?: string;
  /** The model asked for (`auto` is Copilot Fusion). */
  requested: string;
  /** The model role the choice came from (`plan`, `development`, `light`). */
  role: string;
}

/** Appends one line; a log that cannot be written never stops a job. */
export function noteTurn(dir: string, line: TurnLine): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, TURNS_FILE), `${JSON.stringify(line)}\n`, 'utf8');
  } catch {
    // the job matters more than its log
  }
}

export function readTurns(dir: string): TurnLine[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, TURNS_FILE), 'utf8');
  } catch {
    return [];
  }
  return text.split(/\r?\n/).flatMap((l) => {
    if (!l) return [];
    try {
      const t = JSON.parse(l) as TurnLine;
      return t && typeof t.at === 'number' && typeof t.session === 'string' && typeof t.requested === 'string' ? [t] : [];
    } catch {
      return [];
    }
  });
}
