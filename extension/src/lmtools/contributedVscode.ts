// The production wiring of `contributed.ts` (never imported by a test).

import * as vscode from 'vscode';
import { toolRegistrar, type ToolRegistrar } from './contributed.js';

const registrars = new WeakMap<object, ToolRegistrar>();

/** The registrar of this extension context: the installed manifest's tool names against `vscode.lm.registerTool`. One per context, so every call shares the skipped list. */
export function contextToolRegistrar(context: vscode.ExtensionContext): ToolRegistrar {
  let r = registrars.get(context);
  if (!r) {
    const names = (context.extension?.packageJSON as { contributes?: { languageModelTools?: { name: string }[] } } | undefined)?.contributes?.languageModelTools?.map((t) => t.name);
    r = toolRegistrar(names ? new Set(names) : undefined, (name, impl) => vscode.lm.registerTool(name, impl));
    registrars.set(context, r);
  }
  return r;
}
