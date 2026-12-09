// What this machine has to run a repo's tests. Short, read-only probes (a version, a device list, an
// identity), each with a time limit, through the one program runner the checks own (devagent/pipeline/checks.ts probeRun). Never throws: a probe that
// cannot run is a tool that is missing.

import type { ToolProbe, ToolState } from './profile.js';

export type ProbeRun = (file: string, args: string[], cwd?: string) => Promise<{ ok: boolean; out: string }>;

interface Probe {
  /** Program and arguments; `cwd` is the repo for tools a repo installs (node_modules/.bin). */
  run: [string, ...string[]];
  repoLocal?: boolean;
  /** Present only when the output says so (a device list with a device in it). */
  needs?: RegExp;
  /** Why it is unusable when it ran but `needs` failed. */
  unusable?: string;
}

/** The probes, by the tool names testing/profile.ts uses (a saved suite's framework, lower case, or its program). */
export const PROBES: Readonly<Record<string, Probe>> = {
  node: { run: ['node', '--version'] },
  jest: { run: ['npx', '--no-install', 'jest', '--version'], repoLocal: true },
  vitest: { run: ['npx', '--no-install', 'vitest', '--version'], repoLocal: true },
  cypress: { run: ['npx', '--no-install', 'cypress', '--version'], repoLocal: true },
  playwright: { run: ['npx', '--no-install', 'playwright', '--version'], repoLocal: true },
  detox: { run: ['npx', '--no-install', 'detox', '--version'], repoLocal: true },
  cucumber: { run: ['npx', '--no-install', 'cucumber-js', '--version'], repoLocal: true },
  xcodebuild: { run: ['xcodebuild', '-version'] },
  simulator: { run: ['xcrun', 'simctl', 'list', 'devices', 'available'], needs: /iPhone|iPad/, unusable: 'no iOS simulator runtime is installed' },
  emulator: { run: ['emulator', '-list-avds'], needs: /\S/, unusable: 'no Android virtual device is set up' },
  gradle: { run: ['gradle', '--version'] },
  pytest: { run: ['python3', '-m', 'pytest', '--version'] },
  go: { run: ['go', 'version'] },
  docker: { run: ['docker', 'info', '--format', '{{.ServerVersion}}'], needs: /\d/, unusable: 'Docker is installed but its engine is not running' },
  kubectl: { run: ['kubectl', 'config', 'current-context'], needs: /\S/, unusable: 'no kubectl context is set' },
  aws: { run: ['aws', 'sts', 'get-caller-identity', '--output', 'text'], needs: /\d{12}/, unusable: 'the AWS credentials are missing or expired' },
  xcbeautify: { run: ['xcbeautify', '--version'] },
  gh: { run: ['gh', 'auth', 'status'] },
  // The tools of the stack catalogue (knowledge/testStrategies.ts), each by its read-only version
  curl: { run: ['curl', '--version'] },
  adb: { run: ['adb', 'version'] },
  swift: { run: ['swift', '--version'] },
  flutter: { run: ['flutter', '--version'] },
  java: { run: ['java', '-version'] },
  dotnet: { run: ['dotnet', '--version'] },
  python3: { run: ['python3', '--version'] },
  cargo: { run: ['cargo', '--version'] },
  mix: { run: ['mix', '--version'] },
  bundle: { run: ['bundle', '--version'] },
  php: { run: ['php', '--version'] },
  terraform: { run: ['terraform', 'version'] },
  tflint: { run: ['tflint', '--version'] },
  helm: { run: ['helm', 'version', '--short'] },
  kubeconform: { run: ['kubeconform', '-v'] },
  'cfn-lint': { run: ['cfn-lint', '--version'] },
  sam: { run: ['sam', '--version'] },
  cdk: { run: ['npx', '--no-install', 'cdk', '--version'], repoLocal: true },
  dbt: { run: ['dbt', '--version'] },
  sqlfluff: { run: ['sqlfluff', '--version'] },
  buf: { run: ['buf', '--version'] },
  shellcheck: { run: ['shellcheck', '--version'] },
  bats: { run: ['bats', '--version'] },
};

/** Probes the named tools (unknown names are skipped) for one repo. */
export async function probeTools(names: readonly string[], run: ProbeRun, repo?: string): Promise<ToolProbe> {
  const out: Record<string, { state: ToolState; why?: string }> = {};
  await Promise.all(
    [...new Set(names)].map(async (n) => {
      const p = PROBES[n];
      if (!p) return;
      const r = await run(p.run[0], p.run.slice(1), p.repoLocal ? repo : undefined).catch(() => ({ ok: false, out: '' }));
      if (r.ok && (!p.needs || p.needs.test(r.out))) {
        out[n] = { state: 'present' };
        return;
      }
      // A program on the PATH whose check
      // failed is installed but not usable, and says why
      const installed = !p.repoLocal && (await run(process.platform === 'win32' ? 'where' : 'which', [p.run[0]]).catch(() => ({ ok: false, out: '' }))).ok;
      out[n] = installed || (r.ok && p.needs) ? { state: 'unusable', ...(p.unusable ? { why: p.unusable } : {}) } : { state: 'missing' };
    }),
  );
  return out;
}

/** The tools worth probing for a repo: the ones its layers need, plus the device and environment tools its stack uses. */
export function toolsToProbe(layerTools: readonly string[], stack: string, catalogue: readonly string[] = []): string[] {
  const extra = stack === 'ios' ? ['xcodebuild', 'simulator', 'xcbeautify'] : stack === 'android' ? ['emulator'] : stack === 'infra' ? ['docker', 'kubectl', 'aws'] : /service/.test(stack) ? ['docker', 'aws'] : ['docker'];
  return [...new Set([...layerTools, ...extra, ...catalogue, 'gh'])];
}
