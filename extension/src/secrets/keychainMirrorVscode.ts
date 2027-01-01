// The `vscode` side of keychainMirror.ts: on start, tokens SecretStorage lost (a reinstall, a new publisher id) come back from the OS keychain;
// afterwards every change of a mirrored key is copied there. Off when `jobs.secrets.keychainMirror` is false. Never imported by a test.

import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import { helperPath } from '../sidecarCommand.js';
import { FIXED_KEYS, keychainMirror, restoreFromMirror, syncToMirror, type MirrorRunner } from './keychainMirror.js';

/** Runs a helper with the value on its stdin, never on its command line. */
export const nodeRunner: MirrorRunner = {
  run: (file, args, input) =>
    new Promise((resolve) => {
      try {
        const child = spawn(file, [...args], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        let out = '';
        const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c: string) => (out += c));
        child.on('error', () => (clearTimeout(timer), resolve({ code: 127, stdout: '' })));
        child.on('close', (code) => (clearTimeout(timer), resolve({ code: code ?? 1, stdout: out })));
        child.stdin.on('error', () => undefined); // a helper that is not there closes it first
        child.stdin.end(input ?? '');
      } catch {
        resolve({ code: 127, stdout: '' });
      }
    }),
};

export function wireKeychainMirror(context: vscode.ExtensionContext): void {
  const on = (): boolean => vscode.workspace.getConfiguration('jobs').get<boolean>('secrets.keychainMirror') !== false;
  const mirror = keychainMirror(process.platform, nodeRunner, helperPath(context.extensionPath));
  if (!mirror) return;
  if (on()) {
    void restoreFromMirror(context.secrets, mirror).then(async (keys) => {
      if (keys.length) console.log(`[jobs-secrets] ${keys.length} token(s) put back from the keychain after a reinstall`);
      // tokens stored before the mirror existed are copied once; an absent one never removes the keychain's copy here
      for (const key of FIXED_KEYS) if (!keys.includes(key) && (await context.secrets.get(key))) await syncToMirror(context.secrets, mirror, key);
    });
  }
  context.subscriptions.push(context.secrets.onDidChange((e) => (on() ? void syncToMirror(context.secrets, mirror, e.key) : undefined)));
}
