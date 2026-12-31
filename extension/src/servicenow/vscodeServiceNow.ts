// The VS Code side of the ServiceNow client: the settings `jobs.servicenow.*`, the OAuth client secret and your own login's token in
// SecretStorage, `http.proxy` for the network, and the commands:
//   jobs.servicenow.signIn           sign in in a tab of VS Code's integrated browser (you sign in; J.O.B.S takes the session)
//   jobs.servicenow.clearSignIn      sign out: forgets the session
//   jobs.servicenow.browserLogin     sign in once in J.O.B.S's own browser window; requests then run in the background
//   jobs.servicenow.login            your own login: opens the sign-in in the browser, then asks for the address it ended on
//   jobs.servicenow.logout           forgets your login
//   jobs.servicenow.useSession       lend your browser session: paste a DevTools "Copy as cURL"
//   jobs.servicenow.clearSession     forget the session
//   jobs.servicenow.setClientSecret  keep the OAuth client secret in SecretStorage (never in settings or a file)
//   jobs.servicenow.test             test the connection: address, sign-in, one read, your user name
// One client for the whole extension; a changed `jobs.servicenow.*` setting or the stored secret resets it. Never imported by a test.

import * as vscode from 'vscode';
import { SNOW_CLIENT_SECRET_KEY } from './auth.js';
import type { SnowClient } from './client.js';
import { testSnowConnection, type SnowConnectionReport } from './connection.js';
import { createSnowClient, type SnowClientDeps } from './factory.js';
import { nodeBrowserLauncher } from './browserLaunch.js';
import { currentBootTime } from './bootStamp.js';
import { forgetLegacySignIn, secretSessionStore, secretTokenStore } from './secretStores.js';
import { parseCurlSession } from './session.js';
import { BROWSER_TOOLS_MISSING } from '../browser/embeddedSignIn.js';
import { registerSsoSibling } from '../browser/ssoSiblings.js';
import { vscodeEmbeddedSignIn } from '../browser/vscodeEmbeddedBrowser.js';

/** One boot-stamped store pair over VS Code's SecretStorage (servicenow/secretStores.ts): a session or token from before a restart is discarded. */
const bootTime = (): number => currentBootTime();

let client: SnowClient | undefined;

/** A ServiceNow session is kept (from this boot): signed in. */
export async function snowSignedIn(context: vscode.ExtensionContext): Promise<boolean> {
  return !!(await secretSessionStore(context.secrets, bootTime).get());
}

/** The one ServiceNow client for the whole extension. */
export function vsCodeServiceNow(context: vscode.ExtensionContext, trace: (line: string) => void): SnowClient {
  if (client) return client;
  client = createSnowClient({
    ...snowDeps(context, trace),
    browserLauncher: nodeBrowserLauncher,
    // A missing or refused session opens the instance in VS Code's integrated browser; you sign in there, J.O.B.S watches.
    embedded: vscodeEmbeddedSignIn(),
  });
  resetOnChange(context, client);
  // The person signed in to another service through the company SSO (the developer portal): without a session, ServiceNow is
  // signed in quietly with it; when that does not work, nothing is shown and the sign-in asks the next time ServiceNow is needed
  const snow = client;
  context.subscriptions.push(
    registerSsoSibling('ServiceNow', async () => {
      if (!snow.canSignInEmbedded() || (await snowSignedIn(context))) return;
      const r = await snow.embeddedSignIn({ quietOnly: true });
      trace(`[jobs-servicenow] quiet sign-in with the SSO of another service's sign-in: ${r.ok ? 'signed in' : r.reason}`);
    }),
  );
  return client;
}

let quiet: SnowClient | undefined;

/** The same settings and stored session, but it never opens a sign-in tab or window: background reads (Dev research) use
 * ServiceNow only while already signed in, and fail quietly otherwise. */
export function vsCodeServiceNowQuiet(context: vscode.ExtensionContext, trace: (line: string) => void): SnowClient {
  if (quiet) return quiet;
  quiet = createSnowClient(snowDeps(context, trace));
  resetOnChange(context, quiet);
  return quiet;
}

function resetOnChange(context: vscode.ExtensionContext, snow: SnowClient): void {
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.servicenow')) snow.reset();
    }),
    context.secrets.onDidChange((e) => {
      if (e.key === SNOW_CLIENT_SECRET_KEY) snow.reset();
    }),
  );
}

function snowDeps(context: vscode.ExtensionContext, trace: (line: string) => void): SnowClientDeps {
  const cfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('jobs.servicenow');
  return {
    url: () => cfg().get<string>('url'),
    tokenUrl: () => cfg().get<string>('tokenUrl'),
    clientId: () => cfg().get<string>('clientId'),
    scope: () => cfg().get<string>('scope'),
    tokenAuth: () => cfg().get<string>('tokenAuth'),
    authorizeUrl: () => cfg().get<string>('authorizeUrl'),
    redirectUri: () => cfg().get<string>('redirectUri'),
    userTokenKind: () => cfg().get<string>('userToken'),
    browserLogin: () => cfg().get<string>('browserLogin'),
    tokenStore: secretTokenStore(context.secrets, bootTime),
    sessionStore: secretSessionStore(context.secrets, bootTime),
    secrets: { get: async (key) => context.secrets.get(key) },
    proxySetting: () => vscode.workspace.getConfiguration('http').get<string>('proxy'),
    strictSsl: () => vscode.workspace.getConfiguration('http').get<boolean>('proxyStrictSSL'),
    trace,
  };
}

export function registerServiceNow(context: vscode.ExtensionContext): void {
  const snow = vsCodeServiceNow(context, (line) => console.log(line));
  void forgetLegacySignIn(context.secrets);
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.servicenow.setClientSecret', async () => {
      const secret = await vscode.window.showInputBox({
        title: 'J.O.B.S: your ServiceNow OAuth client secret',
        prompt: 'The secret of the OAuth client in jobs.servicenow.clientId. It is kept in VS Code SecretStorage, never in settings or a file.',
        password: true,
        ignoreFocusOut: true,
      });
      if (!secret?.trim()) return;
      await context.secrets.store(SNOW_CLIENT_SECRET_KEY, secret.trim());
      snow.reset();
      void vscode.window.showInformationMessage('J.O.B.S: the ServiceNow client secret is stored.');
    }),
    vscode.commands.registerCommand('jobs.servicenow.login', async () => {
      let started: ReturnType<SnowClient['login']['start']>;
      try {
        started = snow.login.start();
      } catch (err) {
        void vscode.window.showWarningMessage(`J.O.B.S: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      await vscode.env.openExternal(vscode.Uri.parse(started.url, true));
      const pasted = await vscode.window.showInputBox({
        title: 'J.O.B.S: finish the ServiceNow login',
        prompt: 'Sign in in the browser that just opened. It then goes to the redirect address (that page may not load). Paste that whole address here.',
        placeHolder: 'https://…?code=…&state=…',
        ignoreFocusOut: true,
      });
      if (!pasted?.trim()) return;
      try {
        const s = await snow.login.finish(started.pending, pasted);
        void vscode.window.showInformationMessage(`J.O.B.S: logged in to ServiceNow${s.who ? ` as ${s.who}` : ''}.${s.refreshable ? '' : ' There is no refresh token: log in again when it expires.'}`);
      } catch (err) {
        void vscode.window.showWarningMessage(`J.O.B.S: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),
    vscode.commands.registerCommand('jobs.servicenow.logout', async () => {
      const had = await snow.login.logout();
      void vscode.window.showInformationMessage(had ? 'J.O.B.S: logged out of ServiceNow.' : 'J.O.B.S: you were not logged in to ServiceNow.');
    }),
    vscode.commands.registerCommand('jobs.servicenow.browserLogin', async () => {
      const ok = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'J.O.B.S: sign in to ServiceNow in the browser window that opens (it closes by itself)', cancellable: false },
        async () => {
          try {
            return await snow.browserLogin();
          } catch (err) {
            void vscode.window.showWarningMessage(`J.O.B.S: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
          }
        },
      );
      if (ok) void vscode.window.showInformationMessage('J.O.B.S: signed in to ServiceNow. Requests now run in the background until the session expires; it is then renewed for you.');
      else if (ok === false) void vscode.window.showWarningMessage('J.O.B.S: no signed-in ServiceNow page appeared in time. Run "J.O.B.S: Sign in to ServiceNow (browser)" again.');
    }),
    vscode.commands.registerCommand('jobs.servicenow.signIn', async () => {
      const r = await signInToServiceNow(snow);
      if (r.ok) void vscode.window.showInformationMessage(`J.O.B.S: ${r.text}`);
      else if (r.text) void vscode.window.showWarningMessage(`J.O.B.S: ${r.text}`);
    }),
    vscode.commands.registerCommand('jobs.servicenow.clearSignIn', async () => {
      await signOutOfServiceNow(context, snow);
      void vscode.window.showInformationMessage('J.O.B.S: signed out of ServiceNow (the session is forgotten).');
    }),
    vscode.commands.registerCommand('jobs.servicenow.useSession', async () => {
      const pasted = await vscode.window.showInputBox({
        title: 'J.O.B.S: lend your ServiceNow browser session',
        prompt: 'In the browser, sign in to ServiceNow, open DevTools → Network, right-click a request to the instance → Copy → Copy as cURL, and paste it here. J.O.B.S keeps only the session cookie and X-UserToken, in SecretStorage, until the session expires.',
        placeHolder: "curl 'https://…' -H 'Cookie: …' -H 'X-UserToken: …'",
        ignoreFocusOut: true,
      });
      if (!pasted?.trim()) return;
      let parsed;
      try {
        parsed = parseCurlSession(pasted);
      } catch (err) {
        void vscode.window.showWarningMessage(`J.O.B.S: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
      const host = parsed.url ? new URL(parsed.url).host : vscode.workspace.getConfiguration('jobs.servicenow').get<string>('url')?.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '') || undefined;
      await secretSessionStore(context.secrets, bootTime).set({ cookie: parsed.cookie, ...(parsed.userToken ? { userToken: parsed.userToken } : {}), ...(host ? { host } : {}), capturedAt: Date.now() });
      snow.reset();
      void vscode.window.showInformationMessage(`J.O.B.S: ServiceNow session stored${parsed.userToken ? '' : ' (no X-UserToken found: reads may work, writes will not)'}. Run J.O.B.S: Test the ServiceNow connection.`);
    }),
    vscode.commands.registerCommand('jobs.servicenow.clearSession', async () => {
      await secretSessionStore(context.secrets, bootTime).clear();
      snow.reset();
      void vscode.window.showInformationMessage('J.O.B.S: ServiceNow session cleared.');
    }),
    vscode.commands.registerCommand('jobs.servicenow.test', async (): Promise<SnowConnectionReport> => {
      const report = await testSnowConnection(snow);
      const lines = report.steps.map((s) => `${s.ok ? 'OK' : 'FAILED'} ${s.label}: ${s.detail}`).join('\n');
      if (report.ok) void vscode.window.showInformationMessage(`J.O.B.S: ServiceNow works. ${report.steps.find((s) => s.id === 'sign-in')?.detail ?? ''}`);
      else void vscode.window.showWarningMessage(`J.O.B.S: ${report.steps.find((s) => !s.ok)?.detail ?? 'ServiceNow did not answer.'}`);
      console.log(`[jobs-servicenow] connection test\n${lines}`);
      return report;
    }),
  );
}

/**
 * The sign-in. The instance opens in a tab of VS Code's integrated browser; you sign in there yourself (company SSO, YubiKey) and J.O.B.S
 * takes the session once you are in. Without that browser's tools, J.O.B.S's own browser window instead, where you sign in the same way.
 * Says in words how it went; the wizard calls this too.
 */
export async function signInToServiceNow(snow: SnowClient): Promise<{ ok: boolean; text: string }> {
  const done = 'Signed in to ServiceNow. J.O.B.S keeps the session until this PC shuts down; when it expires, the sign-in tab opens again for you.';
  if (snow.canSignInEmbedded()) {
    try {
      const out = await snow.embeddedSignIn();
      return out.ok ? { ok: true, text: done } : { ok: false, text: out.reason };
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
  }
  const ok = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: "J.O.B.S: sign in to ServiceNow in J.O.B.S's browser window that opens (it closes by itself)", cancellable: false },
    async () => {
      try {
        return await snow.browserLogin();
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    },
  );
  if (typeof ok === 'string') return { ok: false, text: ok };
  const why = `${BROWSER_TOOLS_MISSING} J.O.B.S used its own browser window instead.`;
  return ok ? { ok: true, text: `${done} (${why})` } : { ok: false, text: `No signed-in ServiceNow page appeared in time. ${why}` };
}

/** Signing out: the session is forgotten (and the username and PIN an older version kept, if any). */
export async function signOutOfServiceNow(context: vscode.ExtensionContext, snow: SnowClient): Promise<void> {
  await secretSessionStore(context.secrets, bootTime).clear();
  await forgetLegacySignIn(context.secrets);
  snow.reset();
}
