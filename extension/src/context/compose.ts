// Puts the parts on the master session: handoffs (handoff/) and compaction that learns. Free of `vscode`, so the wiring is
// the same in the editor and in a test; register.ts supplies the real ports.

import type { RoleAsk } from '../models/ask.js';
import { chatTitle, HandoffThreads } from '../handoff/chat.js';
import { runHandoffCommand } from '../handoff/command.js';
import type { Templates } from '../handoff/brief.js';
import type { TranscriptPort } from '../handoff/board.js';
import { Compactor, type CompactionPrefs } from './compaction.js';
import type { LearnPort } from './learnPort.js';
import type { MasterSession } from './session.js';

export interface ComposePorts {
  /** The handoff brief and report prompts, when the sidecar can be asked. */
  templates(): Promise<Templates | undefined>;
  transcripts: TranscriptPort;
  /** The summary role's model and the light role's tie-breaker, through `models/ask`. */
  ask: RoleAsk;
  learn: LearnPort;
  prefs: CompactionPrefs;
}

export function composeSession(session: MasterSession, ports: ComposePorts): Compactor {
  const { store, now, trace } = session.deps;
  session.hooks.handoff = (args, invokeTool, opts) => runHandoffCommand({ store, now, trace, templates: ports.templates, transcripts: ports.transcripts }, args, invokeTool, opts);
  const threads = new HandoffThreads({ store, now, trace, templates: ports.templates, transcripts: ports.transcripts });
  session.hooks.openThread = (ref) => threads.open(ref);
  session.hooks.endThread = (id, turn) => threads.end(id, turn);
  session.hooks.noteThread = (id, note) => threads.note(id, note);
  session.hooks.busy = () => {
    const running = store.get().handoffs.filter((h) => h.status === 'running').length;
    return running > 0 ? `${running} handoff(s) in flight` : undefined;
  };

  const compactor = new Compactor({ session, ask: ports.ask, learn: ports.learn, prefs: ports.prefs });
  session.hooks.onBegin = (t, flags) => compactor.onBegin(t, flags);
  session.hooks.end = (t) => compactor.afterTurn(t);
  session.hooks.workChange = (reason, ticket) => compactor.noteWorkChange(reason, ticket);
  session.hooks.compactNow = async () => {
    const r = await compactor.manual();
    return { markdown: r.markdown, buttons: r.buttons };
  };

  session.hooks.describeExtra = async () => {
    const out: string[] = [];
    const hs = store.get().handoffs;
    out.push(
      hs.length
        ? `Handoffs:\n${hs
            .slice(-8)
            .map((h) => `- ${h.role} on ${h.ticket} (${chatTitle(h.role, h.ticket)}) [${h.status}${h.resumed ? `, resumed ${h.resumed}x` : ''}]: ${h.report || 'no report yet'} (${h.milestones.length} milestone entr${h.milestones.length === 1 ? 'y' : 'ies'}; transcript: ${h.transcript})`)
            .join('\n')}`
        : 'No handoffs yet. `/handoff <role> <ticket> <goal>` hands work to a role agent.',
    );
    out.push(await compactor.learned());
    return out;
  };
  return compactor;
}
