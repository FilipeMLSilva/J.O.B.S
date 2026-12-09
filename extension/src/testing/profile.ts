//the testing profile of one repository. What it is (stack, goal), which test layers it already has, which tools this
// machine has to run them, and the maturity level that follows. Pure and deterministic: the caller lists the repo's files and probes the tools. Setup calls it;
// the spike (improvement-patches/SPIKE-testing-agent.md) is the plan around it.

export type Stack = 'ios' | 'android' | 'web' | 'node-service' | 'jvm-service' | 'go-service' | 'python-service' | 'infra' | 'unknown';
export type Goal = 'ios-app' | 'android-app' | 'web-app' | 'service' | 'infrastructure' | 'library' | 'unknown';
export type Layer = 'unit' | 'e2e-mocked' | 'e2e-real' | 'behaviour' | 'contract';
/** L0 manual only, L1 unit, L2 an E2E suite J.O.B.S can run, L3 L2 plus a real-world (deployed or device) recipe. */
export type Level = 0 | 1 | 2 | 3;
export type ToolState = 'present' | 'unusable' | 'missing';

export interface RepoFacts {
  /** Repo-relative paths (a listing, at most a few thousand). */
  files: readonly string[];
  /** The suites Setup saved for the repo (`jobs.checks.repos`): what the pipeline really runs. They come first; the files fill in the rest. */
  suites?: readonly { kind: 'unit' | 'integration' | 'e2e'; command: string; framework?: string; device?: boolean; bdd?: string }[];
  /** The text of the few files the detection reads: `package.json`, `cypress.config.*`, `playwright.config.*`, `build.gradle*`, `pyproject.toml`, README. */
  read: (path: string) => string | undefined;
}

/** What this machine has, by tool name; `unusable` with why (no simulator runtime, expired credentials). */
export type ToolProbe = Readonly<Record<string, { state: ToolState; why?: string }>>;

export interface TestingProfile {
  stack: Stack;
  goal: Goal;
  layers: Layer[];
  /** The tools the layers need, with their state on this machine (and the saved command that runs them). */
  tools: { name: string; state: ToolState; why?: string; for: Layer; command?: string }[];
  level: Level;
  /** One line per gap that keeps the repo from the next level. */
  gaps: string[];
  /** Where the repo says how to test it (README sections, CI workflows, scripts), most trusted first. */
  recipeSources: string[];
}

const has = (files: readonly string[], re: RegExp): boolean => files.some((f) => re.test(f));
const deps = (pkg: string | undefined): Set<string> => {
  if (!pkg) return new Set();
  try {
    const j = JSON.parse(pkg) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return new Set([...Object.keys(j.dependencies ?? {}), ...Object.keys(j.devDependencies ?? {})]);
  } catch {
    return new Set();
  }
};

export function detectStack(r: RepoFacts): { stack: Stack; goal: Goal } {
  const f = r.files;
  if (has(f, /\.xcodeproj\/|(^|\/)Package\.swift$|(^|\/)Podfile$/)) return { stack: 'ios', goal: 'ios-app' };
  const gradle = f.filter((p) => /(^|\/)build\.gradle(\.kts)?$/.test(p)).map((p) => r.read(p) ?? '').join('\n');
  if (/com\.android\.application/.test(gradle)) return { stack: 'android', goal: 'android-app' };
  const d = deps(r.read('package.json'));
  if (['next', 'react', 'vue', '@angular/core', 'svelte', 'nuxt'].some((x) => d.has(x))) return { stack: 'web', goal: 'web-app' };
  if (['express', 'fastify', '@nestjs/core', 'koa', 'hapi'].some((x) => d.has(x))) return { stack: 'node-service', goal: 'service' };
  if (has(f, /(^|\/)go\.mod$/)) return { stack: 'go-service', goal: 'service' };
  if (has(f, /(^|\/)pom\.xml$/) || gradle) return { stack: 'jvm-service', goal: 'service' };
  const py = r.read('pyproject.toml') ?? r.read('requirements.txt') ?? '';
  if (/fastapi|django|flask/i.test(py)) return { stack: 'python-service', goal: 'service' };
  if (has(f, /\.tf$|(^|\/)(helm|k8s|kubernetes)\/|(^|\/)Chart\.yaml$/)) return { stack: 'infra', goal: 'infrastructure' };
  if (r.read('package.json') || py) return { stack: 'unknown', goal: 'library' };
  return { stack: 'unknown', goal: 'unknown' };
}

/** The tool a saved suite runs on: its framework when Setup named one, else the program its command starts. */
export function toolOfSuite(s: { command: string; framework?: string; device?: boolean }): string {
  const fw = s.framework?.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (fw) return fw === 'xctest' || fw === 'xcuitest' ? 'xcodebuild' : fw;
  const words = s.command.trim().split(/\s+/);
  const prog = ['npx', 'yarn', 'pnpm', 'npm', 'bunx'].includes(words[0] ?? '') ? (words[1] === 'run' ? words[2] : words[1]) ?? words[0]! : words[0]!;
  return prog.replace(/^\.\//, '');
}

/** The test layers the repo already has, with the tool each needs. The saved suites first (each with its command), then what the files show. */
export function detectLayers(r: RepoFacts): { layer: Layer; tool: string; command?: string; device?: boolean }[] {
  const f = r.files;
  const d = deps(r.read('package.json'));
  const out: { layer: Layer; tool: string; command?: string; device?: boolean }[] = [];
  const add = (layer: Layer, tool: string, extra: { command?: string; device?: boolean } = {}): void => {
    const had = out.find((x) => x.layer === layer && x.tool === tool);
    if (had) Object.assign(had, { ...extra, ...had });
    else out.push({ layer, tool, ...extra });
  };
  const mockedHere = has(f, /cypress\/(fixtures|support\/mocks?)\/|(^|\/)(__mocks__|mocks?|msw)\/|(^|\/)mock-?server/i);
  for (const s of r.suites ?? []) {
    const tool = toolOfSuite(s);
    const layer: Layer = s.kind !== 'e2e' ? 'unit' : s.bdd ? 'behaviour' : mockedHere ? 'e2e-mocked' : 'e2e-real';
    add(layer, tool, { command: s.command, ...(s.device ? { device: true } : {}) });
  }
  if (d.has('jest') || d.has('vitest') || has(f, /(^|\/)(jest|vitest)\.config\./)) add('unit', d.has('vitest') ? 'vitest' : 'jest');
  if (has(f, /Tests?\.swift$/)) add('unit', 'xcodebuild');
  if (has(f, /src\/test\/.*\.(kt|java)$/)) add('unit', 'gradle');
  if (has(f, /(^|\/)(test_[^/]+|[^/]+_test)\.py$/)) add('unit', 'pytest');
  if (has(f, /_test\.go$/)) add('unit', 'go');
  const cypress = f.find((p) => /(^|\/)cypress\.config\.[cm]?[jt]s$/.test(p));
  if (cypress || d.has('cypress')) {
    const conf = (cypress && r.read(cypress)) ?? '';
    const mocked = has(f, /cypress\/(fixtures|support\/mocks?)\//) || /intercept|mock/i.test(conf);
    add(mocked ? 'e2e-mocked' : 'e2e-real', 'cypress');
  }
  const pw = f.find((p) => /(^|\/)playwright\.config\.[cm]?[jt]s$/.test(p));
  if (pw || d.has('@playwright/test')) add(/route\(|mock/i.test((pw && r.read(pw)) ?? '') ? 'e2e-mocked' : 'e2e-real', 'playwright');
  if (d.has('detox')) add('e2e-mocked', 'detox');
  if (has(f, /UITests?\/.*\.swift$/)) add('e2e-real', 'xcodebuild');
  if (has(f, /\.feature$/)) add('behaviour', d.has('@cucumber/cucumber') ? 'cucumber' : 'cucumber');
  if (d.has('@pact-foundation/pact') || has(f, /(^|\/)pacts?\//)) add('contract', 'pact');
  return out;
}

/** Where the repo itself says how it is tested: CI workflows first (they run unattended), then docs. */
export function recipeSources(r: RepoFacts): string[] {
  const ci = r.files.filter((p) => /^\.github\/workflows\/.+\.ya?ml$/.test(p) && /e2e|cypress|playwright|detox|test/i.test(`${p}\n${r.read(p) ?? ''}`));
  const docs = r.files.filter((p) => /^(docs\/)?(testing|TESTING|CONTRIBUTING)[^/]*\.md$/.test(p) || /^docs\/.*test/i.test(p));
  const readme = /^#+ .*(test|e2e)/im.test(r.read('README.md') ?? '') ? ['README.md'] : [];
  return [...ci, ...docs, ...readme];
}

const E2E: ReadonlySet<Layer> = new Set(['e2e-mocked', 'e2e-real', 'behaviour']);

/** The profile: the layers whose tool works on this machine set the level; every gap to the next level is said. */
export function testingProfile(r: RepoFacts, probe: ToolProbe, opts: { realWorldRecipe?: boolean } = {}): TestingProfile {
  const { stack, goal } = detectStack(r);
  const found = detectLayers(r);
  // a device-bound suite also needs its device (a simulator or an emulator) to be up or bootable
  const toolState = (x: { tool: string; device?: boolean }): { state: ToolState; why?: string } => {
    const own = probe[x.tool] ?? { state: 'missing' as const };
    if (own.state !== 'present' || !x.device) return own;
    const dev = probe[stack === 'android' ? 'emulator' : 'simulator'] ?? { state: 'missing' as const };
    return dev.state === 'present' ? own : { state: 'unusable', why: dev.why ?? `no ${stack === 'android' ? 'emulator' : 'simulator'} here` };
  };
  const tools = found.map((x) => ({ name: x.tool, ...toolState(x), for: x.layer, ...(x.command ? { command: x.command } : {}) }));
  const usable = new Set(tools.filter((t) => t.state === 'present').map((t) => t.for));
  const e2eUsable = [...usable].some((l) => E2E.has(l));
  const level: Level = e2eUsable ? (opts.realWorldRecipe ? 3 : 2) : usable.has('unit') ? 1 : 0;
  const gaps: string[] = [];
  if (!found.some((x) => x.layer === 'unit')) gaps.push('no unit tests J.O.B.S can find');
  if (!found.some((x) => E2E.has(x.layer))) gaps.push('no end-to-end suite (Cypress, Playwright, Detox, XCUITest or Cucumber): Validation stays with a person');
  for (const t of tools.filter((x) => x.state !== 'present' && E2E.has(x.for))) gaps.push(`${t.name} is ${t.state === 'missing' ? 'not installed' : `not usable here${t.why ? ` (${t.why})` : ''}`}: its ${t.for} suite cannot run`);
  if (level === 2) gaps.push('no real-world recipe (a preview environment, a device, screenshots or recordings) for level 3');
  return { stack, goal, layers: [...new Set(found.map((x) => x.layer))], tools, level, gaps, recipeSources: recipeSources(r) };
}

