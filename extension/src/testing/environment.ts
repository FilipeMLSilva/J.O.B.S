//the environment plan of one repository. Pure: the repo's files
// and this machine's probes in, one plan out. A plan is CONCRETE when every tool it needs works here and it runs an end-to-end layer that can prove criteria.

import { detectStack, type Layer, type RepoFacts, type Stack, type ToolProbe, type ToolState } from './profile.js';
import { stepRefusal, type RecipeStep, type TestRecipe } from './recipe.js';

export type EnvKind = 'mobile-ios' | 'mobile-android' | 'web-local' | 'service-docker' | 'suites';

export interface EnvRequirement {
  tool: string;
  /** What it is for, in words. */
  for: string;
  state: ToolState;
  why?: string;
  /** Nice to have: the plan runs without it. */
  optional?: boolean;
}

export interface EnvPlan {
  kind: EnvKind;
  /** One line: what runs where. */
  title: string;
  /** Every required tool works here and an E2E layer proves the criteria: J.O.B.S can validate on its own once a dry run passes. */
  concrete: boolean;
  requires: EnvRequirement[];
  /** The steps, as a recipe (source `plan`). */
  recipe: TestRecipe;
  /** What else proves the change: the address J.O.B.S calls (the app, the service's health) and AWS read-only lookups after a deploy. */
  verify: { http?: { baseUrl: string; health: string }; aws?: { usable: boolean; why?: string } };
  /** What keeps it from being concrete (each one a sentence). */
  missing: string[];
  /** Where each piece came from. */
  basis: string[];
}

type Suite = NonNullable<RepoFacts['suites']>[number] & { build?: string };

const scriptsOf = (r: RepoFacts): Record<string, string> => {
  try {
    const s = (JSON.parse(r.read('package.json') ?? '{}') as { scripts?: Record<string, unknown> }).scripts ?? {};
    return Object.fromEntries(Object.entries(s).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
};
const depsOf = (r: RepoFacts): Set<string> => {
  try {
    const j = JSON.parse(r.read('package.json') ?? '{}') as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return new Set([...Object.keys(j.dependencies ?? {}), ...Object.keys(j.devDependencies ?? {})]);
  } catch {
    return new Set();
  }
};
const pmOf = (r: RepoFacts): string => (r.files.includes('yarn.lock') ? 'yarn' : r.files.includes('pnpm-lock.yaml') ? 'pnpm' : 'npm run');
const run = (pm: string, script: string): string => (pm === 'npm run' && script === 'test' ? 'npm test' : `${pm} ${script}`);

const need = (probe: ToolProbe, tool: string, what: string, optional = false): EnvRequirement => {
  const p = probe[tool] ?? { state: 'missing' as const };
  return { tool, for: what, state: p.state, ...(p.why ? { why: p.why } : {}), ...(optional ? { optional: true } : {}) };
};

/** The E2E suite to run: the one Setup saved, else the package script that runs E2E tests. */
function e2eSuite(r: RepoFacts, scripts: Record<string, string>, pm: string, framework: RegExp): { command: string; build?: string; from: string } | undefined {
  const saved = (r.suites ?? []).find((s) => s.kind === 'e2e' && (framework.test(s.framework ?? '') || framework.test(s.command))) ?? (r.suites ?? []).find((s) => s.kind === 'e2e');
  if (saved) return { command: saved.command, ...((saved as Suite).build ? { build: (saved as Suite).build! } : {}), from: 'the E2E suite Setup saved' };
  const name = ['test:e2e', 'e2e', 'cy:run', 'cypress:run', 'test:e2e:ci'].find((n) => scripts[n]);
  if (!name) return undefined;
  const build = ['test:e2e:build', 'e2e:build'].find((n) => scripts[n]);
  return { command: run(pm, name), ...(build ? { build: run(pm, build) } : {}), from: `the package script \`${name}\`` };
}

/** The script that names a node runner file (`node cypress/support/run-e2e.js`) and that file's text. */
const runnerText = (r: RepoFacts, scripts: Record<string, string>, cmd: string): string => {
  const name = cmd.split(/\s+/).pop() ?? '';
  const body = scripts[name] ?? '';
  const file = /\bnode\s+(\S+\.[cm]?js)\b/.exec(body)?.[1];
  return `${body}\n${file ? (r.read(file.replace(/^\.\//, '')) ?? '') : ''}`;
};

/** A plan's recipe from its steps; a step the policy refuses is left out and named. */
const recipeOf = (where: string, steps: RecipeStep[], artifacts: string[]): TestRecipe => {
  const ok = steps.filter((s) => !stepRefusal(s));
  const refused = steps.filter((s) => stepRefusal(s)).map((s) => ({ command: s.command, why: stepRefusal(s)! }));
  return { source: 'plan', where, steps: ok, artifacts: [...new Set(artifacts)], ...(refused.length ? { refused } : {}) };
};

const finish = (p: Omit<EnvPlan, 'concrete' | 'missing'>, provesCriteria: boolean, extraMissing: string[] = []): EnvPlan => {
  const missing = [
    ...p.requires.filter((x) => !x.optional && x.state !== 'present').map((x) => `${x.tool} ${x.state === 'missing' ? 'is not installed' : `is not usable here${x.why ? ` (${x.why})` : ''}`}: needed ${x.for}`),
    ...extraMissing,
    ...(p.recipe.refused ?? []).map((x) => `\`${x.command}\` is refused (${x.why})`),
  ];
  return { ...p, concrete: provesCriteria && missing.length === 0 && p.recipe.steps.some((s) => s.kind === 'run'), missing };
};

function iosPlan(r: RepoFacts, probe: ToolProbe, scripts: Record<string, string>, pm: string, deps: Set<string>): EnvPlan {
  const detox = deps.has('detox') || r.files.some((f) => /(^|\/)\.detoxrc(\.[cm]?js|\.json)?$|(^|\/)detox\.config\./.test(f));
  const conf = r.files.find((f) => /(^|\/)\.detoxrc(\.[cm]?js|\.json)?$/.test(f));
  // the simulator Detox asks for: the last quoted name on the device's `type:` line (`process.env.X || 'iPhone 16e'`)
  const typeLine = (conf ? (r.read(conf) ?? '') : '').split(/\r?\n/).find((l) => /^\s*type:/.test(l) && /iPhone|iPad/.test(l));
  const device = typeLine ? [...typeLine.matchAll(/['"]((?:iPhone|iPad)[^'"]*)['"]/g)].pop()?.[1] : undefined;
  const suite = e2eSuite(r, scripts, pm, /detox|xcui|xcodebuild/i);
  const requires: EnvRequirement[] = [
    need(probe, 'xcodebuild', 'to build the app for the simulator'),
    need(probe, 'simulator', `to run it${device ? ` (Detox asks for an ${device})` : ''}`),
    ...(detox ? [need(probe, 'detox', 'to drive the app (its XCUITest runner)')] : []),
    need(probe, 'xcbeautify', "to make xcodebuild's output readable in the reports", true),
  ];
  const steps: RecipeStep[] = suite ? [...(suite.build ? [{ kind: 'build' as const, command: suite.build }] : []), { kind: 'run', command: suite.command, layer: 'e2e-real' as Layer }] : [];
  const artifacts = ['artifacts/**', '**/*.xcresult', 'e2e/artifacts/**'];
  return finish(
    {
      kind: 'mobile-ios',
      title: `iOS app on the simulator${device ? ` (${device})` : ''}${detox ? ', driven by Detox and its XCUITest runner' : ', driven by XCUITest'}`,
      requires,
      recipe: recipeOf('J.O.B.S environment plan (iOS simulator)', steps, artifacts),
      verify: {},
      basis: [`the stack: iOS (${r.files.find((f) => /\.xcodeproj\/project\.pbxproj$/.test(f) && !/^docs\//.test(f))?.split('/').slice(0, -1).join('/') ?? 'an Xcode project'})`, ...(conf ? [`the Detox configuration ${conf}${device ? ` names ${device}` : ''}`] : []), ...(suite ? [suite.from] : [])],
    },
    true,
    suite ? [] : ['no E2E command was found (a `test:e2e` script or an E2E suite in Setup)'],
  );
}

function webPlan(r: RepoFacts, probe: ToolProbe, scripts: Record<string, string>, pm: string, deps: Set<string>): EnvPlan {
  const tool = deps.has('@playwright/test') || r.files.some((f) => /playwright\.config\./.test(f)) ? 'playwright' : 'cypress';
  const suite = e2eSuite(r, scripts, pm, new RegExp(tool, 'i'));
  const confPath = r.files.find((f) => new RegExp(`(^|/)${tool}\\.config\\.[cm]?[jt]s$`).test(f));
  const conf = confPath ? (r.read(confPath) ?? '') : '';
  const port = /localhost:(\d{2,5})/.exec(conf)?.[1] ?? (deps.has('next') || deps.has('nuxt') ? '3000' : deps.has('vite') ? '5173' : '3000');
  const baseUrl = `http://localhost:${port}`;
  // a runner that builds and starts the app itself (a node runner script, start-server-and-test) needs no server of J.O.B.S's
  const runner = suite ? runnerText(r, scripts, suite.command) : '';
  const selfHosted = /start-server-and-test|concurrently|wait-on/.test(runner) || /\b(starts?|spawn|server\.js|listen)\b/.test(runner.split('\n').slice(1).join('\n'));
  const dev = ['dev', 'start:dev', 'start'].find((n) => scripts[n]);
  const steps: RecipeStep[] = [
    ...(!selfHosted && dev ? [{ kind: 'prepare' as const, command: run(pm, dev), background: true, wait: baseUrl }] : []),
    ...(suite ? [{ kind: 'run' as const, command: suite.command, layer: 'e2e-mocked' as Layer }] : []),
  ];
  const artifacts = [...(tool === 'cypress' ? ['cypress/screenshots/**', 'cypress/videos/**'] : ['playwright-report/**', 'test-results/**']), ...(/artifacts/.test(runner) ? ['artifacts/**'] : [])];
  return finish(
    {
      kind: 'web-local',
      title: `the app on ${baseUrl}, ${tool === 'cypress' ? 'Cypress' : 'Playwright'} against it${selfHosted ? ' (the E2E runner starts the app itself)' : ''}`,
      requires: [need(probe, 'node', 'to run the app and the runner'), need(probe, tool, 'to run the E2E suite')],
      recipe: recipeOf(`J.O.B.S environment plan (${tool} on localhost)`, steps, artifacts),
      verify: { http: { baseUrl, health: baseUrl } },
      basis: [`the stack: a web app${confPath ? `; ${confPath} points at ${baseUrl}` : ''}`, ...(suite ? [suite.from] : []), selfHosted ? 'the E2E runner builds and starts the app on its own' : dev ? `the package script \`${dev}\` serves it` : 'no script serves the app'],
    },
    true,
    [...(suite ? [] : [`no E2E command was found (a \`test:e2e\` script running ${tool})`]), ...(!selfHosted && !dev ? ['no script serves the app on localhost (`dev` or `start`)'] : [])],
  );
}

function servicePlan(r: RepoFacts, probe: ToolProbe, scripts: Record<string, string>, pm: string, name: string): EnvPlan {
  const compose = r.files.find((f) => /^(docker-)?compose\.ya?ml$/.test(f));
  const dockerfile = r.files.find((f) => /^Dockerfile$/.test(f));
  const composeText = compose ? (r.read(compose) ?? '') : '';
  const port = /-\s*['"]?(\d{2,5}):\d{2,5}['"]?/.exec(composeText)?.[1] ?? /^EXPOSE\s+(\d{2,5})/m.exec(dockerfile ? (r.read(dockerfile) ?? '') : '')?.[1] ?? '8080';
  const baseUrl = `http://localhost:${port}`;
  const healthPath = r.files.some((f) => /health|status/i.test(f) && /\.(ts|js|py|go|java|kt)$/.test(f)) ? `${baseUrl}/health` : baseUrl;
  const tag = `jobs-${name.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'service'}`;
  const deploy: RecipeStep[] = compose
    ? [{ kind: 'prepare', command: 'docker compose up -d --build', wait: healthPath }, { kind: 'teardown', command: 'docker compose down' }]
    : dockerfile
      ? [{ kind: 'prepare', command: `docker build -t ${tag} .` }, { kind: 'prepare', command: `docker run -d --rm -p ${port}:${port} --name ${tag} ${tag}`, wait: healthPath }, { kind: 'teardown', command: `docker stop ${tag}` }]
      : [];
  // an API suite run against the deployed service proves the criteria; unit tests alone do not
  const api = (r.suites ?? []).find((s) => s.kind === 'e2e' || s.kind === 'integration') ?? (['test:e2e', 'test:integration', 'test:api', 'e2e'].map((n) => (scripts[n] ? { command: run(pm, n) } : undefined)).find(Boolean) as { command: string } | undefined);
  const aws = probe.aws;
  const steps: RecipeStep[] = [...deploy, ...(api ? [{ kind: 'run' as const, command: api.command, layer: 'e2e-real' as Layer }] : [])];
  return finish(
    {
      kind: 'service-docker',
      title: `the service in Docker on ${baseUrl}${api ? `, \`${api.command}\` against it` : ''}, its health called by J.O.B.S`,
      requires: [need(probe, 'docker', 'to deploy the service locally'), need(probe, 'aws', 'for read-only lookups after a deploy (logs, the deployed service)', true)],
      recipe: recipeOf('J.O.B.S environment plan (Docker deploy)', steps, ['reports/**', 'coverage/lcov-report/index.html']),
      verify: { http: { baseUrl, health: healthPath }, ...(aws ? { aws: { usable: aws.state === 'present', ...(aws.why ? { why: aws.why } : {}) } } : {}) },
      basis: [compose ? `${compose} deploys it` : dockerfile ? 'its Dockerfile builds it' : 'no Dockerfile or compose file', `it listens on ${port}`],
    },
    api !== undefined,
    [...(deploy.length ? [] : ['no Dockerfile or compose file to deploy it from']), ...(api ? [] : ['no API or integration suite runs against the deployed service: J.O.B.S can deploy it and call its health, but nothing proves the criteria'])],
  );
}

/** The environment plan of a repository: the most capable one its stack allows. */
export function planEnvironment(r: RepoFacts, probe: ToolProbe, name = 'service'): EnvPlan {
  const { stack } = detectStack(r);
  const scripts = scriptsOf(r);
  const deps = depsOf(r);
  const pm = pmOf(r);
  const mobileIos: boolean = stack === 'ios' || (deps.has('react-native') && r.files.some((f) => /^ios\/.+\.xcodeproj\//.test(f)));
  if (mobileIos) return iosPlan(r, probe, scripts, pm, deps);
  const web = stack === 'web' || deps.has('cypress') || deps.has('@playwright/test');
  if (web && (deps.has('cypress') || deps.has('@playwright/test') || r.files.some((f) => /(cypress|playwright)\.config\./.test(f)))) return webPlan(r, probe, scripts, pm, deps);
  const service: Stack[] = ['node-service', 'jvm-service', 'go-service', 'python-service'];
  if (service.includes(stack) || r.files.some((f) => /^(Dockerfile|(docker-)?compose\.ya?ml)$/.test(f))) return servicePlan(r, probe, scripts, pm, name);
  const units = (r.suites ?? []).filter((s) => s.kind !== 'e2e');
  return finish(
    { kind: 'suites', title: 'the saved suites only', requires: [], recipe: recipeOf('the saved suites', units.map((s) => ({ kind: 'run', command: s.command, layer: 'unit' })), []), verify: {}, basis: [`the stack: ${stack}`] },
    false,
    ['nothing in the repository runs it end to end (no app to drive, no service to deploy)'],
  );
}

/** The plan in words, for the scan report and the story J.O.B.S drafts. */
export function planLines(p: EnvPlan): string[] {
  const out = [`**Environment:** ${p.title}. ${p.concrete ? 'Concrete: J.O.B.S can run it once its dry run passes.' : 'Not concrete yet.'}`];
  if (p.requires.length) out.push('', '| Needs | For | Here |', '|---|---|---|', ...p.requires.map((x) => `| ${x.tool}${x.optional ? ' (optional)' : ''} | ${x.for} | ${x.state === 'present' ? 'ready' : x.state === 'missing' ? 'not installed' : `not usable${x.why ? `: ${x.why}` : ''}`} |`));
  if (p.verify.http) out.push('', `J.O.B.S calls ${p.verify.http.health} to know the environment is up.`);
  if (p.verify.aws) out.push(p.verify.aws.usable ? 'After a deploy, J.O.B.S can look things up in AWS (read-only).' : `AWS lookups are not available here${p.verify.aws.why ? ` (${p.verify.aws.why})` : ''}.`);
  if (p.missing.length) out.push('', '**Missing:**', ...p.missing.map((m) => `- ${m}`));
  out.push('', `_Why this plan: ${p.basis.join('; ')}._`);
  return out;
}
