// The kill switch holds for a run that is already in flight. `Stop everything` cancels what the sidecar is running, but the local
// developer pipeline lives in the editor: after the stop it went on to its next question, and an "Apply" or "Commit" would still
// go through. Found by the real-window E2E (a ticket stopped mid-run was committed anyway). Every approval question of the
// local developer agent and pipeline now goes through this gate: while the switch is engaged the question is not asked, nothing is
// changed, and the person is told how to go on. `vscode`-free.

export type ConfirmFn = (title: string, detail: string, applyLabel: string) => Promise<boolean>;

/** `suspended()` is the kill switch's reason while it is engaged (autonomy/state.ts), else undefined. */
export function killGate<A extends unknown[], R extends boolean | string = boolean>(suspended: () => string | undefined, warn: (message: string) => void, ask: (title: string, detail: string, label: string, ...rest: A) => Promise<R>): (title: string, detail: string, label: string, ...rest: A) => Promise<R | false> {
  return async (title, detail, label, ...rest) => {
    const why = suspended();
    if (why !== undefined) {
      warn(`J.O.B.S: ${why}, so "${title.replace(/^J\.O\.B\.S:\s*/, '')}" was not asked and nothing was changed. Run "J.O.B.S: Resume" to go on.`);
      return false;
    }
    return ask(title, detail, label, ...rest);
  };
}
