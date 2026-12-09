// Which engine method a webview `call` message reaches. The webview asks for
// `verify`; the Verify step it shows is the 5 connection proofs plus the D6
// health audit, so that name resolves to `verifyWithHealth` (a failed health
// check fails Verify, a warning does not: see healthStep.ts). `verify()` itself
// stays at A5's pinned 5 proofs for its own tests. `vscode`-free, so it is
// tested without an extension host.

import type { ProofResult } from './types.js';

const WEBVIEW_METHOD_ALIASES: Readonly<Record<string, string>> = {
  verify: 'verifyWithHealth',
};

export function engineMethodFor(webviewMethod: string): string {
  return WEBVIEW_METHOD_ALIASES[webviewMethod] ?? webviewMethod;
}

/** Verify passes only when every proof it ran passed. */
export function verifyPassed(proofs: readonly ProofResult[]): boolean {
  return proofs.length > 0 && proofs.every((p) => p.ok);
}
