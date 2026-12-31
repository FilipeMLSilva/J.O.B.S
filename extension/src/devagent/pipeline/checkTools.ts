// The known linters, unit/integration suites and E2E tools, DETECTED from a repo's own files, and the policy every check
// command passes. Setup runs `detectCheckTools` once per repo and proposes the result; the pipeline (checks.ts) later runs exactly what
// was saved and never guesses. Detection reads only package.json (scripts, dependencies), well-known config files, Cargo.toml,
// pyproject.toml, setup.cfg, tox.ini, requirements*.txt, go.mod, and the repo profile's own `lint:` / `test:` lines. Pure: the files
// come through a port. No `vscode` import.

import { detectFromCatalog } from '../../knowledge/e2e.js';
import type { E2eScope } from './e2eScope.js';
import { UNIT_RUNNER_PROGRAMS, UNIT_RUNNERS } from '../../knowledge/testRunners.js';
import { mapTestStyle } from '../../knowledge/testStyle.js';

export type CheckKind = 'unit' | 'integration' | 'e2e';
export const CHECK_KINDS: readonly CheckKind[] = ['unit', 'integration', 'e2e'];

/**
 * One test suite of a repo as setup mapped it, once, per repo: how it runs and how its tests are written there. Only
 * `kind` and `command` are required; the rest is the map the Tests step follows (the person edits it in Settings, or asks the
 * configuration agent).
 */
export interface SuiteConfig {
  kind: CheckKind;
  command: string;
  /** The framework (`Jest`, `Detox`, `pytest` ...). */
  framework?: string;
  /** A command run first (`yarn test:e2e:build`: the app a device-bound suite tests). */
  build?: string;
  /** It needs a simulator, an emulator or a device. */
  device?: boolean;
  /** Where its specs live and how they are named, in words (`e2e/tests/features/*.feature with steps in e2e/tests/steps/*.steps.ts`). */
  specs?: string;
  /** Existing specs that show the repo's style, read by the writer. */
  examples?: string[];
  /** A BDD layer (`jest-cucumber`). */
  bdd?: string;
  /** The build the policy refused when this suite was saved. Named here so the suite is reported refused, never run without its build. */
  refusedBuild?: { command: string; why: string };
  /** This suite's own time limit in seconds (an E2E suite that needs more than `timeout.checks.ms`); at least 10. */
  timeoutSeconds?: number;
  /** An E2E suite's way to run only the scenarios the change touches (e2eScope.ts); without it, or with nothing to target, it runs whole. */
  scope?: E2eScope;
}

/** What is saved per repo (`jobs.checks.repos[<repo>]`) and what the pipeline runs. */
export interface RepoChecksConfig {
  lint: string[];
  tests: SuiteConfig[];
}

/** One detected tool: the command, and a plain-words reason for the setup preview. */
export interface DetectedTool {
  tool: string;
  command: string;
  why: string;
  /** Found but not proposed as a check, and why ("it needs a simulator ..."): named in the preview, never saved. */
  held?: string;
}

export interface DetectedChecks {
  lint: DetectedTool[];
  /** Each suite with its map (framework, build, device, specs, examples, bdd), as setup proposes it. */
  tests: (DetectedTool & Omit<SuiteConfig, 'command' | 'kind'> & { kind: CheckKind })[];
}

export interface ToolFiles {
  has(rel: string): Promise<boolean>;
  read(rel: string): Promise<string | undefined>;
  /** Optional: a folder's names (finds `<App>UITests` targets and `.robot` suites). */
  list?(rel: string): Promise<string[]>;
  /** optional, every file of the repository (relative, bounded): each suite's style is mapped from it. */
  all?(): Promise<string[]>;
}

export interface ProfileCommands {
  lint?: string;
  test?: string;
}

// --- policy -------------------------------------------------------------------------------------------------------------------

/** The programs a check command may start. Anything else is refused, in the proposal and again at run time. */
export const CHECK_PROGRAMS: ReadonlySet<string> = new Set([
  'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx', 'node',
  'eslint', 'prettier', 'stylelint', 'jest', 'vitest', 'mocha', 'playwright', 'cypress',
  'cargo', 'go', 'golangci-lint', 'maestro', 'patrol',
  'ruff', 'flake8', 'pytest', 'python', 'python3', 'py', 'tox',
  'make', 'dotnet', 'mvn', 'gradle', 'gradlew', 'xcodebuild',
  // The test runners of every other language J.O.B.S knows (knowledge/testRunners.ts).
  ...UNIT_RUNNER_PROGRAMS,
]);

/** Shell control that would turn one check into something else: chaining, pipes, redirects, substitution, newlines. */
const SHELL_CONTROL = /[;&|<>`\n\r]|\$\(|\$\{/;

/** Why a command may not run as a check, or undefined when it may. */
export function checkCommandRefusal(command: unknown): string | undefined {
  if (typeof command !== 'string' || command.trim() === '') return 'the command is empty';
  const c = command.trim();
  if (c.length > 400) return 'the command is longer than 400 characters';
  if (SHELL_CONTROL.test(c)) return 'it chains, pipes, redirects or substitutes (one program per check)';
  const program = (c.split(/\s+/)[0] ?? '').replace(/^(\.[\\/])+/, '').replace(/\.(cmd|exe|bat)$/i, '').toLowerCase();
  if (!CHECK_PROGRAMS.has(program)) return `'${program}' is not a test or lint program J.O.B.S runs (allowed: ${[...CHECK_PROGRAMS].slice(0, 12).join(', ')}, and more)`;
  return undefined;
}

/** Reads a saved value defensively; anything that is not the documented shape is dropped. */
export function normalizeChecksConfig(raw: unknown): RepoChecksConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as { lint?: unknown; tests?: unknown };
  const lint = Array.isArray(o.lint) ? o.lint.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : [];
  const tests: RepoChecksConfig['tests'] = [];
  if (Array.isArray(o.tests)) {
    for (const t of o.tests) {
      if (!t || typeof t !== 'object') continue;
      const { kind, command, framework, build, device, specs, examples, bdd, refusedBuild, timeoutSeconds, scope } = t as Record<string, unknown>;
      if (typeof command !== 'string' || command.trim() === '') continue;
      const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, 600) : undefined);
      const ex = Array.isArray(examples) ? examples.map(str).filter((x): x is string => x !== undefined).slice(0, 5) : [];
      tests.push({
        kind: (CHECK_KINDS as readonly unknown[]).includes(kind) ? (kind as CheckKind) : 'unit',
        command: command.trim(),
        ...(str(framework) ? { framework: str(framework)! } : {}),
        ...(str(build) ? { build: str(build)! } : {}),
        ...(device === true ? { device: true } : {}),
        ...(str(specs) ? { specs: str(specs)! } : {}),
        ...(ex.length ? { examples: ex } : {}),
        ...(str(bdd) ? { bdd: str(bdd)! } : {}),
        ...(typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds >= 10 ? { timeoutSeconds: Math.round(timeoutSeconds) } : {}),
        ...(scopeOf(scope) ? { scope: scopeOf(scope)! } : {}),
        ...(refusedBuild && typeof refusedBuild === 'object' && str((refusedBuild as Record<string, unknown>).command) ? { refusedBuild: { command: str((refusedBuild as Record<string, unknown>).command)!, why: str((refusedBuild as Record<string, unknown>).why) ?? 'refused by the check policy' } } : {}),
      });
    }
  }
  return { lint, tests };
}

/** The `jobs.checks.repos` entry for a repo: exact key, then case-insensitive, then by the last two path segments (`host/acme/api` = `acme/api`). */
/** A suite's `scope` as saved: a command with `{tags}` or `{files}`, an optional path-glob to tags map, an optional join. */
function scopeOf(v: unknown): E2eScope | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const command = typeof o.command === 'string' ? o.command.trim().slice(0, 600) : '';
  if (!command || !/\{(tags|files)\}/.test(command)) return undefined;
  const map: Record<string, string[]> = {};
  if (o.map && typeof o.map === 'object') {
    for (const [glob, tags] of Object.entries(o.map as Record<string, unknown>)) {
      const list = (Array.isArray(tags) ? tags : [tags]).filter((t): t is string => typeof t === 'string' && /^@?[\w.:-]+$/.test(t.trim())).map((t) => t.trim());
      if (glob.trim() && list.length) map[glob.trim()] = list;
    }
  }
  return { command, ...(Object.keys(map).length ? { map } : {}), ...(typeof o.join === 'string' && o.join.length <= 5 ? { join: o.join } : {}) };
}

export function lookupRepoChecks(map: unknown, repo: string | undefined): RepoChecksConfig | undefined {
  if (!repo || !map || typeof map !== 'object' || Array.isArray(map)) return undefined;
  const want = repo.trim().toLowerCase();
  const tail = (s: string): string => s.split('/').filter(Boolean).slice(-2).join('/');
  const entries = Object.entries(map as Record<string, unknown>);
  const hit = entries.find(([k]) => k === repo) ?? entries.find(([k]) => k.trim().toLowerCase() === want) ?? entries.find(([k]) => tail(k.trim().toLowerCase()) === tail(want));
  return hit ? normalizeChecksConfig(hit[1]) : undefined;
}

// --- detection ----------------------------------------------------------------------------------------------------------------

interface PackageJson {
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

const anyOf = async (f: ToolFiles, names: string[]): Promise<string | undefined> => {
  for (const n of names) {
    try {
      if (await f.has(n)) return n;
    } catch {
      // unreadable: not there
    }
  }
  return undefined;
};

const safeRead = async (f: ToolFiles, rel: string): Promise<string> => {
  try {
    return (await f.read(rel)) ?? '';
  } catch {
    return '';
  }
};

const safeHas = async (f: ToolFiles, rel: string): Promise<boolean> => {
  try {
    return await f.has(rel);
  } catch {
    return false;
  }
};

type Pm = 'npm' | 'pnpm' | 'yarn' | 'bun';

async function packageManager(f: ToolFiles): Promise<Pm> {
  if (await safeHas(f, 'pnpm-lock.yaml')) return 'pnpm';
  if (await safeHas(f, 'yarn.lock')) return 'yarn';
  if ((await safeHas(f, 'bun.lockb')) || (await safeHas(f, 'bun.lock'))) return 'bun';
  return 'npm';
}

const runScript = (pm: Pm, name: string): string => (name === 'test' ? `${pm} test` : pm === 'yarn' ? `yarn ${name}` : `${pm} run ${name}`);
const exec = (pm: Pm, tool: string, args = ''): string => {
  const tail = args ? ` ${args}` : '';
  return pm === 'npm' ? `npx --no-install ${tool}${tail}` : pm === 'pnpm' ? `pnpm exec ${tool}${tail}` : pm === 'yarn' ? `yarn ${tool}${tail}` : `bunx ${tool}${tail}`;
};

/** What a repo's own files say it uses. Never runs anything and never throws. */
export async function detectCheckTools(f: ToolFiles, profile: ProfileCommands = {}): Promise<DetectedChecks> {
  const out: DetectedChecks = { lint: [], tests: [] };
  const addLint = (tool: string, command: string, why: string): void => {
    if (!out.lint.some((x) => x.command === command)) out.lint.push({ tool, command, why });
  };
  const addTest = (tool: string, kind: CheckKind, command: string, why: string, held?: string): void => {
    if (!out.tests.some((x) => x.command === command && x.tool === tool)) out.tests.push({ tool, kind, command, why, ...(held ? { held } : {}) });
  };
  let js: { pm: Pm; script: (n: string) => string | undefined; names: string[] } | undefined;

  // The repo profile names its own commands: they come first.
  if (profile.lint) addLint('repo profile', profile.lint, 'the repo profile names it (lint:)');
  if (profile.test) addTest('repo profile', 'unit', profile.test, 'the repo profile names it (test:)');

  // --- JavaScript and TypeScript
  const pkgText = await safeRead(f, 'package.json');
  if (pkgText) {
    let pkg: PackageJson = {};
    try {
      pkg = JSON.parse(pkgText) as PackageJson;
    } catch {
      // a manifest that does not parse proposes nothing from itself; config files below still count
    }
    const pm = await packageManager(f);
    const scripts = (pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}) as Record<string, unknown>;
    const script = (n: string): string | undefined => (typeof scripts[n] === 'string' ? (scripts[n] as string) : undefined);
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) } as Record<string, unknown>;
    const dep = (n: string): boolean => Object.prototype.hasOwnProperty.call(deps, n);
    const mentions = (s: string | undefined, re: RegExp): boolean => Boolean(s && re.test(s));

    const lintScript = script('lint');
    const eslintCfg = await anyOf(f, ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml']);
    if (lintScript) addLint('lint script', runScript(pm, 'lint'), `package.json has a lint script (${lintScript.slice(0, 60)})`);
    else if (dep('eslint') || eslintCfg) addLint('ESLint', exec(pm, 'eslint', '.'), eslintCfg ? `${eslintCfg} is present` : 'eslint is a dependency');
    const prettierCfg = await anyOf(f, ['.prettierrc', '.prettierrc.json', '.prettierrc.yml', '.prettierrc.yaml', '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', '.prettierrc.toml', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs']);
    if ((dep('prettier') || prettierCfg) && !mentions(lintScript, /prettier/)) addLint('Prettier', exec(pm, 'prettier', '--check .'), prettierCfg ? `${prettierCfg} is present` : 'prettier is a dependency');
    const stylelintCfg = await anyOf(f, ['.stylelintrc', '.stylelintrc.json', '.stylelintrc.js', '.stylelintrc.cjs', '.stylelintrc.yml', '.stylelintrc.yaml', 'stylelint.config.js', 'stylelint.config.cjs', 'stylelint.config.mjs']);
    if ((dep('stylelint') || stylelintCfg) && !mentions(lintScript, /stylelint/)) addLint('Stylelint', exec(pm, 'stylelint', '"**/*.{css,scss}"'), stylelintCfg ? `${stylelintCfg} is present` : 'stylelint is a dependency');

    const testScript = script('test');
    const realTestScript = testScript && !/no test specified/i.test(testScript) ? testScript : undefined;
    const jestCfg = await anyOf(f, ['jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.ts', 'jest.config.json']);
    const vitestCfg = await anyOf(f, ['vitest.config.ts', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.mts', 'vitest.workspace.ts']);
    const mochaCfg = await anyOf(f, ['.mocharc.js', '.mocharc.cjs', '.mocharc.json', '.mocharc.yml', '.mocharc.yaml']);
    const scriptTool = mentions(realTestScript, /\bvitest\b/) ? 'Vitest' : mentions(realTestScript, /\bjest\b/) ? 'Jest' : mentions(realTestScript, /\bmocha\b/) ? 'Mocha' : mentions(realTestScript, /--test\b|node:test/) ? 'node:test' : undefined;
    if (scriptTool) {
      addTest(scriptTool, 'unit', runScript(pm, 'test'), `the package.json test script runs ${scriptTool.toLowerCase()}`);
    } else if (dep('vitest') || vitestCfg) addTest('Vitest', 'unit', exec(pm, 'vitest', 'run'), vitestCfg ? `${vitestCfg} is present` : 'vitest is a dependency');
    else if (dep('jest') || jestCfg) addTest('Jest', 'unit', exec(pm, 'jest'), jestCfg ? `${jestCfg} is present` : 'jest is a dependency');
    else if (dep('mocha') || mochaCfg) addTest('Mocha', 'unit', exec(pm, 'mocha'), mochaCfg ? `${mochaCfg} is present` : 'mocha is a dependency');
    else if (realTestScript) addTest('test script', 'unit', runScript(pm, 'test'), `package.json has a test script (${realTestScript.slice(0, 60)})`);

    js = { pm, script, names: Object.keys(scripts) };
  }

  // --- Python
  const pyproject = await safeRead(f, 'pyproject.toml');
  const setupCfg = await safeRead(f, 'setup.cfg');
  const tox = await safeRead(f, 'tox.ini');
  const reqs = (await Promise.all(['requirements.txt', 'requirements-dev.txt', 'requirements_dev.txt', 'dev-requirements.txt'].map((n) => safeRead(f, n)))).join('\n');
  const pyAll = `${pyproject}\n${reqs}`;
  if ((await anyOf(f, ['ruff.toml', '.ruff.toml'])) || /\[tool\.ruff/.test(pyproject) || /(^|\n)\s*"?ruff\b/i.test(pyAll)) addLint('Ruff', 'ruff check .', 'ruff is configured or listed');
  if ((await safeHas(f, '.flake8')) || /\[flake8\]/.test(setupCfg) || /\[flake8\]/.test(tox) || /(^|\n)\s*"?flake8\b/i.test(pyAll)) addLint('Flake8', 'flake8', 'flake8 is configured or listed');
  if ((await safeHas(f, 'pytest.ini')) || /\[tool\.pytest/.test(pyproject) || /\[tool:pytest\]/.test(setupCfg) || /\[pytest\]/.test(tox) || /(^|\n)\s*"?pytest\b/i.test(pyAll)) addTest('pytest', 'unit', 'pytest', 'pytest is configured or listed');

  // --- Rust
  const cargo = await safeRead(f, 'Cargo.toml');
  if (cargo) {
    const ws = /\[workspace\]/.test(cargo);
    addLint('clippy', ws ? 'cargo clippy --workspace --all-targets -- -D warnings' : 'cargo clippy --all-targets -- -D warnings', 'Cargo.toml is present');
    addTest('cargo test', 'unit', ws ? 'cargo test --workspace' : 'cargo test', 'Cargo.toml is present');
  }

  // --- Go
  if (await safeHas(f, 'go.mod')) {
    if (await anyOf(f, ['.golangci.yml', '.golangci.yaml', '.golangci.toml', '.golangci.json'])) addLint('golangci-lint', 'golangci-lint run', 'a .golangci config is present');
    addTest('go test', 'unit', 'go test ./...', 'go.mod is present');
  }

  // --- Every other language: the unit and integration runners of the shared catalogue (knowledge/testRunners.ts)
  const roots = f.list ? await f.list('').catch(() => [] as string[]) : [];
  const runners = new Set<string>();
  for (const r of UNIT_RUNNERS) {
    if (r.yieldsTo?.some((t) => runners.has(t))) continue;
    let hit: string | undefined;
    for (const file of r.files) {
      if (file.startsWith('*.')) hit = roots.find((n) => n.endsWith(file.slice(1)));
      else if (await safeHas(f, file.replace(/\/$/, ''))) hit = file;
      if (hit) break;
    }
    if (!hit || (r.contains && !r.contains[1].test(await safeRead(f, r.contains[0])))) continue;
    const command = r.exec ? (js ? exec(js.pm, r.exec[0], r.exec[1]) : undefined) : r.command;
    if (!command && !r.held) continue;
    runners.add(r.tool);
    addTest(r.tool, 'unit', command ?? r.tool, `${hit} is present`, r.held);
  }

  // --- each unit suite's map: its framework, and where and how the repo writes its tests (knowledge/testStyle.ts)
  const files = f.all ? await f.all().catch(() => undefined) : undefined;
  for (const t of out.tests) {
    const style = files ? mapTestStyle(files, { kind: t.kind }) : undefined;
    if (style) Object.assign(t, { framework: t.tool === 'repo profile' || t.tool === 'test script' ? undefined : t.tool, specs: style.specs, examples: style.examples });
    if (t.framework === undefined) delete t.framework;
  }

  // --- End-to-end: every framework of the shared catalogue (knowledge/e2e.ts), in any ecosystem
  const e2eFound = await detectFromCatalog({ has: (rel) => (rel === '' ? Promise.resolve(true) : f.has(rel)), read: f.read.bind(f), ...(f.list ? { list: f.list.bind(f) } : {}) });
  const e2eCount = e2eFound.length;
  for (const found of e2eFound) {
    const s = found.spec;
    const why = s.configs?.includes(found.evidence) ? `${found.evidence} is present` : found.evidence;
    const slug = s.name.toLowerCase().replace(/[^a-z0-9]+/g, '');
    // A script named for the tool runs it; a generic E2E script runs it when its text names the tool.
    const own = js ? [`${slug}:run`, `test:${slug}`, `${slug}:test`].find((n) => js!.script(n) !== undefined) : undefined;
    const generic = js && s.cli ? E2E_SCRIPTS.find((n) => js!.script(n) !== undefined && s.cli!.test(js!.script(n)!)) : undefined;
    // A device-bound suite runs too, its app built first. The repo's
    // own e2e script runs it when it is the only E2E framework there (the field app's `test:e2e` wraps Detox).
    const lone = s.device && e2eCount === 1 && js ? E2E_SCRIPTS.find((n) => js!.script(n) !== undefined) : undefined;
    const viaScript = own ?? generic ?? lone;
    const device = deviceRun(s.name, js, await safeRead(f, found.evidence), await safeHas(f, 'gradlew'));
    const command = viaScript && js ? runScript(js.pm, viaScript) : s.check && js && !s.device ? exec(js.pm, s.check[0], s.check[1]) : device?.run ?? s.run;
    const build = s.device ? ((js && E2E_BUILD_SCRIPTS(slug).find((n) => js!.script(n) !== undefined)) ? runScript(js!.pm, E2E_BUILD_SCRIPTS(slug).find((n) => js!.script(n) !== undefined)!) : device?.build) : undefined;
    const held = s.device
      ? viaScript || device?.run
        ? undefined
        : device?.why ?? 'it needs a command J.O.B.S cannot know here; add it in setup'
      : viaScript || (s.check && js)
        ? undefined
        : 'it runs through the repository\'s own test runner; add its command in setup if it should run as a check';
    const style = files ? mapTestStyle(files, { kind: 'e2e', framework: s.name }) : undefined;
    out.tests.push({
      tool: s.name,
      kind: 'e2e',
      command,
      why: `${why}${found.bdd.length ? `, with ${found.bdd.join(', ')}` : ''}`,
      ...(held ? { held } : {}),
      framework: s.name,
      ...(build ? { build } : {}),
      ...(s.device ? { device: true } : {}),
      ...(style ? { specs: style.specs, examples: style.examples } : {}),
      ...(found.bdd.length ? { bdd: found.bdd.join(', ') } : {}),
    });
    continue;
    addTest(s.name, 'e2e', command, `${why}${found.bdd.length ? `, with ${found.bdd.join(', ')}` : ''}`, held);
  }
  return out;
}

/** Package scripts that build the app an end-to-end suite tests. */
const E2E_BUILD_SCRIPTS = (slug: string): string[] => ['test:e2e:build', 'e2e:build', 'build:e2e', `${slug}:build`, `build:${slug}`, 'e2e:build:ios', 'e2e:build:android'];

/**
 * How a device-bound framework runs from its own CLI, when no package script does: Detox with the first configuration of its config
 * (`ios.sim.debug`), Maestro on its flows, Flutter's and Patrol's drivers, Espresso through the root Gradle wrapper. `why` when it cannot be
 * known here (an Xcode scheme, an Appium server).
 */
function deviceRun(name: string, js: { pm: Pm } | undefined, config: string, gradlew: boolean): { run?: string; build?: string; why?: string } | undefined {
  switch (name) {
    case 'Detox': {
      const c = /['"]?((?:ios|android)\.[\w.-]+)['"]?\s*:/.exec(config)?.[1];
      if (!js || !c) return { why: 'its Detox configuration was not found; add `detox build -c <configuration>` and `detox test -c <configuration>` in setup' };
      return { run: exec(js.pm, 'detox', `test -c ${c}`), build: exec(js.pm, 'detox', `build -c ${c}`) };
    }
    case 'Maestro':
      return { run: 'maestro test .maestro' };
    case 'Flutter integration_test':
      return { run: 'flutter test integration_test' };
    case 'Patrol':
      return { run: 'patrol test' };
    case 'Espresso':
    case 'Kaspresso':
    case 'UI Automator':
    case 'Compose UI test':
      return gradlew ? { run: './gradlew connectedAndroidTest' } : { why: 'its Gradle wrapper is not at the repository root; add `connectedAndroidTest` from the Android project in setup' };
    case 'XCUITest':
    case 'EarlGrey':
      return { why: 'it needs the Xcode scheme and simulator; add `xcodebuild test -scheme <App> -destination ...` in setup' };
    case 'Appium':
      return { why: 'it needs an Appium server and a device; add its command in setup' };
    default:
      return undefined;
  }
}

/** Package scripts that usually start the end-to-end suite. */
const E2E_SCRIPTS = ['test:e2e', 'e2e', 'e2e:test', 'test-e2e', 'e2e:run', 'test:e2e:ci', 'e2e:ci'];

/** The detected tools as the saved shape. Commands the policy refuses are left out (and returned so the preview can say so). */
export function toChecksConfig(d: DetectedChecks): { config: RepoChecksConfig; refused: { command: string; why: string }[] } {
  const refused: { command: string; why: string }[] = [];
  const ok = (command: string): boolean => {
    const why = checkCommandRefusal(command);
    if (why) refused.push({ command, why });
    return why === undefined;
  };
  const map = (x: DetectedChecks['tests'][number]): SuiteConfig => {
    const { tool: _tool, why: _why, held: _held, ...suite } = x;
    if (!suite.build || ok(suite.build)) return suite as SuiteConfig;
    // The refused build is kept by name in the saved suite (the preview lists it too), not dropped.
    const { build, ...rest } = suite;
    return { ...rest, refusedBuild: { command: build, why: checkCommandRefusal(build) ?? 'refused by the check policy' } } as SuiteConfig;
  };
  return { config: { lint: d.lint.map((x) => x.command).filter(ok), tests: d.tests.filter((x) => !x.held && ok(x.command)).map(map).map((t) => JSON.parse(JSON.stringify(t)) as SuiteConfig) }, refused };
}

/** An end-to-end spec, by where it lives or how it is named (Cypress, Playwright, Detox, Maestro, Flutter, BDD features, `*.e2e.ts`). */
export function isE2ePath(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  return /(^|\/)(e2e|cypress|playwright|integration_test|patrol_test|\.maestro|androidTest|[A-Za-z]+UITests)\//.test(p) || /\.(cy|e2e|e2e-spec)\.[a-z0-9]+$/i.test(p) || /\.feature$/i.test(p);
}

/**
 * A repository setup did not configure still runs the E2E specs a change
 * wrote: the suites setup would propose for it (its own e2e script, else the framework's own runner), never one J.O.B.S cannot know the command of.
 * None when the change touched no E2E spec. Never throws.
 */
export async function e2eSuitesFor(f: ToolFiles, changed: readonly string[]): Promise<SuiteConfig[]> {
  if (!changed.some((c) => isE2ePath(c))) return [];
  try {
    const found = await detectCheckTools(f);
    return found.tests
      .filter((t) => t.kind === 'e2e' && !t.held && checkCommandRefusal(t.command) === undefined)
      .map((t) => ({ kind: 'e2e' as const, command: t.command, ...(t.framework ? { framework: t.framework } : {}), ...(t.build ? { build: t.build } : {}), ...(t.device ? { device: true } : {}) }));
  } catch {
    return [];
  }
}
