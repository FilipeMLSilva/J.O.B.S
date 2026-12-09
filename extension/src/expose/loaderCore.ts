// "Expose goes live", the extension side of a TypeScript edit. The installed extension's entry (`dist/extension.js`)
// is a small loader stub (src/loader.ts); the real bundle is `dist/jobs.js`. When live mode is on and the exposed
// source has been bundled (`<exposed folder>/source/extension/dist/jobs.js`, newer than the shipped bundle), the stub
// loads THAT instead, so an edit to the exposed TypeScript runs after one "Reload window". If the exposed bundle fails
// to load or to activate, the shipped bundle is used and a report is written.
//
// Security: this executes code the user (or anything that can write to the exposed folder) edited. That is exactly
// what live mode means; the status item, the warning modal and every trace say so. `vscode`-free, so it is testable.

import * as nodePath from 'node:path';

export interface BundleChoice {
  path: string;
  kind: 'exposed' | 'shipped';
  reason: string;
}

export interface ChooseInput {
  shipped: string;
  /** `<exposed folder>/source/extension/dist/jobs.js`, or undefined when the path setting is unusable. */
  exposed: string | undefined;
  /** `jobs.expose.live` */
  live: boolean;
  /** `<exposed folder>/.exposed` exists */
  marker: boolean;
  /** `<exposed folder>/.uninstalled` exists: the first start after a reinstall runs the contained build */
  uninstalled: boolean;
  exists(path: string): boolean;
  mtimeMs(path: string): number;
}

/** Which bundle to load. The exposed one only when live mode is on, the folder is exposed, and the file is there and newer. */
export function chooseBundle(i: ChooseInput): BundleChoice {
  const shipped: BundleChoice = { path: i.shipped, kind: 'shipped', reason: 'the shipped bundle' };
  if (!i.live) return { ...shipped, reason: 'live mode is off' };
  if (!i.marker) return { ...shipped, reason: 'the mechanism is not exposed' };
  if (i.uninstalled) return { ...shipped, reason: 'J.O.B.S was just reinstalled' };
  if (!i.exposed || !i.exists(i.exposed)) return { ...shipped, reason: 'the exposed source has no bundle yet' };
  let newer = false;
  try {
    newer = i.mtimeMs(i.exposed) > i.mtimeMs(i.shipped);
  } catch {
    newer = false;
  }
  if (!newer) return { ...shipped, reason: 'the exposed bundle is not newer than the shipped one' };
  return { path: i.exposed, kind: 'exposed', reason: 'live mode: the exposed source bundle' };
}

export function exposedBundlePath(root: string): string {
  return nodePath.join(root, 'source', 'extension', 'dist', 'jobs.js');
}

export interface ExtensionModule {
  activate(context: ActivationContext): unknown;
  deactivate?(): unknown;
}

export interface ActivationContext {
  subscriptions: { dispose(): unknown }[];
}

export interface LoaderDeps {
  require(path: string): ExtensionModule;
  /** Write the fallback report; returns its path when it could be written. */
  report(text: string): string | undefined;
  warn(message: string, reportPath: string | undefined): void;
}

export interface Activated {
  module: ExtensionModule;
  choice: BundleChoice;
  fellBack: boolean;
}

/**
 * Load and activate `choice`. When the exposed bundle throws (while loading or in `activate`), what it registered is
 * disposed, the shipped bundle is activated instead, and a report says why.
 */
export async function activateWithFallback(choice: BundleChoice, shipped: string, context: ActivationContext, deps: LoaderDeps): Promise<Activated> {
  const mark = context.subscriptions.length;
  try {
    const module = deps.require(choice.path);
    await module.activate(context);
    return { module, choice, fellBack: false };
  } catch (err) {
    if (choice.kind === 'shipped') throw err;
    const message = err instanceof Error ? `${err.message}${err.stack ? `\n${err.stack.split('\n').slice(0, 6).join('\n')}` : ''}` : String(err);
    for (const d of context.subscriptions.splice(mark)) {
      try {
        d.dispose();
      } catch {
        // already disposed
      }
    }
    const reportPath = deps.report(
      ['# J.O.B.S live mode: the exposed bundle failed to load', '', `- Bundle: ${choice.path}`, '- The shipped bundle was used instead.', '', '```', message, '```', ''].join('\n'),
    );
    deps.warn(`J.O.B.S live mode: your exposed extension bundle failed to load, so the shipped one is running.${reportPath ? ' A report was written.' : ''}`, reportPath);
    const module = deps.require(shipped);
    await module.activate(context);
    return { module, choice: { path: shipped, kind: 'shipped', reason: 'fell back after the exposed bundle failed' }, fellBack: true };
  }
}

/** What `requireBundle` needs from the outside: Node's file read and `createRequire`, so a test can fake them. */
export interface BundleLoaderEnv {
  /** The stub's own `vscode` module: the one VS Code attributed to THIS extension. */
  hostVscode: unknown;
  /** Plain `require`, used for the shipped bundle (it lives inside the extension folder). */
  plainRequire(path: string): ExtensionModule;
  readFile(path: string): string;
  /** `module.createRequire(file)` */
  createRequire(file: string): (id: string) => unknown;
}

/**
 * Field fix FX1. VS Code attributes `require('vscode')` to an extension by the REQUIRING FILE'S PATH. The exposed bundle
 * lives outside the extension folder (`~/.copilot/jobs/...`), so a plain `require` hands it an anonymous API object and
 * Copilot rejects every language-model call ("Invalid extension information"). The exposed bundle is therefore run with a
 * `require` that maps `'vscode'` to the stub's own module; everything else goes to a `createRequire` rooted at the bundle.
 * The shipped bundle keeps the plain `require`. A syntax or load error throws, and `activateWithFallback` handles it.
 * Nothing is cached: every call reads the file again, so a live rebuild plus "Reload window" runs the new code.
 */
export function requireBundle(file: string, shipped: string, env: BundleLoaderEnv): ExtensionModule {
  if (file === shipped) return env.plainRequire(file);
  const nodeRequire = env.createRequire(file);
  const hostRequire = Object.assign((id: string): unknown => (id === 'vscode' ? env.hostVscode : nodeRequire(id)), nodeRequire);
  const mod: { exports: unknown } = { exports: {} };
  const source = `${env.readFile(file)}\n//# sourceURL=${file}`;
  new Function('exports', 'require', 'module', '__filename', '__dirname', source)(mod.exports, hostRequire, mod, file, nodePath.dirname(file));
  return mod.exports as ExtensionModule;
}
