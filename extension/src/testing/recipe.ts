// A repo's test recipe. How its tests run, in order: what is installed, what must be up first (a
// simulator, a mock server), what is built, which suites run, and where the run leaves its proof (screenshots, videos, reports). Taken from the
// most trusted place that says so: the CI workflow that runs the tests (it runs unattended, so it is complete), then the suites Setup saved, then
// the package scripts; otherwise the person's own words or a Confluence page they link (`recipeFromWords`). Pure: the caller reads the files and
// runs the programs. Every command passes the same policy as a check; an environment step has its own short list (boot a simulator or emulator).

import { isLoopbackUrl } from '../net/localHttp.js';
import { checkCommandRefusal } from '../devagent/pipeline/checkTools.js';
import { commandRefusal, fsInspectEnv, type InspectEnv, type UnsafeRule } from '../devagent/pipeline/scriptInspect.js';
import type { Layer, RepoFacts } from './profile.js';

export type RecipeStepKind = 'install' | 'prepare' | 'build' | 'run' | 'teardown';

export interface RecipeStep {
  kind: RecipeStepKind;
  command: string;
  /** Left running while the suites run (a mock server, a dev server); stopped after. */
  background?: boolean;
  /** The suite layer a `run` step proves. */
  layer?: Layer;
  /** An address that must answer before the next step (a dev server, a container's health). */
  wait?: string;
}

export interface TestRecipe {
  /** Where it came from: `ci`, `suites` (what Setup saved), `scripts` (package.json), `person`, `confluence`, `plan` (J.O.B.S's environment plan, environment.ts). */
  source: 'ci' | 'suites' | 'scripts' | 'person' | 'confluence' | 'plan';
  /** The file, page or words it was read from. */
  where: string;
  steps: RecipeStep[];
  /** Where a run leaves its proof (globs relative to the repo). */
  artifacts: string[];
  /** Commands it found and left out, and why (the policy refused them). */
  refused?: { command: string; why: string }[];
}

/** An environment step the recipe may run before the suites, beyond the check programs: a simulator or an emulator coming up. */
// A simulator by its quoted name, and a container the repo's own compose file or Dockerfile describes (J.O.B.S names its own `jobs-*`)
const PREPARE_RE = /^(xcrun simctl (boot|bootstatus) ("[\w .()-]+"|[\w.()-]+)|emulator -avd [\w.-]+( -no-(window|audio|snapshot|boot-anim))*|adb wait-for-device|docker compose up -d( --build)?|docker build -t jobs-[\w.-]+ \.|docker run -d --rm( -p \d{2,5}:\d{2,5})+ --name jobs-[\w.-]+ jobs-[\w.-]+)$/;
const TEARDOWN_RE = /^(docker compose down|docker stop jobs-[\w.-]+)$/;

/**
 * What it may run beyond the check programs and the environment steps: a read-only call to the app or service
 * running on this machine (curl to localhost, no method, no body, no output file), and reading a container's state or logs. Nothing writes outside the worktree.
 */
const CURL_RE = /^curl(\s+(-[sSfiLkv]+|--silent|--fail|--show-error|--include|--location|-m\s+\d+|--max-time\s+\d+|-H\s+'[^'\n]*'|-H\s+"[^"\n]*"))*\s+['"]?https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d{2,5})?(\/[^\s'"]*)?['"]?$/;
const READ_ONLY_RE = /^(docker compose (ps|config( -q| --quiet)?|logs( --tail \d+)?( [\w.-]+)?)|docker logs( --tail \d+)? jobs-[\w.-]+|docker ps)$/;
const CONTROL = /[;&|<>`\n\r]|\$\(|\$\{/;

/** Why the Testing agent may not run this command (undefined: it may). The check programs and the package-script check, the environment steps, the reads above. */
export function probeRefusal(command: string, env?: InspectEnv): string | undefined {
  const c = command.trim();
  if (!c) return 'the command is empty';
  if (!CONTROL.test(c) && (CURL_RE.test(c) || READ_ONLY_RE.test(c))) return undefined;
  if (PREPARE_RE.test(c) || TEARDOWN_RE.test(c)) return undefined;
  // The offline render, lint and validate forms of the stack catalogue (knowledge/testStrategies.ts), exactly these shapes
  if (!CONTROL.test(c) && OFFLINE_TOOLS.some((re) => re.test(c))) return NEVER_OFFLINE.test(c) ? 'it uses a flag that reaches a cluster, loads code from elsewhere or writes outside the checkout' : undefined;
  // a probe runs the repository's scripts (read before they run) and test runners, never a program file or inline code directly
  if (DIRECT_RE.test(c) && !PYTHON_TOOL_RE.test(c)) return 'it runs a program file or inline code directly; a probe runs the repository\'s own scripts and test runners';
  for (const u of PROBE_UNSAFE) if (u.re.test(c)) return `the command ${u.what}, which a probe never does`;
  return checkCommandRefusal(c) ?? (env ? commandRefusal(c, env, PROBE_UNSAFE) : 'the checkout could not be read, so a script the command runs cannot be checked');
}

/**
 * The Testing agent chooses its own commands, so on top of a check's rules (no git
 * changes, no publishing) a probe never deploys, never reaches a cloud or a cluster, and never migrates or seeds a database: on the command, and on every script or
 * file it runs.
 */
const DIRECT_RE = /^(node|nodejs|deno|bun|tsx|ts-node|python3?|py|ruby|perl|php|bash|sh|zsh|dash|ksh|go|cargo|dotnet|java)(\s|$)(?!(test|vet|check|clippy|build)\b)/;
const PYTHON_TOOL_RE = /^python3?\s+(-m\s+(pytest|mypy|flake8)(\s|$)|-m\s+ruff\s+check(\s|$)|-m\s+json\.tool\s+[\w./-]+$|manage\.py\s+(test|check)(\s|$))/;
/** Offline: nothing here reaches a cloud, a cluster or a backend's state. */
const OFFLINE_TOOLS: readonly RegExp[] = [
  /^terraform (fmt -check( -recursive)?|validate( -no-color)?|init -backend=false( -input=false)?( -no-color)?)$/,
  /^tflint( --(format=\w+|recursive|chdir=(?!\/)(?![\w./-]*\.\.)[\w./-]+))*$/,
  /^helm (lint|template)( [\w./=:@-]+)+$/,
  /^kubeconform( -[\w-]+)*( [\w./*-]+)+$/,
  /^kubectl kustomize [\w./-]+$/,
  /^cfn-lint( [\w./*-]+)+$/,
  /^sam validate --lint( -t [\w./-]+)?$/,
  /^npx --no-install cdk synth( --quiet| -q)? --no-lookups$/,
  /^dbt (parse|ls|list)( --select [\w.+:@*/-]+)?$/,
  /^sqlfluff (lint|parse)( [\w./=-]+)+$/,
  /^buf (lint|build)( [\w./-]+)?$/,
  /^grpcurl -plaintext (localhost|127\.0\.0\.1):\d{2,5} (list|describe( [\w.]+)?|grpc\.health\.v1\.Health\/Check)$/,
  /^php (-l [\w./-]+|artisan (test( --filter [\w\\:.-]+)?|route:list)|bin\/console (lint:(container|yaml|twig)( [\w./-]+)?|debug:router))$/,
  /^vendor\/bin\/(phpstan analyse|pint --test)( [\w./-]+)*$/,
  /^(bash|sh|zsh) -n [\w./-]+$/,
  /^shellcheck( -[\w=-]+)*( [\w./-]+)+$/,
  /^bats( -[\w-]+)*( [\w./-]+)+$/,
];
// No flag that reaches a cluster, loads code from elsewhere, or writes outside the checkout; a chart is a local path
const NEVER_OFFLINE = /--(validate|dry-run|kube-[\w-]+|post-renderer|output-dir|output-file|repo|append-rules|update-specs|fix|init|plugin-dir)\b|\s-(a|o)\s|:\/\/|\boci:|\s\/|\.\.\//;
/** A server the Testing agent may start in the background to probe (the stack catalogue's `serve`), beside the repository's own start/dev scripts. */
const SERVE_RE: readonly RegExp[] = [
  /^\.\/mvnw spring-boot:run$/,
  /^\.\/gradlew bootRun$/,
  /^go run \.$/,
  /^cargo run$/,
  /^dotnet run --project [\w./-]+ --urls http:\/\/localhost:\d{2,5}$/,
  /^uvicorn [\w.]+:\w+ --port \d{2,5}$/,
  /^flask --app [\w.]+ run( --port \d{2,5})?$/,
  /^python3? manage\.py runserver( \d{2,5})?$/,
  /^bundle exec rails server -p \d{2,5}$/,
  /^php artisan serve --port=\d{2,5}$/,
  /^mix phx\.server$/,
];
const SERVE_SCRIPT_RE = /^(npm start|(npm run|pnpm( run)?|yarn|bun run) (start|dev|serve|preview)(:[\w-]+)?)$/;

/**
 * Why the Testing agent may not serve this in the background. The repository's own start/dev/serve/preview script (read before it runs, with
 * the probe rules), or one of the known local server forms; J.O.B.S stops it after the attempt.
 */
export function serveRefusal(command: string, env?: InspectEnv): string | undefined {
  const c = command.trim();
  if (!c) return 'the command is empty';
  if (CONTROL.test(c)) return 'it chains, pipes, redirects or substitutes (one program)';
  // A "server" whose name reads like a tool that changes things is not served
  if (/(^|[^a-z])(migrat|seed|deploy|publish|release|clean|drop|reset|import|sync)/i.test(c.replace(/^\S+\s+(run\s+)?/, ''))) return 'it names a tool that changes things, not a server';
  if (SERVE_RE.some((re) => re.test(c))) return undefined;
  if (!SERVE_SCRIPT_RE.test(c)) return 'only the repository\'s own start, dev, serve or preview script, or a known local server form, is served';
  return env ? commandRefusal(c, env, PROBE_UNSAFE) : 'the checkout could not be read, so the script cannot be checked';
}
const PROBE_UNSAFE: readonly UnsafeRule[] = [
  { re: /\b(deploy|undeploy)\b/i, what: 'deploys' },
  { re: /\b(aws|gcloud|az|kubectl|helm|terraform|pulumi|cdk|serverless|sls|firebase|heroku|vercel|netlify|flyctl|eb)\s+[a-z]/i, what: 'reaches a cloud or a cluster' },
  { re: /\b(node|nodejs|deno|bun|tsx|ts-node|python3?|ruby|perl|php)(\s+-\S+)*?\s+(-[a-zA-Z]*[epc]|--eval|--print|eval)(\s|$)/, what: 'runs inline code' },
  { re: /\b(go\s+run|cargo\s+run|dotnet\s+(run|ef)|mvnw?\b[^;&|\n]*\b(exec:|spring-boot:run)|gradlew?\b[^;&|\n]*\b(bootRun|run)\b)/i, what: 'runs a program J.O.B.S cannot read first' },
  // the top-level forms are allowed (and torn down); started from inside a script, nothing would stop them
  { re: /\bdocker(-compose|\s+compose)?\s+(up|run|start|create)\b/i, what: 'starts containers J.O.B.S could not tear down' },
  { re: /\b(prisma\s+(migrate|db\s+(push|seed))|knex\s+(migrate|seed)|sequelize(-cli)?\s+db:(migrate|seed)|typeorm\s+(migration:run|schema:sync)|flyway\s+migrate|liquibase\s+update|(rails|rake)\s+db:|manage\.py\s+(migrate|flush|loaddata))/i, what: 'changes a database' },
  // A probe never rewrites files (fixers, formatters, snapshot or golden updates) nor builds into a folder of its choice
  { re: /(\bruff\s+format\b|\s--fix\b|\bprettier\b[^;&|\n]*\s--write\b|\b(jest|vitest)\b[^;&|\n]*\s(-u|--update(Snapshot)?)\b|--update-goldens\b|\bdotnet\s+format\b(?![^;&|\n]*--verify-no-changes)|\bcargo\s+fmt\b(?![^;&|\n]*--check))/, what: 'rewrites files' },
  { re: /\b(go|cargo|dotnet)\s+build\b[^;&|\n]*\s(-o|--output|--target-dir|-toolexec)\b/, what: 'builds into a folder of its choice' },
  { re: /\b(ecto\.(migrate|rollback|reset|drop)|db:(migrate|seed|reset|drop|setup)|alembic\s+(upgrade|downgrade)(?![^;&|\n]*--sql))/i, what: 'changes a database' },
];

/** The teardown that ends what probe commands started (a compose stack, a `jobs-*` container). */
export function teardownsFor(commands: readonly string[]): string[] {
  const out: string[] = [];
  if (commands.some((c) => /^docker compose up\b/.test(c.trim()))) out.push('docker compose down');
  for (const c of commands) {
    const name = /--name (jobs-[\w.-]+)/.exec(c)?.[1];
    if (name && /^docker run\b/.test(c.trim())) out.push(`docker stop ${name}`);
  }
  return [...new Set(out)];
}

/**
 * Why a recipe step may not run, or undefined. With `env` (the checkout it runs in), the package script behind the command is read too, as the pipeline's checks
 * do (a `yarn build` that was the release): one that stashes, commits, pushes, bumps a version or publishes is refused.
 */
export function stepRefusal(s: Pick<RecipeStep, 'kind' | 'command'> & { wait?: string }, env?: InspectEnv): string | undefined {
  const c = s.command.trim();
  // A `wait` is written by the Testing agent and is fetched by J.O.B.S itself: only this machine can be waited on
  if (s.wait !== undefined && !isLoopbackUrl(s.wait)) return `waits on ${s.wait}, which is not this machine; only localhost addresses can be waited on`;
  if (s.kind === 'prepare' && PREPARE_RE.test(c)) return undefined;
  if (s.kind === 'teardown') return TEARDOWN_RE.test(c) ? undefined : 'a teardown only stops what an environment step started (docker compose down, docker stop jobs-*)';
  return checkCommandRefusal(c) ?? (env ? commandRefusal(c, env) : undefined);
}

const RUN_RE = /\b(test|tests|e2e|cypress|playwright|detox|cucumber|xcodebuild\s+(test|build-for-testing|test-without-building)|gradlew?\s+\S*test|pytest|go\s+test|maestro\s+test|spec)\b/i;
// an install with nothing after it but flags (`yarn build` is not one; `yarn --frozen-lockfile` is)
const INSTALL_RE = /^(npm (ci|install|i)|yarn( install)?|pnpm (install|i)|bun install|pod install|bundle install|pip3? install( -r \S+)?|poetry install|go mod download)(\s+--?[\w=.-]+)*$/i;
const BUILD_RE = /\b(build|compile|assemble|bundle)\b/i;
const PREPARE_HINT_RE = /^(xcrun simctl|emulator |adb |npx wait-on|wait-on)|\b(mock|server|serve|start|preview)\b/i;

const layerOf = (command: string): Layer | undefined => {
  if (/\b(cucumber|\.feature|bdd)\b/i.test(command)) return 'behaviour';
  if (/\b(e2e|cypress|playwright|detox|maestro|uitests?|xcodebuild\s+test)\b/i.test(command)) return 'e2e-real';
  if (RUN_RE.test(command)) return 'unit';
  return undefined;
};

/** Sorts one shell line into a step: what it does decides its kind; `cmd &` runs in the background. */
export function stepOf(line: string): RecipeStep | undefined {
  let c = line.trim().replace(/^\$\s+/, '');
  if (!c || c.startsWith('#') || /^(echo|cd|export|set|if|fi|then|else|done|for|sleep|cat|ls|mkdir|rm|cp|mv|chmod|curl|wget|sudo|source|\.)\b/.test(c)) return undefined;
  const background = /\s&$/.test(c);
  if (background) c = c.replace(/\s&$/, '').trim();
  if (INSTALL_RE.test(c)) return { kind: 'install', command: c };
  if (PREPARE_RE.test(c) || (background && PREPARE_HINT_RE.test(c))) return { kind: 'prepare', command: c, ...(background ? { background: true } : {}) };
  const run = RUN_RE.test(c);
  if (run) {
    const layer = layerOf(c);
    return { kind: 'run', command: c, ...(layer ? { layer } : {}), ...(background ? { background: true } : {}) };
  }
  if (BUILD_RE.test(c)) return { kind: 'build', command: c };
  if (PREPARE_HINT_RE.test(c)) return { kind: 'prepare', command: c, ...(background ? { background: true } : {}) };
  return undefined;
}

/** The shell lines of a GitHub Actions workflow (`run: x` and `run: |` blocks), split on `&&`, and the paths it uploads as artifacts. */
export function workflowLines(yaml: string): { lines: string[]; uploads: string[]; uses: string[] } {
  const lines: string[] = [];
  const uploads: string[] = [];
  const uses: string[] = [];
  const rows = yaml.split(/\r?\n/);
  // the `uses` of the step being read: a `path:` is an upload only inside an upload-artifact step (a cache or checkout step has one too)
  let stepUses: string | undefined;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (/^\s*-\s/.test(row)) stepUses = undefined;
    const use = /^\s*-?\s*uses:\s*([^\s#]+)/.exec(row);
    if (use) {
      uses.push(use[1]!);
      stepUses = use[1]!;
    }
    const upload = stepUses !== undefined && /upload-artifact/.test(stepUses);
    const path = /^\s*path:\s*(.+?)\s*$/.exec(row);
    if (path && upload && !/^[|>]/.test(path[1]!)) uploads.push(...path[1]!.split(/\s*,\s*/).map((p) => p.replace(/^['"]|['"]$/g, '')).filter(Boolean));
    if (path && upload && /^[|>]/.test(path[1]!)) {
      const indent = (rows[i + 1] ?? '').match(/^\s*/)![0].length;
      while (i + 1 < rows.length && (rows[i + 1] ?? '').match(/^\s*/)![0].length >= indent && (rows[i + 1] ?? '').trim()) uploads.push(rows[++i]!.trim());
      continue;
    }
    const run = /^(\s*)-?\s*run:\s*(.*)$/.exec(row);
    if (!run) continue;
    const head = run[2]!.trim();
    if (head && !/^[|>][-+]?$/.test(head)) {
      lines.push(head.replace(/^['"]|['"]$/g, ''));
      continue;
    }
    const indent = (rows[i + 1] ?? '').match(/^\s*/)![0].length;
    while (i + 1 < rows.length && ((rows[i + 1] ?? '').trim() === '' || (rows[i + 1] ?? '').match(/^\s*/)![0].length >= indent) && indent > run[1]!.length) {
      i++;
      const l = rows[i]!.trim();
      if (l) lines.push(l);
    }
  }
  return { lines: lines.flatMap((l) => l.split(/\s+&&\s+/)), uploads: uploads.filter((u) => !/^[|>!]/.test(u)), uses };
}

/** Where each runner leaves its proof by default. */
export function defaultArtifacts(tools: readonly string[]): string[] {
  const out: string[] = [];
  for (const t of tools) {
    if (t === 'cypress') out.push('cypress/screenshots/**', 'cypress/videos/**');
    if (t === 'playwright') out.push('playwright-report/**', 'test-results/**');
    if (t === 'detox') out.push('artifacts/**');
    if (t === 'xcodebuild') out.push('**/*.xcresult');
    if (t === 'jest' || t === 'vitest') out.push('coverage/lcov-report/index.html', 'reports/**', 'junit.xml');
    if (t === 'cucumber') out.push('reports/**', 'cucumber-report.*');
  }
  return [...new Set(out)];
}

const finish = (source: TestRecipe['source'], where: string, raw: RecipeStep[], artifacts: string[]): TestRecipe | undefined => {
  const steps: RecipeStep[] = [];
  const refused: { command: string; why: string }[] = [];
  for (const s of raw) {
    if (steps.some((x) => x.command === s.command)) continue;
    const why = stepRefusal(s);
    if (why) refused.push({ command: s.command, why });
    else steps.push(s);
  }
  if (!steps.some((s) => s.kind === 'run')) return undefined;
  return { source, where, steps, artifacts: [...new Set(artifacts.map(cleanGlob).filter((g): g is string => g !== undefined))], ...(refused.length ? { refused } : {}) };
};

/** A CI workflow that runs tests, as a recipe: the E2E workflow first (it proves the most), then any test workflow. */
export function recipeFromCi(r: RepoFacts, tools: readonly string[] = []): TestRecipe | undefined {
  const flows = r.files.filter((p) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p)).map((p) => ({ p, text: r.read(p) ?? '' }));
  const ranked = flows.filter((f) => RUN_RE.test(f.text)).sort((a, b) => Number(/e2e|cypress|playwright|detox|uitest/i.test(`${b.p}\n${b.text}`)) - Number(/e2e|cypress|playwright|detox|uitest/i.test(`${a.p}\n${a.text}`)));
  for (const f of ranked) {
    const { lines, uploads, uses } = workflowLines(f.text);
    const steps = lines.map(stepOf).filter((s): s is RecipeStep => s !== undefined);
    // the official actions run the suite themselves
    if (uses.some((u) => /^cypress-io\/github-action/.test(u)) && !steps.some((s) => /cypress/.test(s.command))) steps.push({ kind: 'run', command: 'npx cypress run', layer: 'e2e-real' });
    const recipe = finish('ci', f.p, steps, [...uploads, ...defaultArtifacts(tools)]);
    if (recipe) return recipe;
  }
  return undefined;
}

/** The suites Setup saved, as a recipe: each one's build, then the suite. */
export function recipeFromSuites(suites: NonNullable<RepoFacts['suites']>, tools: readonly string[] = []): TestRecipe | undefined {
  const steps: RecipeStep[] = [];
  for (const s of suites as readonly (NonNullable<RepoFacts['suites']>[number] & { build?: string })[]) {
    if (s.build) steps.push({ kind: 'build', command: s.build });
    steps.push({ kind: 'run', command: s.command, layer: s.kind !== 'e2e' ? 'unit' : s.bdd ? 'behaviour' : 'e2e-real' });
  }
  return finish('suites', 'jobs.checks.repos', steps, defaultArtifacts(tools));
}

/** The package scripts that run tests (`test`, `test:e2e`, `cy:run`, `e2e`), as a recipe. */
export function recipeFromScripts(r: RepoFacts, tools: readonly string[] = []): TestRecipe | undefined {
  let scripts: Record<string, unknown> = {};
  try {
    scripts = (JSON.parse(r.read('package.json') ?? '{}') as { scripts?: Record<string, unknown> }).scripts ?? {};
  } catch {
    return undefined;
  }
  const pm = r.files.includes('yarn.lock') ? 'yarn' : r.files.includes('pnpm-lock.yaml') ? 'pnpm' : 'npm run';
  const names = Object.keys(scripts).filter((n) => /^(test|e2e|cy:run|cypress:run)$|^test:(unit|e2e|integration|ci)$|^e2e:/.test(n));
  const steps = names.map((n) => ({ kind: 'run' as const, command: `${pm} ${n}`, ...(layerOf(`${n} ${String(scripts[n])}`) ? { layer: layerOf(`${n} ${String(scripts[n])}`)! } : {}) }));
  return finish('scripts', 'package.json', steps, defaultArtifacts(tools));
}

/** The person's words or a Confluence page: the commands in it (code spans, fenced blocks, `$ ` lines). */
export function recipeFromWords(text: string, source: 'person' | 'confluence', where: string, tools: readonly string[] = []): TestRecipe | undefined {
  const cmds: string[] = [];
  for (const m of text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) cmds.push(...m[1]!.split(/\r?\n/));
  for (const m of text.matchAll(/`([^`\n]{3,200})`/g)) cmds.push(m[1]!);
  for (const l of text.split(/\r?\n/)) if (/^\s*\$\s+\S/.test(l)) cmds.push(l);
  const steps = cmds.flatMap((c) => c.split(/\s+&&\s+/)).map(stepOf).filter((s): s is RecipeStep => s !== undefined);
  return finish(source, where, steps, defaultArtifacts(tools));
}

/** The most trusted recipe the repo has: CI, then the saved suites, then the scripts. Undefined: J.O.B.S asks the person. */
export function extractRecipe(r: RepoFacts, tools: readonly string[] = []): TestRecipe | undefined {
  return recipeFromCi(r, tools) ?? (r.suites?.length ? recipeFromSuites(r.suites, tools) : undefined) ?? recipeFromScripts(r, tools);
}

/** One line per step, as the Setup screen and the PR body show it. */
export function recipeLines(t: TestRecipe): string[] {
  const word: Record<RecipeStepKind, string> = { install: 'Install', prepare: 'Prepare', build: 'Build', run: 'Run', teardown: 'Afterwards' };
  return t.steps.map((s, i) => `${i + 1}. ${word[s.kind]}: \`${s.command}\`${s.background ? ' (left running while the suites run)' : ''}${s.wait ? ` (until ${s.wait} answers)` : ''}${s.layer ? ` (${s.layer})` : ''}`);
}

// --- running it ---------------------------------------------------------------------------------------------------------------

export interface RecipeExec {
  /** Runs one command to its end. */
  run(command: string, cwd: string, timeoutMs: number): Promise<{ code: number | null; output: string; timedOut: boolean }>;
  /** Starts one command and leaves it running; `stop` ends it (and its children). */
  start(command: string, cwd: string): { stop: () => void };
  /** True once the address answers (any HTTP status below 500), false after `ms`. Absent: not waited for. */
  waitFor?(url: string, ms: number): Promise<boolean>;
}

export interface DryRun {
  ok: boolean;
  /** What happened, step by step, in words. */
  detail: string;
  /** The step that failed. */
  failed?: RecipeStep;
}

/**
 * Runs the recipe once (Setup's dry run, on the person's say-so): its environment, builds and suites in order, with the background steps up while
 * they run. Install steps are skipped (the checkout is the person's own, already set up). The first failure stops it. Never throws.
 */
export async function dryRun(t: TestRecipe, cwd: string, exec: RecipeExec, timeoutMs = 15 * 60_000): Promise<DryRun> {
  const said: string[] = [];
  const up: { stop: () => void }[] = [];
  const env = fsInspectEnv(cwd);
  try {
    for (const s of t.steps) {
      if (s.kind === 'install') {
        said.push(`skipped \`${s.command}\` (install)`);
        continue;
      }
      const why = stepRefusal(s, env);
      if (why) return { ok: false, detail: [...said, `refused \`${s.command}\`: ${why}`].join('; '), failed: s };
      if (s.kind === 'teardown') continue;
      if (s.background) {
        up.push(exec.start(s.command, cwd));
        said.push(`started \`${s.command}\``);
        if (s.wait && exec.waitFor && !(await exec.waitFor(s.wait, 180_000))) return { ok: false, detail: [...said, `${s.wait} did not answer within 3 minutes`].join('; '), failed: s };
        continue;
      }
      const r = await exec.run(s.command, cwd, timeoutMs).catch((e: unknown) => ({ code: 127, output: String(e), timedOut: false }));
      if (r.timedOut || r.code !== 0) {
        const tail = r.output.trim().split(/\r?\n/).slice(-3).join(' / ').slice(0, 300);
        return { ok: false, detail: [...said, `\`${s.command}\` ${r.timedOut ? 'timed out' : `failed (exit ${r.code ?? '?'})`}${tail ? `: ${tail}` : ''}`].join('; '), failed: s };
      }
      said.push(`\`${s.command}\` passed`);
      if (s.wait && exec.waitFor && !(await exec.waitFor(s.wait, 180_000))) return { ok: false, detail: [...said, `${s.wait} did not answer within 3 minutes`].join('; '), failed: s };
    }
    return { ok: true, detail: said.join('; ') };
  } finally {
    await stopAll(t, cwd, exec, up);
  }
}

/** Ends what an environment started: the background steps, then the teardown steps (never throws). */
async function stopAll(t: TestRecipe | undefined, cwd: string, exec: RecipeExec, up: readonly { stop: () => void }[]): Promise<void> {
  for (const u of up) {
    try {
      u.stop();
    } catch {
      // already gone
    }
  }
  for (const s of t?.steps.filter((x) => x.kind === 'teardown' && !stepRefusal(x)) ?? []) await exec.run(s.command, cwd, 120_000).catch(() => undefined);
}

/** The environment of a pipeline run (the Tests step): the recipe's prepare steps only, the suites run as Setup saved them. */
export async function prepareFor(t: TestRecipe | undefined, cwd: string, exec: RecipeExec, timeoutMs = 3 * 60_000, env: InspectEnv = fsInspectEnv(cwd)): Promise<{ notes: string[]; stop: () => Promise<void> }> {
  const notes: string[] = [];
  const up: { stop: () => void }[] = [];
  for (const s of t?.steps.filter((x) => x.kind === 'prepare') ?? []) {
    const why = stepRefusal(s, env);
    if (why) {
      notes.push(`\`${s.command}\` was not run: ${why}`);
      continue;
    }
    if (s.background) {
      up.push(exec.start(s.command, cwd));
      notes.push(`started \`${s.command}\` for the suites`);
    } else {
      const r = await exec.run(s.command, cwd, timeoutMs).catch(() => ({ code: 1, output: '', timedOut: false }));
      // a simulator that is already booted answers non-zero: that is not a failure of the environment
      notes.push(r.code === 0 ? `ran \`${s.command}\`` : `\`${s.command}\` did not succeed (${r.timedOut ? 'timed out' : `exit ${r.code ?? '?'}`}); the suites run anyway`);
    }
    if (s.wait && exec.waitFor) notes.push((await exec.waitFor(s.wait, 180_000)) ? `${s.wait} answered` : `${s.wait} did not answer within 3 minutes; the suites run anyway`);
  }
  let stopping: Promise<void> | undefined;
  // awaited by the caller: the next run of the suites (a flaky suite's second run) must not race this teardown
  return { notes, stop: () => (stopping ??= stopAll(t, cwd, exec, up)) };
}

/** An artifact glob inside the repo: `./` dropped; absolute, home-relative, `..` or variable paths are refused (undefined). */
export function cleanGlob(glob: string): string | undefined {
  const g = glob.trim().replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!g || /^([/\\~$]|[A-Za-z]:)/.test(g) || g.split(/[/\\]/).includes('..') || /\$\{?\w/.test(g)) return undefined;
  return g;
}

/** A glob (`**`, `*`) as a test for a repo-relative path; one with no wildcard also matches everything under it (an uploaded folder). */
export function globTest(raw: string): (path: string) => boolean {
  const glob = cleanGlob(raw);
  if (glob === undefined) return () => false;
  if (!/[*?[]/.test(glob)) return (p) => p === glob || p.startsWith(`${glob}/`);
  const body = glob
    .split(/(\*\*\/|\*\*|\*)/)
    .map((part) => (part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')))
    .join('');
  const re = new RegExp(`^${body}$`);
  return (p) => re.test(p);
}
