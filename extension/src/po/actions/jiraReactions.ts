// The Jira client as a `PoReactionPort`. `available` probes ONCE per session (the emojis read) and fails closed: a read that fails, or an
// answer that does not list the emoji, is `false` for the rest of the session, with no retry. `add` sends the BEST-GUESS request kept in
// jira/reactions.ts; it has NOT been verified against any Jira instance. No HTTP of its own: it uses the client's one transport and credential path.
// `vscode`-free.

import type { JiraPort, JiraWrite } from '../../jira/types.js';
import { REACTION_EMOJI } from '../../jira/reactions.js';
import type { PoReactionPort } from './types.js';
import { jiraWrites } from '../../jira/writeFunnel.js';

export type ReactionClient = Pick<JiraPort, 'reactionEmojis' | 'addReaction'>;

export class JiraReactions implements PoReactionPort {
  private probe: Promise<ReadonlySet<string>> | undefined;

  constructor(
    private readonly jira: ReactionClient,
    private readonly trace?: (line: string) => void,
  ) {}

  async available(reaction: 'up' | 'down'): Promise<boolean> {
    if (!this.jira.reactionEmojis || !this.jira.addReaction) return false;
    this.probe ??= this.jira
      .reactionEmojis()
      .then((ids) => new Set(ids.map((x) => x.toLowerCase())) as ReadonlySet<string>)
      .catch((err: unknown) => {
        this.trace?.(`[jobs-po] Jira comment reactions are not available: ${err instanceof Error ? err.message : String(err)}`);
        return new Set<string>() as ReadonlySet<string>;
      });
    return (await this.probe).has(REACTION_EMOJI[reaction]);
  }

  async add(commentId: string, reaction: 'up' | 'down', write: JiraWrite): Promise<void> {
    if (!this.jira.addReaction) throw new Error('this Jira connection cannot add reactions');
    await jiraWrites(this.jira).addReaction!(commentId, REACTION_EMOJI[reaction], write);
  }
}
