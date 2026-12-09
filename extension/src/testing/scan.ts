// The scan of one repo, from its checkout. Lists its files (`git ls-files`, so `.github/workflows` is
// seen), reads the few the detection needs, takes the suites Setup saved, probes this machine's tools, and keeps the result (testing/store.ts). The
// repo's own `.jobs/testing.json` wins for what it says (the team's recipe, how it is tested by hand). Everything outside is a port.

import { probeTools, toolsToProbe, type ProbeRun } from './probe.js';
import { testingProfile, detectLayers, detectStack, type Level, type RepoFacts } from './profile.js';
import { extractRecipe, recipeLines, type DryRun } from './recipe.js';
import { planEnvironment, planLines } from './environment.js';
import { detectStacks, strategiesFor, strategyLine, toolsForStacks } from '../knowledge/testStrategies.js';
import type { ProfileStore, StoredProfile } from './store.js';

export interface ScanPorts {
  run: ProbeRun;
  /** A file's text by absolute path; undefined when it is not there. */
  read: (path: string) => Promise<string | undefined>;
  /** The suites Setup saved for the repo (`jobs.checks.repos`). */
  suites: (repo: string) => RepoFacts['suites'];
  store: ProfileStore;
  now: () => number;
}

/** The files the detection reads, by path (relative to the repo). */
const WANTED = /^(\.detoxrc(\.[cm]?js|\.json)?|Dockerfile|(docker-)?compose\.ya?ml|package\.json|pyproject\.toml|requirements\.txt|README\.md|Gemfile|composer\.json|pubspec\.yaml|template\.ya?ml|serverless\.ya?ml|(.*\/)?build\.gradle(\.kts)?|(.*\/)?(cypress|playwright)\.config\.[cm]?[jt]s|\.github\/workflows\/[^/]+\.ya?ml|(docs\/)?(testing|TESTING|CONTRIBUTING)[^/]*\.md)$/;

export async function scanRepo(repo: { name: string; path: string }, p: ScanPorts): Promise<StoredProfile> {
  const listed = await p.run('git', ['ls-files'], repo.path).catch(() => ({ ok: false, out: '' }));
  const files = listed.ok ? listed.out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 50_000) : [];
  const texts = new Map<string, string>();
  await Promise.all(
    files.filter((f) => WANTED.test(f)).slice(0, 60).map(async (f) => {
      const t = await p.read(`${repo.path}/${f}`).catch(() => undefined);
      if (t !== undefined) texts.set(f, t.slice(0, 200_000));
    }),
  );
  // The stack catalogue reads nested package.json files and the head of a few templates (a CloudFormation header anywhere)
  const heads = files.filter((f) => (/(^|\/)package\.json$/.test(f) || (/\.(ya?ml|json|template)$/.test(f) && !/(^|\/)(package-lock|tsconfig|composer\.lock)\.json$/.test(f))) && !/^\.github\/|(^|\/)(node_modules|docs?|tests?|__tests__|fixtures)\//.test(f) && !texts.has(f)).slice(0, 30);
  await Promise.all(heads.map(async (f) => {
    const t = await p.read(`${repo.path}/${f}`).catch(() => undefined);
    if (t !== undefined) texts.set(f, /package\.json$/.test(f) ? t.slice(0, 200_000) : t.slice(0, 4000));
  }));
  // the node runner files the package scripts name (`node cypress/support/run-e2e.js`): the plan reads whether they start the app themselves
  const runners = [...(texts.get('package.json') ?? '').matchAll(/\bnode\s+(?:\.\/)?([\w./-]+\.[cm]?js)\b/g)].map((m) => m[1]!).filter((f) => files.includes(f)).slice(0, 6);
  await Promise.all(runners.map(async (f) => {
    const t = await p.read(`${repo.path}/${f}`).catch(() => undefined);
    if (t !== undefined) texts.set(f, t.slice(0, 200_000));
  }));
  const suites = p.suites(repo.name);
  const facts: RepoFacts = { files, ...(suites?.length ? { suites } : {}), read: (f) => texts.get(f) };
  const { stack } = detectStack(facts);
  const layerTools = detectLayers(facts).map((l) => l.tool);
  // Every stack the catalogue sees, and the tools its strategies need, probed with the rest
  const stacks = detectStacks(files, (f) => texts.get(f));
  let probe = await probeTools(toolsToProbe(['node', ...layerTools], stack, toolsForStacks(stacks)), p.run, repo.path);
  // The validation environment; the tools it needs that were not probed yet are, then it is planned again
  let plan = planEnvironment(facts, probe, repo.name.split('/').pop());
  const more = plan.requires.map((x) => x.tool).filter((t) => !(t in probe));
  if (more.length) {
    probe = { ...probe, ...(await probeTools(more, p.run, repo.path)) };
    plan = planEnvironment(facts, probe, repo.name.split('/').pop());
  }
  const before = await p.store.get(repo.name);
  const shared = await p.store.repoFile(repo.path);
  const own = before?.recipe && (before.recipe.source === 'person' || before.recipe.source === 'confluence') ? before.recipe : undefined;
  // the team's file, the person's own account, then a concrete plan, then what the repo's CI, suites or scripts say
  const recipe = shared?.recipe ?? own ?? (plan.concrete ? plan.recipe : extractRecipe(facts, layerTools));
  const profile = testingProfile(facts, probe);
  const sameRecipe = before?.recipe && recipe && JSON.stringify(before.recipe.steps) === JSON.stringify(recipe.steps);
  const out: StoredProfile = {
    repo: repo.name,
    path: repo.path,
    scannedAt: p.now(),
    profile,
    plan,
    ...(recipe ? { recipe } : {}),
    ...((shared?.manual ?? before?.manual) ? { manual: shared?.manual ?? before?.manual } : {}),
    ...((shared?.confluence ?? before?.confluence) ? { confluence: shared?.confluence ?? before?.confluence } : {}),
    // a dry run stands only for the recipe it ran
    ...(before?.tried && sameRecipe ? { tried: before.tried } : {}),
    catalogue: { stacks, tools: Object.fromEntries(toolsForStacks(stacks).map((t) => [t, probe[t] ?? { state: 'missing' as const }])) },
  };
  await p.store.put(out);
  return out;
}

/**
 * The level that counts: what the repo and this machine can do, held at level 1 while its recipe has not passed a dry run here (the spike: "nothing runs
 * without the dry run passing once on that machine"). A repo with no recipe at all is judged on its layers alone.
 */
export function levelOf(s: Pick<StoredProfile, 'profile' | 'recipe' | 'tried'> & Partial<Pick<StoredProfile, 'plan'>> | undefined): Level {
  if (!s) return 0;
  const l = s.profile.level;
  const e2e = s.recipe?.steps.some((x) => x.kind === 'run' && x.layer !== undefined && x.layer !== 'unit' && x.layer !== 'contract') === true;
  if (l < 2 && s.plan?.concrete && s.recipe?.source === 'plan' && s.tried?.ok && e2e) return 2;
  if (l >= 2 && !(s.tried?.ok && e2e)) return 1;
  return l;
}

export const LEVEL_NAME: Record<Level, string> = { 0: 'L0 Manual', 1: 'L1 Unit', 2: 'L2 Agentic E2E', 3: 'L3 Real-world' };


/** What the person reads for one repo: the level, what it is, the tools, the recipe and every gap to the next level. */
export function profileReport(s: StoredProfile): string {
  const p = s.profile;
  const level = levelOf(s);
  const out = [`## ${s.repo}: ${LEVEL_NAME[level]}`, '', `**What it is:** ${p.stack} (${p.goal}).`, `**Test layers:** ${p.layers.length ? p.layers.join(', ') : 'none found'}.`];
  if (p.tools.length) {
    out.push('', '| Tool | For | On this machine |', '|---|---|---|');
    for (const t of p.tools) out.push(`| ${t.name}${t.command ? ` (\`${t.command}\`)` : ''} | ${t.for} | ${t.state === 'present' ? 'ready' : t.state === 'missing' ? 'not installed' : `not usable${t.why ? `: ${t.why}` : ''}`} |`);
  }
  if (s.plan) out.push('', ...planLines(s.plan));
  out.push('', '**Recipe:**');
  if (s.recipe) {
    out.push(`From ${s.recipe.source === 'plan' ? "J.O.B.S's environment plan" : s.recipe.source === 'ci' ? 'the CI workflow' : s.recipe.source === 'suites' ? 'the suites Setup saved' : s.recipe.source === 'scripts' ? 'the package scripts' : s.recipe.source === 'person' ? 'your own words' : 'the Confluence page'} \`${s.recipe.where}\`.`, '', ...recipeLines(s.recipe));
    if (s.recipe.refused?.length) out.push('', `Left out (the check policy refuses them): ${s.recipe.refused.map((r) => `\`${r.command}\` (${r.why})`).join('; ')}.`);
    out.push('', s.tried ? `Dry run on ${new Date(s.tried['at']).toISOString().slice(0, 16).replace('T', ' ')}: ${s.tried.ok ? 'passed' : 'failed'}. ${s.tried.detail}` : 'Not dry-run on this machine yet: run it once so J.O.B.S may rely on it.');
  } else out.push('None found (no CI workflow, saved suite or test script runs tests). Tell J.O.B.S how you test this repo, or link a Confluence page.');
  if (s.manual) out.push('', `**How it is checked by hand:** ${s.manual}`);
  if (s.confluence) out.push('', `**Testing page:** ${s.confluence}`);
  const held = level < p.level ? [s.tried && !s.tried.ok ? 'the recipe failed its dry run here: Validation stays with a person until it passes' : 'the recipe has not passed a dry run on this machine yet: Validation stays with a person until it does'] : [];
  const gaps = [...p.gaps, ...held];
  if (gaps.length) out.push('', '**What keeps it from the next level:**', ...gaps.map((g) => `- ${g}`));
  out.push('', level >= 2 ? '_Validation can run on its own here when the E2E suite J.O.B.S runs proves every criterion._' : '_Validation stays with a person here: J.O.B.S gives the checklist, you tick it. An agentic E2E suite would let J.O.B.S tick it itself._');
  return out.join('\n');
}

/** The dry run, kept with the profile it ran. */
export async function keepDryRun(store: ProfileStore, s: StoredProfile, r: DryRun, now: number): Promise<StoredProfile> {
  const next: StoredProfile = { ...s, tried: { at: now, ok: r.ok, detail: r.detail.slice(0, 1500) } };
  await store.put(next);
  return next;
}

/**
 * The stack catalogue's strategies for a scanned repository, ready (every tool works here) and blocked (with what is missing), one line each.
 * A saved E2E suite is the first strategy.
 */
export function strategyLines(s: Pick<StoredProfile, 'catalogue' | 'profile'>, repo?: string): { ready: string[]; blocked: string[] } {
  if (!s.catalogue) return { ready: [], blocked: [] };
  const e2e = s.profile.tools.some((t) => t.for !== 'unit' && t.command !== undefined && t.state === 'present');
  const { ready, blocked } = strategiesFor(s.catalogue.stacks, s.catalogue.tools, e2e);
  return { ready: ready.map((c) => strategyLine(c, repo)), blocked: blocked.map((c) => strategyLine(c, repo)) };
}
