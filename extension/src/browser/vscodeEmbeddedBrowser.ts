// The VS Code side of the integrated-browser sign-in (embeddedSignIn.ts): VS Code's own browser tools reached through
// `vscode.lm.invokeTool`, and the notification the person sees while J.O.B.S waits ("Sign in to <service> in the browser tab J.O.B.S opened;
// J.O.B.S continues by itself once you are signed in", with Cancel). The tools used:
//   open_browser_page    { url, forceNew: true }                      -> "Page ID: <id>" ({ url } alone lists the tabs already open there, "[<id>] ...")
//   read_page            { pageId }                                   -> a summary with a line "URL: <address>" (asks no confirmation)
//   run_playwright_code  { pageId, code, timeoutMs } / { pageId, deferredResultId, timeoutMs }  -> "Result: <json>"
//   list_browser_pages   {}                                           -> "- [<id>] Title (<address>) (visible)" rows (opens nothing, asks nothing)
// Never imported by a test.

import * as vscode from 'vscode';
import { BROWSER_TOOLS_MISSING, openOrRecover, pageRowsFrom, resolveBrowserTools, runAnswerFrom, urlFromSummary, waitForSignIn, type BrowserToolIds, type EmbeddedBrowserPort, type EmbeddedSignIn, type PageRow, type SignInOutcome, type SignInTarget } from './embeddedSignIn.js';

/** VS Code's page list. Not in `vscode.lm.tools` (it cannot be referenced in a prompt), but invoked by its id; it needs no confirmation. */
const LIST_PAGES_TOOL = 'list_browser_pages';

function browserTools(): BrowserToolIds | undefined {
  if (vscode.workspace.getConfiguration('workbench.browser').get<boolean>('enableChatTools') === false) return undefined;
  if (!vscode.lm || !Array.isArray(vscode.lm.tools)) return undefined;
  return resolveBrowserTools(vscode.lm.tools.map((t) => ({ name: t.name, tags: t.tags })));
}

async function invoke(name: string, input: object, token?: vscode.CancellationToken): Promise<string[]> {
  const r = await vscode.lm.invokeTool(name, { input, toolInvocationToken: undefined }, token);
  return r.content.map((p) => (p && typeof (p as { value?: unknown }).value === 'string' ? (p as { value: string }).value : '')).filter((t) => t !== '');
}

/** The port over VS Code's browser tools; undefined when they are not there. */
export function vscodeBrowserPort(token?: vscode.CancellationToken): EmbeddedBrowserPort | undefined {
  const ids = browserTools();
  if (!ids) return undefined;
  // undefined when this VS Code has no page list: the open tool's own fallback is used then
  let listing = true;
  const pages = async (): Promise<PageRow[]> => {
    if (!listing) throw new Error('no page list');
    try {
      return pageRowsFrom((await invoke(LIST_PAGES_TOOL, {}, token)).join('\n'));
    } catch (err) {
      listing = false;
      throw err;
    }
  };
  return {
    // A first load the page cuts short (an SSO bounce: "ERR_ABORTED (-3)") leaves the tab open; its id is the one the page list did not have
    open: async (url) => openOrRecover(async (forceNew) => (await invoke(ids.open, { url, forceNew }, token)).join('\n'), url, { list: pages }),
    pages,
    // VS Code opens the tab without focus (preserveFocus). Its editor (`vscode-browser:/<id>`) is brought to the front with the keyboard in it,
    // in the group it is already in (`revealIfOpened`): `vscode.open` alone opens it in the active group, a second view of the same tab.
    reveal: async (pageId) => {
      const uri = vscode.Uri.from({ scheme: 'vscode-browser', path: `/${pageId}` });
      try {
        await vscode.commands.executeCommand('_workbench.open', uri, [undefined, { revealIfOpened: true, preserveFocus: false, pinned: true }]);
      } catch {
        await vscode.commands.executeCommand('vscode.open', uri, { preview: false, preserveFocus: false });
      }
    },
    location: async (pageId) => urlFromSummary((await invoke(ids.read, { pageId }, token)).join('\n')),
    evaluate: async (pageId, code, timeoutMs) => {
      const wait = timeoutMs ?? 5000;
      let parts = await invoke(ids.run, { pageId, code, timeoutMs: wait }, token);
      // A run longer than its wait comes back deferred: waited on again, a bounded number of times.
      for (let i = 0; i < 20; i++) {
        const a = runAnswerFrom(parts);
        if (a.kind === 'result') return a.json;
        if (a.kind === 'error') throw new Error(a.message);
        parts = await invoke(ids.run, { pageId, deferredResultId: a.id, timeoutMs: wait }, token);
      }
      throw new Error('the browser code did not finish');
    },
    close: async (pageId) => {
      await invoke(ids.run, { pageId, code: 'await page.close(); return true;' }, token);
    },
  };
}

const STAGE_TEXT = { opening: 'opening the browser tab…', waiting: 'waiting for you to sign in…', checking: 'checking the sign-in…', 'signed-in': 'signed in.' } as const;

/** One sign-in at a time in this window, whatever the service: two at once opened two tabs and two "Allow?" questions, and only one could have focus. */
let signInTurn: Promise<unknown> = Promise.resolve();

/**
 * The integrated-browser sign-in with its notification. A second call for the same service while one runs shares it; another service's waits its
 * turn. each service's tab is remembered, so a sign-in that did not finish (the person was still at the company sign-in) goes on in the same
 * tab next time instead of opening another.
 */
export function vscodeEmbeddedSignIn(): EmbeddedSignIn {
  const running = new Map<string, Promise<SignInOutcome<unknown>>>();
  const tabOf = new Map<string, string>();
  // The tabs J.O.B.S itself opened: only those are ever closed
  const opened = new Set<string>();
  return {
    available: () => browserTools() !== undefined,
    unavailableReason: () => BROWSER_TOOLS_MISSING,
    signIn: <T>(target: SignInTarget<T>): Promise<SignInOutcome<T>> => {
      const key = `${target.service}\n${target.url}`;
      const already = running.get(key);
      if (already) return already as Promise<SignInOutcome<T>>;
      const run = (): Promise<SignInOutcome<T>> =>
        Promise.resolve(
          vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `J.O.B.S: Sign in to ${target.service} in the browser tab J.O.B.S opened; J.O.B.S continues by itself once you are signed in.`, cancellable: true },
            async (progress, token): Promise<SignInOutcome<T>> => {
              const port = vscodeBrowserPort(token);
              if (!port) return { ok: false, reason: 'unavailable', detail: BROWSER_TOOLS_MISSING };
              const remembered = tabOf.get(key);
              const out = await waitForSignIn(port, target, {
                ...(remembered ? { reuse: remembered } : {}),
                onPage: (id, own) => (tabOf.set(key, id), own && opened.add(id)),
                owns: (id) => opened.has(id),
                cancelled: () => token.isCancellationRequested,
                progress: (stage) => progress.report({ message: STAGE_TEXT[stage] }),
              });
              // signed in, the tab closes itself; closed or timed out, it is gone: nothing to reuse either way
              if (out.ok || out.reason === 'closed' || out.reason === 'timeout') tabOf.delete(key);
              return out;
            },
          ),
        );
      const p = signInTurn.then(run, run).finally(() => running.delete(key));
      signInTurn = p.catch(() => undefined);
      running.set(key, p as Promise<SignInOutcome<unknown>>);
      return p;
    },
  };
}
