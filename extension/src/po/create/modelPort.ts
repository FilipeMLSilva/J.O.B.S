// The model Propose asks, over J.O.B.S's existing model path: the editor's routed Copilot provider (models/routing.ts), by ROLE. The role is
// `development` ("The writer, the checker, review drafts, ticket drafts", models/roles.ts): the person's own pick wins where `jobs.models.development` says
// user-pick, a missing development model is asked about and never silently downgraded, and the credit caps apply (the provider's `credits.guard` refuses a
// call at a cap; it counts every call). The kill switch and the secret scan are checked here, before anything is sent. `vscode`-free: the provider is a port.

import type { PoModelPort } from './propose.js';

export interface RoutedProvider {
  requestCompletion(params: { prompt: string; modelRole?: string }): Promise<{ text: string }>;
}

export interface ModelPortDeps {
  /** The editor's model services; absent until they are up (the proposal then says no model is available). */
  provider: () => RoutedProvider | undefined;
  /** The kill switch is on: nothing is sent. */
  stopped: () => Promise<boolean>;
  /** `review/scanSecrets` through the sidecar: true when the text holds a probable secret. */
  scan?: (text: string) => Promise<boolean>;
  /** The model role asked (default `development`, the ticket writer); a small yes/no read asks `summarize`. */
  role?: 'development' | 'summarize';
}

export function routedPoModel(d: ModelPortDeps): PoModelPort | undefined {
  if (!d.provider()) return undefined;
  return {
    async ask(prompt) {
      const provider = d.provider();
      if (!provider) throw new Error('the model services are not ready yet');
      if (await d.stopped()) throw new Error('J.O.B.S is stopped (kill switch), so nothing was sent to the model');
      return (await provider.requestCompletion({ prompt, modelRole: d.role ?? 'development' })).text;
    },
    ...(d.scan ? { hasSecret: d.scan } : {}),
  };
}
