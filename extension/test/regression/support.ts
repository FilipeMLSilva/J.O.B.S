// Shared helpers for the regression tests: a real sidecar with a scripted model, throwaway folders and real git repos.
// Not a test file (no `.test.ts` suffix), so the test globs skip it.
import '../../src/testEnv';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type ModelRequestParams, type ModelResponseResult, StubModelProvider } from '../../src/modelProvider';
import { SidecarManager } from '../../src/sidecarManager';
import { debugSidecarPath } from '../../src/testFixtures/sidecarBin';

export const WORKSPACE_ROOT = path.resolve(__dirname, '..', '..', '..');

/** A fresh folder under the OS temp dir; the caller removes it (or lets the OS). */
export function tmpDir(prefix = 'jobs-reg-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A leftover temp folder is harmless.
  }
}

export interface RunningSidecar {
  /** Every model request the sidecar relayed to the scripted model. */
  calls: ModelRequestParams[];
  request<T = unknown>(method: string, params: unknown): Promise<T>;
  manager: SidecarManager;
  /** A throwaway storage folder with `mode.json` set to `dev`. */
  storage: string;
  stop(): void;
}

/** Starts the real debug `jobs-core serve` (build it first with `cargo build -p jobs-core`). The scripted model answers
 * every `model/request` through `responder`. */
export async function startSidecar(responder: (p: ModelRequestParams) => ModelResponseResult | Promise<ModelResponseResult>): Promise<RunningSidecar> {
  const binary = debugSidecarPath(WORKSPACE_ROOT);
  if (!fs.existsSync(binary)) throw new Error(`no sidecar at ${binary}: run \`cargo build -p jobs-core\` first`);
  const provider = new StubModelProvider(responder);
  const manager = new SidecarManager({
    resolveCommand: () => ({ command: binary, args: ['serve'], cwd: WORKSPACE_ROOT }),
    modelProvider: provider,
    backoff: { initialMs: 50, maxMs: 500, multiplier: 2, stableAfterMs: 5000 },
  });
  await manager.start();
  const storage = tmpDir('jobs-reg-storage-');
  fs.writeFileSync(path.join(storage, 'mode.json'), JSON.stringify({ mode: 'dev' }));
  return {
    calls: provider.calls,
    request: (method, params) => manager.request(method, params),
    manager,
    storage,
    stop: () => {
      manager.dispose();
      rmDir(storage);
    },
  };
}

let emptyConfig: string | undefined;
/** An empty file git can read as its global config (`os.devNull` is not accepted for that on Windows). */
function noGitConfig(): string {
  if (!emptyConfig || !fs.existsSync(emptyConfig)) {
    emptyConfig = path.join(tmpDir('jobs-reg-gitcfg-'), 'gitconfig');
    fs.writeFileSync(emptyConfig, '[core]\n\tautocrlf = false\n[init]\n\tdefaultBranch = main\n');
  }
  return emptyConfig;
}

/** Runs real git in `cwd` with a fixed identity and no global or system config. */
export function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: noGitConfig(), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Reg', GIT_AUTHOR_EMAIL: 'reg@example.test', GIT_COMMITTER_NAME: 'Reg', GIT_COMMITTER_EMAIL: 'reg@example.test' },
  });
}

/** A real repo with one seed commit on `main`. */
export function seedRepo(files: Record<string, string> = { 'README.md': 'seed\n' }): string {
  const dir = tmpDir('jobs-reg-repo-');
  git(dir, ['init', '-q', '-b', 'main']);
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'ABC-1 seed']);
  return dir;
}

export function write(dir: string, rel: string, text: string | Buffer): void {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}
