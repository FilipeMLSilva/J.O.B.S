// Production wiring for `J.O.B.S: Generate repo instructions` (the design notes
// D4). The one entry point extension.ts calls, like audit/index.ts.

import * as vscode from 'vscode';
import { AgentsmdEngine } from './engine.js';
import type { AgentsmdSidecar } from './ports.js';
import { vsCodeAgentsmdPrompter } from './vscodePorts.js';

export function startAgentsmd(context: vscode.ExtensionContext, sidecar: AgentsmdSidecar): AgentsmdEngine {
  const engine = new AgentsmdEngine({ sidecar, prompter: vsCodeAgentsmdPrompter });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.generateRepoInstructions', () => {
      engine.generate().catch((err: unknown) => {
        console.log(`[jobs-agentsmd] generate command failed — ${err instanceof Error ? err.message : String(err)}`);
      });
    }),
  );
  return engine;
}

export { AgentsmdEngine } from './engine.js';
