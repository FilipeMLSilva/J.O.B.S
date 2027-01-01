// One piece of ad-hoc work becomes one ticket, also when it is asked for twice in the same moment (the chat and the cockpit, or a tool call sent again).
// The ledger knows the key only once Jira has answered; until then the work is held here.

export class OneTicket {
  private readonly making = new Set<string>();

  /** `has`: the ticket this work already is. The second asker gets a sentence, never a second ticket. */
  async run<T>(id: string, has: () => string | undefined, make: () => Promise<T>): Promise<T | { error: string }> {
    const key = has();
    if (key) return { error: `This work is ${key} already, so no other ticket was created.` };
    if (this.making.has(id)) return { error: 'A ticket is being created for this work right now, so no second one was started. Wait for its answer.' };
    this.making.add(id);
    try {
      return await make();
    } finally {
      this.making.delete(id);
    }
  }
}
