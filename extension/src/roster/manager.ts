// The blanket's lifecycle. `vscode`-free; effects go through the deps.
//
// - First start with something to suppress: ONE approval that names what will be suppressed (by kind, and the MCP servers by
//   name) and what has no switch. Declining leaves everything as it was and J.O.B.S does not ask again.
// - "J.O.B.S: Turn off" lifts the blanket exactly (the settings snapshot) and stays off until "Turn on".
// - Expose turns Adaptive into Hardline: the blanket is lifted first (Hardline moves the files itself).
// - The agent mirror follows the integrated list, so an integrated agent stays visible while the rest of the folder is not.

import {
  applyBlanket,
  blanketSummary,
  liftBlanket,
  MIRROR_SETTING_PATH,
  NO_SWITCH_SUFFIX,
  readSnapshot,
  syncMirror,
  type ApplyResult,
  type BlanketFsPort,
  type BlanketPaths,
  type LiftResult,
  type SettingsPort,
} from './blanket.js';
import type { BlanketView } from './view.js';

export type BlanketState = 'unasked' | 'approved' | 'declined' | 'off';

export const NOT_NOW = 'Not now';
export const PUT_ON = 'Put the blanket on';
export const BLANKET_TITLE = 'Put the J.O.B.S blanket on?';

export interface Something {
  agents: string[];
  skills: number;
  instructions: number;
  hooks: number;
  mcpServers: string[];
}

export interface ManagerDeps {
  settings: SettingsPort;
  fs: BlanketFsPort;
  paths: BlanketPaths;
  join(...parts: string[]): string;
  userAgentsDir: string;
  /** The extension id, for the form of the handoff tool names in a mirrored agent. */
  toolPrefix?: string;
  /** The user's mechanism that the switches can suppress. */
  detect(): Something;
  getState(): BlanketState;
  setState(s: BlanketState): Promise<void>;
  integrated(): string[];
  isExposed(): boolean;
  modal(message: string, detail: string, buttons: string[]): Promise<string | undefined>;
  info(message: string): void;
  warn(message: string): void;
  now(): string;
  log(message: string): void;
}

export function hasAnything(s: Something): boolean {
  // MCP servers have no user-level switch, so they alone are nothing to suppress.
  return s.agents.length > 0 || s.skills > 0 || s.instructions > 0 || s.hooks > 0;
}

export function approvalDetail(s: Something): string {
  const lines = [
    'J.O.B.S holds authority over your Copilot setup while it is installed. It will ignore the Copilot configuration that is not coupled with J.O.B.S, using the switches VS Code provides. Nothing is moved or deleted.',
    '',
    'Suppressed:',
    ...(s.agents.length ? [`  • agents: ${s.agents.join(', ')} (integrate the ones you want in J.O.B.S: Agents)`] : []),
    ...(s.skills ? [`  • skills: ${s.skills} found`] : []),
    ...(s.instructions ? [`  • instruction files: ${s.instructions} found`] : []),
    ...(s.hooks ? [`  • hooks: ${s.hooks} found`] : []),
    '',
    'Not suppressed, because VS Code has no switch for them:',
    ...(s.mcpServers.length ? [`  • MCP servers you have: ${s.mcpServers.join(', ')} (only an organisation policy can deny them)`] : []),
    ...blanketSummary(undefined).noSwitch.map((n) => `  • ${n}`),
    '',
    '"J.O.B.S: Turn off" and uninstalling put every setting back exactly as it was. Expose Mechanism moves what cannot be suppressed.',
  ];
  return lines.join('\n');
}

export class BlanketManager {
  private unsupported: string[] = [];
  constructor(private readonly d: ManagerDeps) {}

  on(): boolean {
    return readSnapshot(this.d.fs, this.d.paths) !== undefined;
  }

  view(): BlanketView {
    const sum = blanketSummary(readSnapshot(this.d.fs, this.d.paths));
    return { on: this.on(), suppressed: sum.suppressed, noSwitch: sum.noSwitch, unsupported: this.unsupported };
  }

  private async put(): Promise<ApplyResult> {
    const r = await applyBlanket(this.d.settings, this.d.fs, this.d.paths, { now: this.d.now() });
    this.unsupported = r.unsupported.map((u) => u.key);
    this.mirror();
    for (const u of r.unsupported) this.d.log(`[jobs-roster] ${u.key} not suppressed: ${u.reason}`);
    return r;
  }

  /** Copy J.O.B.S's agents and the integrated ones into the folder the blanket leaves visible. */
  mirror(): void {
    if (!this.on()) return;
    syncMirror(this.d.fs, { userAgentsDir: this.d.userAgentsDir, mirrorDir: this.d.join(this.d.paths.jobsHome, 'agents'), integrated: this.d.integrated(), ...(this.d.toolPrefix ? { toolPrefix: this.d.toolPrefix } : {}), join: this.d.join });
  }

  /** On every start. */
  async onStart(): Promise<void> {
    if (this.d.isExposed()) {
      // Hardline: J.O.B.S is THE mechanism. No blanket on top of it.
      if (this.on()) await this.lift();
      return;
    }
    const state = this.d.getState();
    if (state === 'off' || state === 'declined') {
      if (state === 'off' && this.on()) await this.lift();
      return;
    }
    const some = this.d.detect();
    if (state === 'approved') {
      if (this.on() || hasAnything(some)) await this.put();
      return;
    }
    if (!hasAnything(some)) return;
    const choice = await this.d.modal(BLANKET_TITLE, approvalDetail(some), [NOT_NOW, PUT_ON]);
    if (choice !== PUT_ON) {
      await this.d.setState('declined');
      this.d.info('J.O.B.S left your Copilot setup as it is. J.O.B.S: Turn on puts the blanket on whenever you like.');
      return;
    }
    await this.d.setState('approved');
    const r = await this.put();
    const bits = [`Suppressed: ${blanketSummary(readSnapshot(this.d.fs, this.d.paths)).suppressed.join(', ') || 'nothing'}.`];
    if (r.unsupported.length) bits.push(`This VS Code refused ${r.unsupported.length} of the switches, so those kinds are not suppressed.`);
    this.d.info(`The J.O.B.S blanket is on. ${bits.join(' ')} Pick the agents you want in J.O.B.S: Agents.`);
  }

  /** "J.O.B.S: Turn off". */
  async turnOff(): Promise<LiftResult> {
    const r = await this.lift();
    await this.d.setState('off');
    this.d.info(
      r.conflicts.length
        ? `J.O.B.S is off. ${r.conflicts.length} setting${r.conflicts.length === 1 ? ' was' : 's were'} left as you have them because you changed ${r.conflicts.length === 1 ? 'it' : 'them'} after the blanket went on: ${r.conflicts.map((c) => c.key).join(', ')}.`
        : r.wasOn
          ? 'J.O.B.S is off. Your Copilot setup is back exactly as it was.'
          : 'J.O.B.S is off. The blanket was not on, so nothing changed.',
    );
    return r;
  }

  /** "J.O.B.S: Turn on". */
  async turnOn(): Promise<void> {
    if (this.d.isExposed()) {
      this.d.info('J.O.B.S is exposed (Hardline Mechanism): it already is the mechanism, so there is no blanket to put on.');
      await this.d.setState('approved');
      return;
    }
    await this.d.setState('approved');
    if (!this.on() && !hasAnything(this.d.detect())) {
      this.d.info('J.O.B.S is on. There is nothing in your Copilot setup to suppress.');
      return;
    }
    await this.put();
    this.d.info('J.O.B.S is on. The blanket is on.');
  }

  /** Expose is about to move files: take the blanket off first. */
  async lift(): Promise<LiftResult> {
    const r = await liftBlanket(this.d.settings, this.d.fs, this.d.paths);
    this.unsupported = [];
    return r;
  }

  /** The integrated list changed. */
  async integratedChanged(): Promise<void> {
    if (this.on()) this.mirror();
    else if (this.d.getState() === 'approved' && !this.d.isExposed() && hasAnything(this.d.detect())) await this.put();
  }
}

export { MIRROR_SETTING_PATH, NO_SWITCH_SUFFIX };
