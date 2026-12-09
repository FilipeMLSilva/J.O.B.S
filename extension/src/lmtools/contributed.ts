// A language-model tool is registered only when the INSTALLED manifest contributes it. In live mode the bundle can come from
// newer source than the installed package.json; VS Code refuses a tool its manifest does not name. The skipped names are kept for the start-up note.

import type { LanguageModelTool } from 'vscode';

type Impl = LanguageModelTool<Record<string, unknown>>;

export interface ToolRegistrar {
  register(name: string, impl: Impl): { dispose(): unknown };
  skipped(): string[];
}

/** `contributed` undefined: nothing to ask (a test host), so everything registers. `registerOne` does the real registration. */
export function toolRegistrar(contributed: ReadonlySet<string> | undefined, registerOne: (name: string, impl: Impl) => { dispose(): unknown }): ToolRegistrar {
  const skipped: string[] = [];
  return {
    register(name, impl) {
      if (contributed && !contributed.has(name)) {
        skipped.push(name);
        return { dispose: () => undefined };
      }
      return registerOne(name, impl);
    },
    skipped: () => [...skipped],
  };
}
