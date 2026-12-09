// F3: what @jobs and the Copilot agent modes share about "the J.O.B.S work in
// progress". The @jobs chat handler records each exchange here; the read-only
// `jobs_sessionContext` tool reads it back, so a plain Copilot chat (or the
// J.O.B.S Dev / PO custom agents) can pick up where @jobs left off. In memory
// only: nothing is written, and it ends with the window. `vscode`-free.

export interface SessionExchange {
  at: number;
  /** The slash command, without the slash. */
  command?: string;
  question: string;
  /** The answer as the person saw it, shortened. */
  answer: string;
  /** The J.O.B.S tools the turn ran. */
  tools: string[];
  outcome: 'answered' | 'refused' | 'failed';
}

export const MAX_EXCHANGES = 6;
export const ANSWER_CHARS = 700;
export const QUESTION_CHARS = 300;

const TICKET = /\b[A-Z][A-Z0-9]+-\d+\b/g;

function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}...`;
}

export class SessionLog {
  private items: SessionExchange[] = [];

  record(e: SessionExchange): void {
    this.items.push({ ...e, question: shorten(e.question, QUESTION_CHARS), answer: shorten(e.answer, ANSWER_CHARS) });
    if (this.items.length > MAX_EXCHANGES) this.items.splice(0, this.items.length - MAX_EXCHANGES);
  }

  /** Oldest first. */
  recent(): readonly SessionExchange[] {
    return this.items;
  }

  /** The ticket key most recently named in a question, or undefined. */
  activeTicket(): string | undefined {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const keys = this.items[i]!.question.match(TICKET);
      if (keys) return keys[keys.length - 1];
    }
    return undefined;
  }

  clear(): void {
    this.items = [];
  }
}

/** The one log the extension host shares between `@jobs` and the tool. */
export const sessionLog = new SessionLog();

export function renderExchanges(items: readonly SessionExchange[]): string {
  if (items.length === 0) return 'No @jobs exchange yet in this window.';
  return items
    .map((e, i) => {
      const asked = `${e.command ? `/${e.command} ` : ''}${e.question}`.trim() || '(no text)';
      const tools = e.tools.length ? ` [tools: ${e.tools.join(', ')}]` : '';
      return `${i + 1}. Asked: ${asked}\n   ${e.outcome === 'answered' ? 'Answer' : e.outcome === 'refused' ? 'Refused' : 'Failed'}${tools}: ${e.answer || '(nothing shown)'}`;
    })
    .join('\n');
}
