// The VS Code side of the integrated-browser sign-in (embeddedSignIn.ts): VS Code's own browser tools reached through
// `vscode.lm.invokeTool`, and the notification the person sees while J.O.B.S waits ("Sign in to <service> in the browser tab J.O.B.S opened;
// J.O.B.S continues by itself once you are signed in", with Cancel). The tools used:
//   open_browser_page    { url, forceNew: true }                      -> "Page ID: <id>" ({ url } alone lists the tabs already open there, "[<id>] ...")
//   read_page            { pageId }                                   -> a summary with a line "URL: <address>" (asks no confirmation)
//   run_playwright_code  { pageId, code, timeoutMs } / { pageId, deferredResultId, timeoutMs }  -> "Result: <json>"
//   list_browser_pages   {}                                           -> "- [<id>] Title (<address>) (visible)" rows (opens nothing, asks nothing)
// Never imported by a test.

import * as vscode from 'vscode';
import { jobsLog } from '../startupVscode.js';
import { ssoSignedIn } from './ssoSiblings.js';
import { BROWSER_TOOLS_MISSING, openOrRecover, pageIdFrom, pageIdFromError, pageRowsFrom, similarPageId, resolveBrowserTools, runAnswerFrom, urlFromSummary, waitForSignIn, type BrowserToolIds, type EmbeddedBrowserPort, type EmbeddedSignIn, type PageRow, type SignInOutcome, type SignInTarget } from './embeddedSignIn.js';

/** VS Code's page list. Not in `vscode.lm.tools` (it cannot be referenced in a prompt), but invoked by its id; it needs no confirmation. */
const LIST_PAGES_TOOL = 'list_browser_pages';

function browserTools(): BrowserToolIds | undefined {
  if (vscode.workspace.getConfiguration('workbench.browser').get<boolean>('enableChatTools') === false) return undefined;
  if (!vscode.lm || !Array.isArray(vscode.lm.tools)) return undefined;
  return resolveBrowserTools(vscode.lm.tools.map((t) => ({ name: t.name, tags: t.tags })));
}

/** What each browser tool answered, without page content or query strings (the sign-in is diagnosable from the "J.O.B.S" output channel). */
function traceCall(name: string, input: object, out: string): void {
  const strip = (s: string): string => s.replace(/(https?:\/\/[^\s?'"]+)\?[^\s'")]*/g, '$1?…');
  const shown = JSON.stringify({ ...(input as Record<string, unknown>), ...('code' in input ? { code: '…' } : {}) });
  jobsLog(`[jobs-browser] ${name} ${strip(shown)} -> ${strip(out.replace(/\s+/g, ' ')).slice(0, 400)}`);
}

async function invoke(name: string, input: object, token?: vscode.CancellationToken): Promise<string[]> {
  try {
    const r = await vscode.lm.invokeTool(name, { input, toolInvocationToken: undefined }, token);
    const parts = r.content.map((p) => (p && typeof (p as { value?: unknown }).value === 'string' ? (p as { value: string }).value : '')).filter((t) => t !== '');
    traceCall(name, input, name === 'list_browser_pages' ? parts.join('\n') : parts.join(' ').slice(0, 300));
    return parts;
  } catch (err) {
    traceCall(name, input, `ERROR ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

/** The port over VS Code's browser tools; undefined when they are not there. */
export function vscodeBrowserPort(token?: vscode.CancellationToken): EmbeddedBrowserPort | undefined {
  const ids = browserTools();
  if (!ids) return undefined;
  // undefined when this VS Code has no page list: the open tool's own fallback is used then. Only a VS Code that does not have the tool stops asking;
  // one failed call (the page list busy during a sign-in redirect) is just that call, so a tab that changed its id can still be found again
  let listing = true;
  const pages = async (): Promise<PageRow[]> => {
    if (!listing) throw new Error('no page list');
    try {
      return pageRowsFrom((await invoke(LIST_PAGES_TOOL, {}, token)).join('\n'));
    } catch (err) {
      if (/not found|unknown tool|no tool|is not registered/i.test(err instanceof Error ? err.message : String(err))) listing = false;
      throw err;
    }
  };
  return {
    // A first load the page cuts short (an SSO bounce: "ERR_ABORTED (-3)") leaves the tab open; its id is the one the page list did not have
    open: async (url) => openOrRecover(async (forceNew) => (await invoke(ids.open, { url, forceNew }, token)).join('\n'), url, { list: pages }),
    pages,
    // The open tool, not forced, hands back the tab already open on that address's host with an id the read and run tools know
    adopt: async (url) => {
      try {
        const text = (await invoke(ids.open, { url, forceNew: false }, token)).join('\n');
        // "Page ID: <id>" when it handed the tab back; a list of the tabs open there otherwise: the one on that host, never a guess at another
        return /Page ID:/i.test(text) ? pageIdFrom(text) : similarPageId(text, url, { sameHostOnly: true });
      } catch (err) {
        return pageIdFromError(err instanceof Error ? err.message : String(err));
      }
    },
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
    // Closing the tab's editor closes the browser tab and asks nothing (each run of Playwright code outside a chat may ask "Allow?"); the run tool
    // only when no editor shows it
    close: async (pageId) => {
      const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => {
        const u = (t.input as { uri?: unknown } | undefined)?.uri;
        return u instanceof vscode.Uri && u.scheme === 'vscode-browser' && u.path.replace(/^\/+/, '') === pageId;
      });
      if (tabs.length > 0 && (await vscode.window.tabGroups.close(tabs).then((done) => done, () => false))) {
        jobsLog(`[jobs-browser] closed the sign-in tab ${pageId} (its editor)`);
        return;
      }
      await invoke(ids.run, { pageId, code: 'await page.close(); return true;' }, token);
    },
  };
}

/** How long a new sign-in tab stays in the background before the person is asked (the company SSO signs in by itself well within it). */
const QUIET_MS = 20_000;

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
    signIn: <T>(target: SignInTarget<T>, opts: { quietOnly?: boolean } = {}): Promise<SignInOutcome<T>> => {
      const quietOnly = opts.quietOnly === true;
      // a quiet-only try never stands in for the person's own sign-in: theirs waits its turn and then asks
      const key = `${quietOnly ? 'quiet\n' : ''}${target.service}\n${target.url}`;
      const already = running.get(key);
      if (already) return already as Promise<SignInOutcome<T>>;
      const run = async (): Promise<SignInOutcome<T>> => {
        // While the company SSO holds, the tab signs in by itself in the background and only the status bar says so; the
        // notification (with Cancel) appears once the person is actually asked to sign in
        const cts = new vscode.CancellationTokenSource();
        let asked = false;
        let note: vscode.Progress<{ message?: string }> | undefined;
        let ended!: () => void;
        const end = new Promise<void>((r) => (ended = r));
        const ask = (): void => {
          if (asked) return;
          asked = true;
          void vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: `J.O.B.S: Sign in to ${target.service} in the browser tab J.O.B.S opened; J.O.B.S continues by itself once you are signed in.`, cancellable: true },
            async (progress, token) => {
              note = progress;
              token.onCancellationRequested(() => cts.cancel());
              await end;
            },
          );
        };
        try {
          return await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `J.O.B.S: signing in to ${target.service}` }, async (bar): Promise<SignInOutcome<T>> => {
            const port = vscodeBrowserPort(cts.token);
            if (!port) return { ok: false, reason: 'unavailable', detail: BROWSER_TOOLS_MISSING };
            const remembered = quietOnly ? undefined : tabOf.get(key);
            const out = await waitForSignIn(port, target, {
              ...(remembered ? { reuse: remembered } : {}),
              quietMs: QUIET_MS,
              ...(quietOnly ? { quietOnly: true } : {}),
              prompted: ask,
              onPage: (id, own) => (quietOnly || tabOf.set(key, id), own && opened.add(id)),
              owns: (id) => opened.has(id),
              cancelled: () => cts.token.isCancellationRequested,
              progress: (stage, url) => {
                jobsLog(`[jobs-browser] ${target.service} sign-in${quietOnly ? ' (quiet)' : ''}: ${stage}${url ? ` (${url.replace(/\?.*$/, '')})` : ''}`);
                bar.report({ message: STAGE_TEXT[stage] });
                note?.report({ message: STAGE_TEXT[stage] });
              },
            });
            jobsLog(`[jobs-browser] ${target.service} sign-in${quietOnly ? ' (quiet)' : ''} ended: ${out.ok ? 'signed in' : `${out.reason}${out.detail ? ` (${out.detail.slice(0, 200)})` : ''}`}`);
            // signed in, J.O.B.S closed its tab; closed or timed out, it is gone; unreadable, the tools cannot reach it: nothing to reuse
            if (out.ok || out.reason === 'closed' || out.reason === 'timeout' || out.reason === 'unreadable') tabOf.delete(key);
            // the same SSO now holds for the other services: those without a session are signed in quietly (after this turn ends)
            if (out.ok && !quietOnly) void ssoSignedIn(target.service);
            return out;
          });
        } finally {
          ended();
          cts.dispose();
        }
      };
      const p = signInTurn.then(run, run).finally(() => running.delete(key));
      signInTurn = p.catch(() => undefined);
      running.set(key, p as Promise<SignInOutcome<unknown>>);
      return p;
    },
  };
}
