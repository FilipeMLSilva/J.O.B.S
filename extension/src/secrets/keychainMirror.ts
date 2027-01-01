// VS Code's SecretStorage belongs to ONE extension id and
// one install. A reinstall that starts clean, or a new publisher id (undefined_publisher, the previous publisher id, the new publisher id), starts with an empty one, so the
// person had to paste their Jira and Confluence tokens again after every such update.
//
// The long-lived tokens are mirrored into the operating system's own keychain, outside the extension's install: the macOS login keychain
// (`security`), the Secret Service on Linux (`secret-tool`) or, since 2.6.0, Windows' Credential Manager (`jobs-helper`). On start, a token SecretStorage lacks is put back from the mirror; a token stored
// or deleted in SecretStorage is mirrored or removed. The token never goes on a command line (it goes through stdin) and never into a file,
// a log line or a message. `vscode`-free: the process runner is a port.

export const KEYCHAIN_SERVICE = 'J.O.B.S';

/** The SecretStorage keys worth carrying across a reinstall: the person's own long-lived tokens (not sessions, which expire). */
export function mirroredKey(key: string): boolean {
  return key === 'jobs.secret.atlassian-token' || key === 'jobs.secret.confluence-token' || key.startsWith('jobs.secret.jira-token@') || key.startsWith('jobs.secret.confluence-token@') || key.startsWith('jobs.github.pat.');
}

export interface MirrorRunner {
  /** Runs `file args`, writing `input` to its stdin. Never throws: a failure is a non-zero code. */
  run(file: string, args: readonly string[], input?: string): Promise<{ code: number; stdout: string }>;
}

export interface SecretsLike {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
}

export interface KeychainMirror {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<boolean>;
  remove(key: string): Promise<void>;
}

/** A value safe inside a double-quoted argument of `security -i` (its own command parser): backslash and quote escaped, no line breaks. */
function quoted(v: string): string | undefined {
  if (/[\r\n\0]/.test(v)) return undefined;
  return `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** The mirror for this platform, or undefined where there is none. */
export function keychainMirror(platform: NodeJS.Platform, runner: MirrorRunner, helper?: string): KeychainMirror | undefined {
  if (platform === 'darwin') {
    return {
      get: async (key) => {
        const r = await runner.run('/usr/bin/security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', key, '-w']);
        const v = r.stdout.replace(/\r?\n$/, '');
        return r.code === 0 && v ? v : undefined;
      },
      set: async (key, value) => {
        const a = quoted(key);
        const w = quoted(value);
        if (!a || !w) return false;
        // `security -i` reads its commands from stdin, so the token is never in the process list
        const r = await runner.run('/usr/bin/security', ['-i'], `add-generic-password -U -s ${quoted(KEYCHAIN_SERVICE)} -a ${a} -w ${w}\n`);
        return r.code === 0;
      },
      remove: async (key) => void (await runner.run('/usr/bin/security', ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', key])),
    };
  }
  if (platform === 'linux') {
    return {
      get: async (key) => {
        const r = await runner.run('secret-tool', ['lookup', 'service', KEYCHAIN_SERVICE, 'account', key]);
        return r.code === 0 && r.stdout ? r.stdout.replace(/\r?\n$/, '') : undefined;
      },
      set: async (key, value) => (await runner.run('secret-tool', ['store', `--label=${KEYCHAIN_SERVICE} ${key}`, 'service', KEYCHAIN_SERVICE, 'account', key], value)).code === 0,
      remove: async (key) => void (await runner.run('secret-tool', ['clear', 'service', KEYCHAIN_SERVICE, 'account', key])),
    };
  }
  // Windows has no keychain program that takes a value from stdin: J.O.B.S's own small one does (jobs-helper), for this person's Credential Manager
  if (platform === 'win32' && helper) {
    return {
      get: async (key) => {
        const r = await runner.run(helper, ['secret', 'get', key]);
        return r.code === 0 && r.stdout ? r.stdout : undefined;
      },
      set: async (key, value) => (await runner.run(helper, ['secret', 'set', key], value)).code === 0,
      remove: async (key) => void (await runner.run(helper, ['secret', 'remove', key])),
    };
  }
  return undefined;
}

/** The keychain entry that lists which keys are mirrored (names only), so host-specific tokens are found again after a clean install. */
export const INDEX_ACCOUNT = 'jobs.mirror.index';
export const FIXED_KEYS: readonly string[] = ['jobs.secret.atlassian-token', 'jobs.secret.confluence-token'];

async function readIndex(mirror: KeychainMirror): Promise<string[]> {
  try {
    const raw = await mirror.get(INDEX_ACCOUNT);
    return (raw ?? '').split(',').map((x) => x.trim()).filter((x) => x && mirroredKey(x));
  } catch {
    return [];
  }
}

/** On start: every mirrored key SecretStorage lacks is put back from the keychain. Returns the keys restored (names only). */
export async function restoreFromMirror(secrets: SecretsLike, mirror: KeychainMirror, keys: readonly string[] = FIXED_KEYS): Promise<string[]> {
  const restored: string[] = [];
  const all = [...new Set([...keys, ...(await readIndex(mirror))])];
  for (const key of all.filter(mirroredKey)) {
    try {
      if (await secrets.get(key)) continue;
      const v = await mirror.get(key);
      if (!v) continue;
      await secrets.store(key, v);
      restored.push(key);
    } catch {
      // a keychain that cannot be read leaves SecretStorage as it was
    }
  }
  return restored;
}

/** A SecretStorage change: a mirrored key stored is copied to the keychain, a mirrored key deleted is removed there too. */
export async function syncToMirror(secrets: SecretsLike, mirror: KeychainMirror, key: string): Promise<void> {
  if (!mirroredKey(key)) return;
  try {
    const v = await secrets.get(key);
    const index = await readIndex(mirror);
    if (v) {
      if ((await mirror.set(key, v)) && !index.includes(key)) await mirror.set(INDEX_ACCOUNT, [...index, key].join(','));
    } else {
      await mirror.remove(key);
      if (index.includes(key)) await mirror.set(INDEX_ACCOUNT, index.filter((k) => k !== key).join(','));
    }
  } catch {
    // the mirror is a convenience: SecretStorage stays the source of truth
  }
}
