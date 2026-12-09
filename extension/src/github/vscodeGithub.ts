// The VS Code side of the GitHub client: VS Code's own sign-in as the first real credential, a personal access token in SecretStorage,
// `gh auth token` as the last resort, `http.proxy` for the network, and the three commands:
//   jobs.github.signIn    sign in through VS Code (the `github-enterprise` provider for an Enterprise host, `github` for github.com)
//   jobs.github.setToken  keep a personal access token in SecretStorage for the configured host
//   jobs.github.whoami    which user and which credential source answers for the configured host
// Never imported by a test (needs `vscode`).

import * as vscode from 'vscode';
import { vsCodeDefaultHost } from '../githubHostVscode.js';
import type { GuardedRunner } from '../live/allowList.js';
import { GitHubClient } from './client.js';
import { patSecretKey } from './credentials.js';
import { createGitHubClient } from './factory.js';
import { contributeReload } from '../live/reloadVscode.js';

const SCOPES = ['repo', 'read:user'];

/** The auth provider id for a host, and whether VS Code can serve it at all. */
export function providerFor(host: string): string | undefined {
  if (host.toLowerCase() === 'github.com') return 'github';
  const uri = vscode.workspace.getConfiguration('github-enterprise').get<string>('uri') ?? '';
  // The provider is bound to ONE Enterprise URI: it only serves that host.
  return uri && new URL(uri).host.toLowerCase() === host.toLowerCase() ? 'github-enterprise' : undefined;
}

async function vscodeToken(host: string, create = false): Promise<string | undefined> {
  let provider: string | undefined;
  try {
    provider = providerFor(host);
  } catch {
    provider = undefined;
  }
  if (!provider) return undefined;
  try {
    const session = await vscode.authentication.getSession(provider, SCOPES, create ? { createIfNone: true } : { silent: true });
    return session?.accessToken;
  } catch {
    return undefined;
  }
}

let client: GitHubClient | undefined;

/** The one client for the whole extension (created by the Inbox registration). */
export function vsCodeGitHub(context: vscode.ExtensionContext, runner: GuardedRunner, cwd: string | undefined, trace: (line: string) => void): GitHubClient {
  client ??= createGitHubClient({
    runner,
    ...(cwd ? { cwd } : {}),
    vscodeToken: (host) => vscodeToken(host),
    secrets: { get: async (key) => context.secrets.get(key) },
    proxySetting: () => vscode.workspace.getConfiguration('http').get<string>('proxy'),
    strictSsl: () => vscode.workspace.getConfiguration('http').get<boolean>('proxyStrictSSL'),
    trace,
  });
  return client;
}

export function registerGitHubCommands(context: vscode.ExtensionContext, gh: GitHubClient): void {
  const hostNow = async (): Promise<string> => (await vsCodeDefaultHost().resolve()) ?? 'github.com';
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.github.signIn', async () => {
      const host = await hostNow();
      const token = await vscodeToken(host, true);
      if (!token) {
        void vscode.window.showWarningMessage(`J.O.B.S: VS Code cannot sign in to ${host}${host === 'github.com' ? '' : ' (set github-enterprise.uri to https://' + host + ' first)'}. You can store a token instead: J.O.B.S: Set GitHub token.`);
        return;
      }
      gh.resetCredentials(host);
      void vscode.window.showInformationMessage(`J.O.B.S: signed in to ${host} through VS Code.`);
    }),
    vscode.commands.registerCommand('jobs.github.setToken', async () => {
      const host = await hostNow();
      const token = await vscode.window.showInputBox({ title: `J.O.B.S: a GitHub token for ${host}`, prompt: 'A personal access token with the repo scope. It is kept in VS Code SecretStorage, never in settings or a file.', password: true, ignoreFocusOut: true });
      if (!token?.trim()) return;
      await context.secrets.store(patSecretKey(host), token.trim());
      gh.resetCredentials(host);
      void vscode.window.showInformationMessage(`J.O.B.S: the token for ${host} is stored.`);
    }),
    vscode.commands.registerCommand('jobs.github.whoami', async () => {
      const host = await hostNow();
      try {
        const login = await gh.whoami(host);
        void vscode.window.showInformationMessage(`J.O.B.S: ${host}: signed in as ${login}, credential from ${gh.sourceOf(host) ?? 'unknown'}.`);
        return { host, login, source: gh.sourceOf(host) };
      } catch (err) {
        void vscode.window.showWarningMessage(`J.O.B.S: ${host}: ${err instanceof Error ? err.message : String(err)}`);
        return { host, error: err instanceof Error ? err.message : String(err) };
      }
    }),
  );
  // A new token or sign-in is picked up at once: the listeners are in live/reloadVscode.ts (stage L), which resets this client.
  contributeReload({ github: gh, hostNow });
}
