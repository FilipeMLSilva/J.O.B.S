// E7: compiles a recipe to a GitHub Actions workflow. The steps call the E4
// headless CLI by its contract only: `jobs-headless run <behaviour> [--flag value]`.
// Nothing here imports or depends on the headless host's code.
//
// GitHub's `schedule:` cron is always UTC and knows nothing about time zones
// or daylight saving. So the recipe's wall time is converted to UTC for each
// distinct UTC offset the zone has over a year. A zone with daylight saving
// therefore gets two cron lines plus a guard step that checks the real local
// time in the zone and skips the off-season firing. The conversion is written
// into a comment in the YAML so the person reading it sees why.
//
// A recipe whose action writes compiles to `workflow_dispatch` only, with a
// required `approve` input and a step guarded by it: no schedule can write.
// Free of `vscode`.

import { actionById } from './actions.js';
import { DAYS, validateRecipe, type Day, type Recipe, type TimeTrigger } from './model.js';
import { MINUTE, describeDays, resolveZone, zoneOffsetMs } from './schedule.js';

export interface CompiledWorkflow {
  yaml: string;
  /** Suggested file name under .github/workflows/. */
  fileName: string;
  /** Plain-language caveats shown to the person. */
  notes: string[];
}

export class WorkflowCompileError extends Error {}

const CRON_DOW: Record<Day, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

function oneLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
}

const q = (s: string) => JSON.stringify(s);

/** Distinct UTC offsets (ms) a zone uses between `fromMs` and a year later, sampled monthly plus around changes. */
export function offsetsOverYear(tz: string, fromMs: number): number[] {
  const set = new Set<number>();
  for (let i = 0; i <= 366; i += 3) set.add(zoneOffsetMs(fromMs + i * 86_400_000, tz));
  return [...set].sort((a, b) => a - b);
}

export interface CronLine {
  cron: string;
  offsetMinutes: number;
  utcTime: string;
  utcDays: Day[];
}

function toDay(index: number): Day {
  return DAYS[((index % 7) + 7) % 7];
}

/** The cron line for a time trigger at a given zone offset. */
export function cronFor(trigger: TimeTrigger, offsetMs: number): CronLine {
  const [h, m] = trigger.at.split(':').map(Number);
  const local = h * 60 + m;
  const utc = local - offsetMs / MINUTE;
  const dayShift = Math.floor(utc / 1440);
  const minuteOfDay = ((utc % 1440) + 1440) % 1440;
  const utcDays = trigger.days.map((d) => toDay(DAYS.indexOf(d) + dayShift));
  const dows = [...new Set(utcDays.map((d) => CRON_DOW[d]))].sort((a, b) => a - b);
  const mm = minuteOfDay % 60;
  const hh = Math.floor(minuteOfDay / 60);
  return {
    cron: `${mm} ${hh} * * ${dows.join(',')}`,
    offsetMinutes: offsetMs / MINUTE,
    utcTime: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
    utcDays: DAYS.filter((d) => utcDays.includes(d)),
  };
}

function fmtOffset(minutes: number): string {
  const sign = minutes < 0 ? '-' : '+';
  const abs = Math.abs(minutes);
  return `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Shared builder (E5). The recipe compiler below and the pipeline templates in
// headless/workflows/ are both rendered by renderWorkflow, so the safety floor
// (minimal permissions, concurrency, a timeout, the install step, the incident
// report upload) is written once.
// ---------------------------------------------------------------------------

export interface WfStep {
  name: string;
  id?: string;
  if?: string;
  uses?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
  run?: string;
  continueOnError?: boolean;
}

export interface WfSpec {
  /** Comment lines (no leading `# `). */
  header: string[];
  name: string;
  /** The `on:` block, as lines. */
  on: string[];
  /** The job-level GITHUB_TOKEN permissions. Never empty: an omitted block would mean the repo default. */
  permissions: Record<string, 'read' | 'write'>;
  concurrency: { group: string; cancelInProgress: boolean };
  jobId: string;
  jobIf?: string;
  timeoutMinutes: number;
  steps: WfStep[];
}

/** Where a headless run keeps its state; incident reports land in `incident-reports/` below it. */
export const STORAGE_DIR_EXPR = '${{ runner.temp }}/jobs-storage';

function renderStep(step: WfStep): string[] {
  const out: string[] = [];
  if (step.uses) out.push(`      - uses: ${step.uses}`, `        name: ${q(step.name)}`);
  else out.push(`      - name: ${q(step.name)}`);
  if (step.id) out.push(`        id: ${step.id}`);
  if (step.if) out.push(`        if: ${q(step.if)}`);
  if (step.continueOnError) out.push('        continue-on-error: true');
  if (step.with) {
    out.push('        with:');
    for (const [k, v] of Object.entries(step.with)) out.push(`          ${k}: ${q(v)}`);
  }
  if (step.env) {
    out.push('        env:');
    for (const [k, v] of Object.entries(step.env)) out.push(`          ${k}: ${q(v)}`);
  }
  if (step.run !== undefined) {
    if (step.run.includes('\n')) {
      out.push('        run: |');
      for (const l of step.run.replace(/\n$/, '').split('\n')) out.push(l === '' ? '' : `          ${l}`);
    } else out.push(`        run: ${q(step.run)}`);
  }
  return out;
}

export function renderWorkflow(spec: WfSpec): string {
  const lines: string[] = [];
  for (const h of spec.header) lines.push(h === '' ? '#' : `# ${h}`);
  lines.push(`name: ${q(spec.name)}`);
  lines.push(...spec.on);
  lines.push('permissions:');
  for (const [k, v] of Object.entries(spec.permissions)) lines.push(`  ${k}: ${v}`);
  lines.push('concurrency:', `  group: ${q(spec.concurrency.group)}`, `  cancel-in-progress: ${spec.concurrency.cancelInProgress}`);
  lines.push('jobs:', `  ${spec.jobId}:`, '    runs-on: ubuntu-latest', `    timeout-minutes: ${spec.timeoutMinutes}`);
  if (spec.jobIf) lines.push(`    if: ${q(spec.jobIf)}`);
  lines.push('    steps:');
  for (const step of spec.steps) lines.push(...renderStep(step));
  lines.push('');
  return lines.join('\n');
}

/** The release asset a workflow fetches when the repo has no vendored `.jobs/` folder. */
export const RELEASE_ASSET = 'jobs-headless-linux-x64.tgz';

const INSTALL_SCRIPT = [
  'set -euo pipefail',
  '# A committed .jobs/ folder first. Otherwise the release asset, fetched with the job token from GitHub',
  '# and nowhere else, and checked against its published sha256.',
  'if [ ! -f .jobs/jobs-headless ]; then',
  '  dl="$RUNNER_TEMP/jobs-dl"',
  '  mkdir -p "$dl"',
  `  gh release download --repo "$JOBS_RELEASE_REPO" --pattern '${RELEASE_ASSET}*' --dir "$dl"`,
  `  (cd "$dl" && sha256sum -c ${RELEASE_ASSET}.sha256)`,
  '  mkdir -p .jobs',
  `  (cd "$dl" && tar -xzf ${RELEASE_ASSET} -C "$GITHUB_WORKSPACE/.jobs")`,
  'fi',
  'chmod +x .jobs/jobs-headless .jobs/jobs-core',
  'echo "$GITHUB_WORKSPACE/.jobs" >> "$GITHUB_PATH"',
].join('\n');

/** Steps that put `jobs` on the runner PATH. `model` adds the Copilot CLI, `tracker` adds `uvx` for the Atlassian MCP. */
export function installSteps(opts: { model: boolean; tracker: boolean }): WfStep[] {
  const steps: WfStep[] = [
    {
      name: 'Install J.O.B.S (vendored .jobs/ or the release asset)',
      env: { GH_TOKEN: '${{ github.token }}', JOBS_RELEASE_REPO: '${{ vars.JOBS_RELEASE_REPO || github.repository }}' },
      run: INSTALL_SCRIPT,
    },
  ];
  if (opts.tracker) steps.push({ name: 'Install uv (runs the Atlassian MCP)', uses: 'astral-sh/setup-uv@v6' });
  if (opts.model) steps.push({ name: 'Install the Copilot CLI', run: 'npm install -g @github/copilot' });
  return steps;
}

/** Common environment for a headless run: a private storage path, so incident reports have one known folder. */
export function headlessEnv(mode: 'dev' | 'po' | undefined, extra: Record<string, string> = {}): Record<string, string> {
  return { JOBS_HEADLESS_STORAGEPATH: STORAGE_DIR_EXPR, ...(mode ? { JOBS_HEADLESS_MODE: mode } : {}), ...extra };
}

/** Env for steps that call the model: the E3 auth, a PAT with "Copilot Requests" in a secret. */
export const COPILOT_ENV = { COPILOT_GITHUB_TOKEN: '${{ secrets.COPILOT_GITHUB_TOKEN }}' };
/** Env for steps that read Jira. */
export const TRACKER_ENV = {
  JOBS_ATLASSIAN_TOKEN: '${{ secrets.JOBS_ATLASSIAN_TOKEN }}',
  JOBS_HEADLESS_JIRAURL: '${{ vars.JOBS_JIRA_URL }}',
  JOBS_HEADLESS_CONFLUENCEURL: '${{ vars.JOBS_CONFLUENCE_URL }}',
};

/** Last step of every workflow: the incident reports (the breakage report format is unchanged), whatever happened. */
export function incidentUploadStep(): WfStep {
  return {
    name: 'Upload incident reports',
    if: '${{ always() }}',
    uses: 'actions/upload-artifact@v4',
    with: { name: 'jobs-incident-reports', path: `${STORAGE_DIR_EXPR}/incident-reports/`, 'if-no-files-found': 'ignore', 'retention-days': '30' },
  };
}

/** The CLI behaviour that runs an automation action, where the two names differ. */
const CLI_BEHAVIOUR: Record<string, string> = { 'fetch-jira-tickets': 'inbox' };
/** The mode a behaviour needs; the sidecar refuses it in the other one. */
export const BEHAVIOUR_MODE: Record<string, 'dev' | 'po'> = { 'review-draft': 'dev', 'secret-scan': 'dev', 'story-check': 'po', 'run-ticket': 'dev' };
const NEEDS_TRACKER = new Set(['fetch-jira-tickets', 'review-draft', 'story-check', 'run-ticket', 'jira-write', 'log-work']);

/**
 * The headless CLI's behaviours (headless/src/behaviours.ts BEHAVIOURS), by CLI name. Kept in step by
 * a test in headless/ that compares the two; an action outside this set has nothing for a workflow to run.
 */
export const HEADLESS_BEHAVIOURS: readonly string[] = ['review-draft', 'plan-ticket', 'secret-scan', 'docs-search', 'story-check', 'inbox', 'archive-search', 'run-ticket', 'docs-drift'];

export function cliBehaviourFor(actionId: string): string {
  return CLI_BEHAVIOUR[actionId] ?? actionId;
}

export function compileWorkflow(input: Recipe, nowMs: number): CompiledWorkflow {
  // Re-validate: the YAML is built from these fields, so only validated text goes in.
  const checked = validateRecipe(input);
  if (!checked.recipe) throw new WorkflowCompileError(`The recipe is not valid: ${checked.errors[0]}`);
  const recipe = checked.recipe;
  const action = actionById(recipe.action.behaviour);
  if (!action) throw new WorkflowCompileError('Unknown behaviour.');
  if (!HEADLESS_BEHAVIOURS.includes(cliBehaviourFor(action.id))) {
    throw new WorkflowCompileError(`"${action.label}" cannot be exported as a workflow: the headless CLI has no "${action.id}" behaviour yet, so the workflow would fail when it ran. It still runs inside VS Code.`);
  }
  const name = oneLine(recipe.name);
  const notes: string[] = [];
  const lines: string[] = [];
  const out = (s = '') => lines.push(s);

  out(`# Generated by J.O.B.S (E7) from the automation ${q(name)}. Re-export rather than editing by hand.`);
  out('# The steps call the J.O.B.S headless CLI: `jobs-headless run <behaviour> [--flag value]`. The install step puts it on the');
  out('# runner PATH from the repo .jobs/ folder or the release asset (headless/workflows/README.md).');
  out('# Secrets used: COPILOT_GITHUB_TOKEN (model calls), JOBS_ATLASSIAN_TOKEN (Jira reads).');

  const trigger = recipe.trigger;
  let onBlock: string[] = [];
  let gate: { zone: string; at: string; dows: number[] } | undefined;
  const flags: string[] = Object.entries(recipe.action.params).map(([k, v]) => `--${k} '${v}'`);

  if (trigger.type === 'event') {
    if (trigger.event !== 'prOpened') {
      throw new WorkflowCompileError(
        trigger.event === 'editorOpened'
          ? 'An "editor opened" automation only exists inside VS Code, so it cannot become a GitHub workflow.'
          : 'A "ticket assigned" automation needs a Jira event that GitHub Actions does not receive, so it cannot become a workflow. Use a time trigger, or run it from the editor.',
      );
    }
    out('# Trigger: a pull request is opened.');
    onBlock = ['on:', '  pull_request:', '    types: [opened]', '  workflow_dispatch:'];
    if (action.params.includes('pr') && !('pr' in recipe.action.params)) flags.push('--pr "${{ github.event.pull_request.number }}"');
    if (action.params.includes('repo') && !('repo' in recipe.action.params)) flags.push('--repo "${{ github.repository }}"');
  } else if (action.writes) {
    out(`# This behaviour (${action.id}) writes, so it has NO schedule. It runs only when someone starts it by hand`);
    out('# and ticks the approve input. A schedule can never write.');
    notes.push(`${action.id} writes, so the workflow has no schedule: it runs only by hand with the approve input ticked.`);
    onBlock = ['on:', '  workflow_dispatch:'];
  } else {
    const zone = resolveZone(trigger.timezone);
    if (trigger.timezone === 'local') notes.push(`"local" was resolved to this machine's zone, ${zone}. Pick an explicit zone if the runner's people are elsewhere.`);
    const offsets = offsetsOverYear(zone, nowMs);
    const cronLines = offsets.map((o) => cronFor(trigger, o));
    const unique = [...new Map(cronLines.map((c) => [c.cron, c])).values()];
    out(`# Recipe time: ${trigger.at} ${describeDays(trigger.days)} in ${zone}.`);
    out('# GitHub `schedule:` cron is ALWAYS UTC. Converted for each UTC offset this zone has over a year:');
    for (const c of cronLines) out(`#   ${fmtOffset(c.offsetMinutes)}  ->  ${c.utcTime} UTC  ->  cron "${c.cron}"`);
    if (offsets.length > 1) {
      out('# This zone changes its offset (daylight saving), so both crons are listed and a guard step skips the');
      out('# firing that is not at the recipe\'s local time.');
      notes.push(`${zone} has daylight saving: two cron lines are emitted and a guard step skips the one that is off-season.`);
    }
    if (cronLines.some((c) => c.utcDays.join() !== [...trigger.days].join())) notes.push('Converting to UTC moves some days of the week; the cron already accounts for it.');
    notes.push('GitHub may start scheduled runs several minutes late, and disables schedules in repositories with no activity for 60 days.');
    onBlock = ['on:', '  schedule:', ...unique.map((c) => `    - cron: ${q(c.cron)}`), '  workflow_dispatch:'];
    if (offsets.length > 1) gate = { zone, at: trigger.at, dows: trigger.days.map((d) => (CRON_DOW[d] === 0 ? 7 : CRON_DOW[d])) };
  }

  if (action.writes) {
    onBlock = ['on:', '  workflow_dispatch:', '    inputs:', '      approve:', '        description: "I approve this write (required)"', '        type: boolean', '        required: true', '        default: false'];
  }

  const jobId = recipe.id;
  const steps: WfStep[] = [{ name: 'Check out', uses: 'actions/checkout@v4' }, ...installSteps({ model: action.costsModelCall, tracker: NEEDS_TRACKER.has(action.id) })];
  let runIf: string | undefined;
  if (gate) {
    steps.push({
      name: "Skip the firing that is not at the recipe's local time (daylight saving guard)",
      id: 'gate',
      run: `if [ "$GITHUB_EVENT_NAME" != "schedule" ]; then echo "go=true" >> "$GITHUB_OUTPUT"; exit 0; fi; hour=$(TZ=${gate.zone} date +%H); dow=$(TZ=${gate.zone} date +%u); case " ${gate.dows.join(' ')} " in *" $dow "*) day=1;; *) day=0;; esac; if [ "$hour" = "${gate.at.slice(0, 2)}" ] && [ "$day" = "1" ]; then echo "go=true" >> "$GITHUB_OUTPUT"; else echo "go=false" >> "$GITHUB_OUTPUT"; fi`,
    });
    runIf = "${{ steps.gate.outputs.go == 'true' }}";
  }
  steps.push({
    name: `Run ${action.id}`,
    ...(runIf ? { if: runIf } : {}),
    env: headlessEnv(BEHAVIOUR_MODE[action.id], { ...(action.costsModelCall ? COPILOT_ENV : {}), ...(NEEDS_TRACKER.has(action.id) ? TRACKER_ENV : {}), GH_TOKEN: '${{ github.token }}' }),
    run: ['jobs-headless run', cliBehaviourFor(action.id), ...flags].join(' '),
  });
  steps.push(incidentUploadStep());

  const yaml = renderWorkflow({
    header: lines.map((l) => l.replace(/^# ?/, '')),
    name: `J.O.B.S - ${name}`,
    on: onBlock,
    permissions: { contents: 'read' },
    concurrency: { group: `jobs-${jobId}`, cancelInProgress: false },
    jobId,
    jobIf: action.writes ? '${{ inputs.approve == true }}' : undefined,
    timeoutMinutes: 15,
    steps,
  });

  const safe = recipe.id.replace(/[^a-z0-9-]/g, '-');
  return { yaml, fileName: `jobs-${safe}.yml`, notes };
}
