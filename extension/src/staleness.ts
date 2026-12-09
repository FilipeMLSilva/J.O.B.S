// A reinstalled VSIX does not replace code already running in the extension
// host: the window must be reloaded, or old behaviour keeps showing. VS Code
// does not say so for a same-window reinstall, so J.O.B.S does. Pure logic;
// the wiring (reading the files, showing the notice) is in staleWiring.ts.

export interface BuildStamp {
  version: string;
  /** Where the extension's files live; an update installs into a new folder. */
  path: string;
  /** Last-modified time of dist/extension.js, to catch a same-version rebuild. */
  builtAt: number;
}

/** A sentence for the notice, or undefined when the running code is the installed code. */
export function staleReason(running: BuildStamp, installed: BuildStamp | undefined): string | undefined {
  if (!installed) return undefined; // could not read it: say nothing rather than guess
  if (installed.version !== running.version) return `version ${running.version} is running, ${installed.version} is installed`;
  if (installed.path !== running.path) return 'the extension was reinstalled';
  if (installed.builtAt !== running.builtAt) return 'the extension was rebuilt';
  return undefined;
}

export const RELOAD_NOTICE = 'Reload window to finish updating J.O.B.S';

/** What the notice does on one check. `told` is the reason already shown (or silently adopted) this session.
 * The first activation of a brand-new install is silent: whatever differs then is the install itself
 * (the registry settling on its folder), not an update the running code missed. It is adopted as the
 * baseline, so only a LATER, different reason shows the notice. */
export function noticeDecision(reason: string | undefined, told: string, firstActivation: boolean): { show: boolean; told: string } {
  if (!reason) return { show: false, told };
  if (firstActivation) return { show: false, told: reason };
  if (reason === told) return { show: false, told };
  return { show: true, told: reason };
}
