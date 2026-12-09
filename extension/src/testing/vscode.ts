// The VS Code side. The `J.O.B.S: Scan testing` command (phase 1: per repo, the stack, the layers, this machine's
// tools, the recipe and the level, kept in J.O.B.S storage, saved into the repo on request, dry-run on request), the port the pipeline runs its Tests
// step through (phase 2: the recipe's environment around the suites, the artifacts kept), the proof offered to Jira at the merge (phase 3), and the
// one offer to add an agentic E2E setup after enough validations by hand (phase 4). Everything J.O.B.S asks goes through `askPerson` (a card in the
// cockpit when it shows, else native); every Jira write goes through `jiraWrites`.

import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import * as vscode from 'vscode';
import { probeRun, ProcessCheckRunner, startBackground } from '../devagent/pipeline/checks.js';
import { lookupRepoChecks } from '../devagent/pipeline/checkTools.js';
import { askPerson } from '../cockpit/pageAskVscode.js';
import { jiraWrites } from '../jira/writeFunnel.js';
import type { JiraPort } from '../jira/types.js';
import { readRouting } from '../live/settings.js';
import { answerOffer, costLine, counted, recordHand, shouldOffer, storyPrompt, weekly, type NudgeAnswer, type NudgeState } from './nudge.js';
import type { Level } from './profile.js';
import { kindOfArtifact, pickAttachments, proofOffer, scanOutward, verifiedComment, type ProofArtifact, type ProofBundle, type TestingPort } from './proof.js';
import { planLines } from './environment.js';
import { answersLocally } from '../net/localHttp.js';
import { cleanGlob, dryRun, globTest, prepareFor, recipeFromWords, recipeLines, type RecipeExec } from './recipe.js';
import { keepDryRun, levelOf, LEVEL_NAME, profileReport, scanRepo, strategyLines } from './scan.js';
import { ProfileStore, REPO_FILE, type StoredProfile } from './store.js';

const MAX_ARTIFACTS = 30;
const MAX_ARTIFACT_BYTES = 25 << 20;
const safe = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '_');
const tail = (s: string): string => s.trim().toLowerCase().split('/').filter(Boolean).pop() ?? '';

const exec: RecipeExec = {
  run: async (command, cwd, timeoutMs) => {
    const r = await new ProcessCheckRunner().run(command, cwd, timeoutMs);
    return { code: r.code, output: r.output, timedOut: r.timedOut };
  },
  start: (command, cwd) => startBackground(command, cwd),
  // A dev server or a container is up once its address answers (below 500), polled every 2 s
  waitFor: async (url, ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const ok = await answersLocally(url, 5000, (status) => status < 500);
      if (ok) return true;
      await new Promise((res) => setTimeout(res, 2000));
    }
    return false;
  },
};

export class TestingHost {
  readonly store: ProfileStore;
  private readonly nudgeFile: string;
  private readonly proofDir: string;

  constructor(
    private readonly storage: string,
    private readonly trace: (line: string) => void,
    /** The secret scanner (the sidecar's `review/scanSecrets`): true when it found a probable secret. Without it nothing outward is offered as clean. */
    private readonly secretScan?: (text: string) => Promise<boolean>,
  ) {
    this.store = new ProfileStore(storage, {
      read: (p) => readFile(p, 'utf8').catch(() => undefined),
      write: async (p, t) => {
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, t, 'utf8');
      },
      join,
    });
    this.nudgeFile = join(storage, 'testing', 'nudges.json');
    this.proofDir = join(storage, 'proof');
  }

  /** A repo's profile by its name in J.O.B.S (exact, else the last part of an `owner/name`). */
  async profileOf(name: string | undefined): Promise<StoredProfile | undefined> {
    if (!name) return undefined;
    const hit = await this.store.get(name);
    if (hit) return hit;
    const files = await readdir(join(this.storage, 'testing')).catch(() => [] as string[]);
    for (const f of files.filter((x) => x.endsWith('.json') && x !== 'nudges.json')) {
      const p = await this.store.get(f.replace(/\.json$/, '').replace(/__/g, '/'));
      if (p && tail(p.repo) === tail(name)) return p;
    }
    return undefined;
  }

  /**
   * The repository's profile, scanned now
   * when it never was, or when it was scanned before the stack catalogue (no strategies yet).
   */
  private async scannedFor(root: string, name: string | undefined): Promise<StoredProfile | undefined> {
    const p = await this.profileOf(name);
    if ((p && p.catalogue) || !name) return p;
    const routed = readRouting().repos.find((r) => r.path && tail(r.name) === tail(name))?.path;
    const map = vscode.workspace.getConfiguration('jobs.checks').get('repos');
    return (await scanRepo({ name: p?.repo ?? name, path: p?.path ?? routed ?? root }, { run: probeRun, read: (f: string) => readFile(f, 'utf8').catch(() => undefined), suites: (r: string) => lookupRepoChecks(map, r)?.tests, store: this.store, now: Date.now }).catch(() => undefined)) ?? p;
  }

  private async nudges(): Promise<Record<string, NudgeState>> {
    try {
      return JSON.parse(await readFile(this.nudgeFile, 'utf8')) as Record<string, NudgeState>;
    } catch {
      return {};
    }
  }

  private async saveNudges(all: Record<string, NudgeState>): Promise<void> {
    await mkdir(dirname(this.nudgeFile), { recursive: true });
    await writeFile(this.nudgeFile, `${JSON.stringify(all, null, 2)}\n`, 'utf8');
  }

  // --- phase 1: the scan ------------------------------------------------------------------------------------------------------

  /** The repos to scan: the routing repos that have a checkout, else the open folders. */
  private reposToScan(): { name: string; path: string }[] {
    const routed = readRouting().repos.filter((r): r is typeof r & { path: string } => typeof r.path === 'string' && r.path.trim() !== '').map((r) => ({ name: r.name, path: r.path }));
    if (routed.length) return routed;
    return (vscode.workspace.workspaceFolders ?? []).map((f) => ({ name: basename(f.uri.fsPath), path: f.uri.fsPath }));
  }

  async scan(): Promise<void> {
    const repos = this.reposToScan();
    if (!repos.length) {
      await askPerson({ kind: 'note', title: 'No repository to scan', detail: 'Add your repositories in J.O.B.S Setup (jobs.routing.repos, with their checkout folders) or open one, then scan again.' });
      return;
    }
    const map = vscode.workspace.getConfiguration('jobs.checks').get('repos');
    const ports = { run: probeRun, read: (p: string) => readFile(p, 'utf8').catch(() => undefined), suites: (repo: string) => lookupRepoChecks(map, repo)?.tests, store: this.store, now: Date.now };
    const found: StoredProfile[] = [];
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'J.O.B.S: scanning how your repositories are tested' }, async (progress) => {
      for (const r of repos) {
        progress.report({ message: r.name });
        try {
          found.push(await scanRepo(r, ports));
        } catch (err) {
          this.trace(`[jobs-testing] the scan of ${r.name} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
    await this.followUp(found);
  }

  private async report(profiles: readonly StoredProfile[]): Promise<void> {
    const all = await this.nudges();
    const now = Date.now();
    const body = profiles.map((p) => [profileReport(p), costLine(p.repo, all[p.repo], now) ?? ''].filter(Boolean).join('\n\n')).join('\n\n---\n\n');
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: `# How your repositories are tested\n\n${body}\n` });
    await vscode.commands.executeCommand('markdown.showPreview', doc.uri);
  }

  /** The report, then what the person may do next, until they are done. */
  private async followUp(profiles: StoredProfile[]): Promise<void> {
    for (;;) {
      await this.report(profiles);
      const options = profiles.flatMap((p) => [
        ...(p.recipe ? [{ id: `dry\0${p.repo}`, label: `${p.recipe.source === 'plan' ? 'Try the environment' : 'Dry-run the recipe'} of ${p.repo}`, note: `${p.recipe.steps.length} step(s), in ${p.path ?? 'its checkout'}` }] : []),
        ...(!p.plan?.concrete ? [{ id: `story\0${p.repo}`, label: `Draft a story: an automated testing environment for ${p.repo}`, note: p.plan?.missing[0] ?? 'no concrete plan' }] : []),
        { id: `tell\0${p.repo}`, label: `Tell J.O.B.S how ${p.repo} is tested`, note: p.recipe ? 'replaces the recipe found' : 'no recipe was found' },
        { id: `save\0${p.repo}`, label: `Save the testing profile of ${p.repo} into the repo`, note: `${REPO_FILE}: shared with the team, reviewed like code` },
      ]);
      const a = await askPerson({ kind: 'pick', title: 'Testing: what next?', detail: `${profiles.map((p) => `${p.repo}: ${LEVEL_NAME[levelOf(p)]}`).join(' · ')}. Pick one, or close to finish.`, options, multi: false });
      if (!a.ok) return;
      const [what, repo] = a.value.split('\0');
      const i = profiles.findIndex((p) => p.repo === repo);
      const p = profiles[i];
      if (!p) return;
      if (what === 'dry') profiles[i] = await this.dryRunOf(p);
      else if (what === 'story') await this.draftStory(p.repo);
      else if (what === 'tell') profiles[i] = await this.tell(p);
      else if (what === 'save' && p.path) {
        const at = await this.store.saveToRepo(p.path, p);
        await askPerson({ kind: 'note', title: `Saved ${REPO_FILE} in ${p.repo}`, detail: `${at}\n\nCommit it like any file: every developer's J.O.B.S then reads the same recipe.` });
      }
    }
  }

  private async dryRunOf(p: StoredProfile): Promise<StoredProfile> {
    if (!p.recipe || !p.path) return p;
    const go = await askPerson({ kind: 'confirm', title: `Dry-run the recipe of ${p.repo}?`, detail: `It runs in ${p.path} (installs are skipped), and may take some minutes:\n\n${recipeLines(p.recipe).join('\n')}\n\nNothing is committed or pushed. The result decides whether J.O.B.S may rely on it.`, yes: 'Run it' });
    if (!go.ok) return p;
    const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `J.O.B.S: dry-running the tests of ${p.repo}` }, () => dryRun(p.recipe!, p.path!, exec));
    this.trace(`[jobs-testing] dry run of ${p.repo}: ${r.ok ? 'passed' : 'failed'}: ${r.detail}`);
    return keepDryRun(this.store, p, r, Date.now());
  }

  private async tell(p: StoredProfile): Promise<StoredProfile> {
    const how = await askPerson({ kind: 'choose', title: `How is ${p.repo} tested?`, detail: 'J.O.B.S follows it in the Tests step once it passes a dry run.', options: ['A command I run', 'A Confluence page', 'By hand only'] });
    if (!how.ok) return p;
    if (how.value === 'By hand only') {
      const words = await askPerson({ kind: 'input', title: `How do you check a change in ${p.repo} by hand?`, detail: 'One or two sentences. They go on the Validation checklist as "how to check it".', placeholder: 'Run the app on the simulator, log in as a test user, ...' });
      if (!words.ok || !words.value) return p;
      const next = { ...p, manual: words.value };
      await this.store.put(next);
      return next;
    }
    if (how.value === 'A command I run') {
      const cmd = await askPerson({ kind: 'input', title: `The command that runs the tests of ${p.repo}`, placeholder: 'yarn test:e2e', detail: 'One program per command (no && or pipes): the check policy applies.' });
      if (!cmd.ok || !cmd.value) return p;
      const recipe = recipeFromWords(`\`${cmd.value}\``, 'person', 'your words', p.profile.tools.map((t) => t.name));
      if (!recipe) {
        await askPerson({ kind: 'note', tone: 'error', title: 'J.O.B.S cannot run that command', detail: `\`${cmd.value}\` is not a test command J.O.B.S may run (one test or build program, no chaining).` });
        return p;
      }
      const next: StoredProfile = { ...p, recipe };
      delete next.tried;
      await this.store.put(next);
      return next;
    }
    const link = await askPerson({ kind: 'input', title: `The Confluence page that says how ${p.repo} is tested`, placeholder: 'the page address, or its id', pattern: '^(https?://\\S+|\\d+)$', invalid: 'A page address or its id' });
    if (!link.ok || !link.value) return p;
    let text = '';
    try {
      const out = await vscode.lm.invokeTool('jobs_confluenceRead', { input: { page: link.value }, toolInvocationToken: undefined });
      text = out.content.map((c) => (c instanceof vscode.LanguageModelTextPart ? c.value : '')).join('\n');
    } catch (err) {
      this.trace(`[jobs-testing] the Confluence page could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
    const recipe = text ? recipeFromWords(text, 'confluence', link.value, p.profile.tools.map((t) => t.name)) : undefined;
    const next: StoredProfile = { ...p, confluence: link.value, ...(recipe ? { recipe } : {}) };
    if (recipe) delete next.tried;
    await this.store.put(next);
    if (!recipe) await askPerson({ kind: 'note', title: text ? 'No command found on the page' : 'The page could not be read', detail: text ? 'The link is kept; the Validation checklist points to it. Add the commands in code blocks to let J.O.B.S run them.' : 'Check that Confluence is connected in J.O.B.S Setup. The link is kept.' });
    return next;
  }

  // --- phase 2 and 3: the port the pipeline runs through ------------------------------------------------------------------------

  /** The port of one run; `primary` names the run's repo (a suite with no repo label is its). */
  portFor(primary: string | undefined): TestingPort {
    const nameOf = (label: string | undefined): string | undefined => label ?? primary;
    return {
      prepare: async (root, label) => {
        const p = await this.profileOf(nameOf(label));
        // nothing from a recipe runs before it passed a dry run on this machine
        if (!p?.recipe || !p.tried?.ok) return { notes: [], stop: () => undefined };
        return prepareFor(p.recipe, root, exec);
      },
      suites: async (label) => {
        const p = await this.profileOf(nameOf(label));
        if (!p?.recipe || !p.tried?.ok) return [];
        const builds = p.recipe.steps.filter((x) => x.kind === 'build').map((x) => x.command);
        return p.recipe.steps
          .filter((x) => x.kind === 'run' && x.layer !== undefined && x.layer !== 'unit' && x.layer !== 'contract')
          .map((x, n) => ({ kind: 'e2e' as const, command: x.command, ...(n === 0 && builds.length === 1 ? { build: builds[0]! } : {}), ...(p.plan?.kind === 'mobile-ios' || p.plan?.kind === 'mobile-android' ? { device: true } : {}) }));
      },
      collect: async (root, label, since, key, runId) => {
        const p = await this.profileOf(nameOf(label));
        const globs = p?.recipe?.artifacts ?? [];
        return globs.length ? this.collect(root, label, globs, since, key, runId) : [];
      },
      tooling: async (root, label) => {
        const p = await this.scannedFor(root, nameOf(label));
        if (!p) return ['this machine was not scanned for testing (J.O.B.S: Scan testing)'];
        return [
          `the repository: ${p.profile.stack} (${p.profile.goal}); test layers: ${p.profile.layers.join(', ') || 'none found'}`,
          ...p.profile.tools.map((t) => `tool ${t.name} (for ${t.for}): ${t.state === 'present' ? 'ready' : t.state === 'missing' ? 'not installed' : `not usable${t.why ? `: ${t.why}` : ''}`}`),
          ...(p.plan ? [`the environment J.O.B.S planned: ${p.plan.title}${p.plan.concrete ? '' : ` (not concrete: ${p.plan.missing.join('; ')})`}`, ...p.plan.requires.filter((x) => !p.profile.tools.some((t) => t.name === x.tool)).map((x) => `tool ${x.tool}: ${x.state === 'present' ? 'ready' : x.state === 'missing' ? 'not installed' : `not usable${x.why ? `: ${x.why}` : ''}`}`)] : []),
          ...(p.recipe ? [`its recipe (${p.recipe.source}${p.tried?.ok ? ', dry run passed here' : ''}): ${p.recipe.steps.map((x) => `\`${x.command}\``).join(', then ')}`] : []),
        ];
      },
      // The stack catalogue's strategies for the repository, from its scan
      strategies: async (root, label) => {
        const p = await this.scannedFor(root, nameOf(label));
        return p ? strategyLines(p, label) : { ready: [], blocked: [] };
      },
      level: async (repos) => {
        let low: { level: Level; repo: string; manual?: string; confluence?: string; cost?: string } | undefined;
        const all = await this.nudges();
        for (const r of repos.length ? repos : [undefined]) {
          const p = await this.profileOf(nameOf(r));
          if (!p) continue;
          const l = levelOf(p);
          const cost = costLine(p.repo, all[p.repo], Date.now());
          if (!low || l < low.level) low = { level: l, repo: p.repo, ...(p.manual ? { manual: p.manual } : {}), ...(p.confluence ? { confluence: p.confluence } : {}), ...(cost ? { cost } : {}) };
        }
        return low;
      },
      handValidated: async (repos, key, minutes) => {
        const all = await this.nudges();
        const names = [...new Set((repos.length ? repos : [undefined]).map(nameOf).filter((x): x is string => !!x))];
        for (const n of names) all[n] = recordHand(all[n], key, Date.now(), minutes);
        await this.saveNudges(all);
        for (const n of names) if (shouldOffer(all[n], Date.now())) void this.offerStory(n);
      },
      keep: async (b) => {
        await mkdir(this.proofDir, { recursive: true });
        await writeFile(join(this.proofDir, `${safe(b.key)}.json`), `${JSON.stringify(b, null, 2)}\n`, 'utf8');
        // only the delivered run's copies are kept for the ticket; earlier runs' are dropped
        for (const run of await readdir(join(this.proofDir, safe(b.key))).catch(() => [] as string[])) if (run !== safe(b.runId)) await rm(join(this.proofDir, safe(b.key), run), { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }

  /** The files the suites left since `since` under the recipe's artifact globs, copied out of the worktree with their SHA-256. */
  private async collect(root: string, label: string | undefined, globs: readonly string[], since: number, key: string, runId: string): Promise<ProofArtifact[]> {
    const safeGlobs = globs.map(cleanGlob).filter((g): g is string => g !== undefined);
    const tests = safeGlobs.map(globTest);
    // each glob's fixed start (`cypress/screenshots` of `cypress/screenshots/**`; the folder of a plain file)
    const starts = [
      ...new Set(
        safeGlobs.map((g) => {
          const segs = g.split('/');
          const fixed: string[] = [];
          for (const x of segs) {
            if (/[*?[]/.test(x)) break;
            fixed.push(x);
          }
          return (fixed.length === segs.length ? fixed.slice(0, -1) : fixed).join('/');
        }),
      ),
    ];
    const out: ProofArtifact[] = [];
    const to = join(this.proofDir, safe(key), safe(runId), safe(label ?? 'repo'));
    const walk = async (rel: string, depth: number): Promise<void> => {
      if (out.length >= MAX_ARTIFACTS || depth > 6) return;
      const names = await readdir(join(root, rel)).catch(() => [] as string[]);
      for (const n of names) {
        const r = rel ? `${rel}/${n}` : n;
        if (out.length >= MAX_ARTIFACTS || n === 'node_modules' || n === '.git' || out.some((x) => x.rel === r)) continue;
        // a link is never followed: what is collected stays inside the worktree
        const s = await lstat(join(root, r)).catch(() => undefined);
        if (!s || s.isSymbolicLink()) continue;
        if (s.isDirectory()) await walk(r, depth + 1);
        else if (s.mtimeMs >= since - 1000 && s.size <= MAX_ARTIFACT_BYTES && tests.some((t) => t(r))) {
          const data = await readFile(join(root, r)).catch(() => undefined);
          if (!data) continue;
          const file = join(to, r);
          await mkdir(dirname(file), { recursive: true });
          await copyFile(join(root, r), file);
          out.push({ ...(label ? { repo: label } : {}), rel: r, file, sha256: createHash('sha256').update(data).digest('hex'), bytes: s.size, kind: kindOfArtifact(r) });
        }
      }
    };
    // only below a glob's fixed start (`cypress/screenshots`), never the whole worktree; a glob with none (`junit.xml`, `**/*.xcresult`) is looked for in
    // the repo's top folder only (the walk starts at its last depth, so it does not go down)
    for (const p of starts) await walk(p, p ? 0 : 6);
    return out;
  }

  /** At the merge: the run's proof, offered once for the Jira ticket (the person's choice is the consent; nothing is written without it). */
  async offerProof(key: string, jira: JiraPort | undefined): Promise<void> {
    const file = join(this.proofDir, `${safe(key)}.json`);
    let b: ProofBundle;
    try {
      b = JSON.parse(await readFile(file, 'utf8')) as ProofBundle;
    } catch {
      return;
    }
    // The files going up and the comment are recorded apart: files on the ticket whose comment failed are offered again as "Comment only"; a bundle kept before this
    // (attachedAt alone) counts as done
    const mode = proofOffer(b);
    if (mode === 'done' || !jira) return;
    const present = (await Promise.all(b.artifacts.map(async (a) => ((await stat(a.file).catch(() => undefined)) ? a : undefined)))).filter((a): a is ProofArtifact => !!a);
    // The comment and every text artifact are scanned for secrets before anything is offered; a hit is said on the card
    const wanted = mode === 'comment' ? [] : pickAttachments(present);
    const scanned = await scanOutward(verifiedComment(b, wanted.map((x) => basename(x.rel))), wanted, this.secretScan, (x) => readFile(x.file, 'utf8'));
    const picked = scanned.attach;
    const names = picked.map((a) => basename(a.rel));
    const text = verifiedComment(b, b.attachedNames ?? names);
    const attach = picked.length ? `Attach ${picked.length} file${picked.length === 1 ? '' : 's'} and comment` : undefined;
    const notes = [
      ...(scanned.commentBlocked ? [`Nothing is written: ${scanned.commentBlocked}.`] : []),
      ...scanned.blocked.map((x) => `Not attached: ${x.name} ${x.reason}.`),
      ...(scanned.notScannable.length ? [`Screenshots and videos are not scanned (${scanned.notScannable.join(', ')}): look at them before you attach.`] : []),
    ];
    const a = await askPerson({ kind: 'choose', key, title: `Add the proof of ${key} to Jira?`, detail: `${notes.length ? `${notes.join('\n')}\n\n` : ''}${picked.length ? `Files: ${names.join(', ')}.\n\n` : ''}The comment:\n\n${text}`, options: scanned.commentBlocked ? ['Not now'] : [...(attach ? [attach] : []), 'Comment only', 'Not now'] });
    if (!a.ok || a.value === 'Not now') return;
    const w = jiraWrites(jira);
    const runId = `proof-${safe(b.runId)}`.slice(0, 60);
    const save = (more: Partial<ProofBundle>): Promise<void> => writeFile(file, `${JSON.stringify({ ...b, ...more }, null, 2)}\n`, 'utf8');
    try {
      let attached: string[] = b.attachedNames ?? [];
      if (a.value === attach && w.attach) {
        const out = await w.attach(key, await Promise.all(picked.map(async (x) => ({ name: basename(x.rel), data: await readFile(x.file), ...(x.kind === 'image' ? { mime: `image/${x.rel.split('.').pop()!.toLowerCase().replace('jpg', 'jpeg')}` } : x.kind === 'video' ? { mime: `video/${x.rel.split('.').pop()!.toLowerCase().replace('mov', 'quicktime')}` } : {}) }))), { runId });
        attached = out.map((o) => o.name).filter(Boolean);
        // the files are on the ticket: never uploaded twice, even if the comment fails (then only the comment is offered again)
        await save({ attachedAt: Date.now(), attachedNames: attached });
      }
      // the comment names only what Jira says it holds
      await w.comment(key, verifiedComment(b, attached), { runId });
      await save({ commentedAt: Date.now(), ...(attached.length ? { attachedAt: b.attachedAt ?? Date.now(), attachedNames: attached } : {}) });
    } catch (err) {
      await askPerson({ kind: 'note', tone: 'error', key, title: `The proof of ${key} was not added to Jira`, detail: err instanceof Error ? err.message : String(err) });
    }
  }

  /** Kept proof older than 30 days (a run never merged, an offer never answered) is dropped. */
  async pruneProof(now = Date.now()): Promise<void> {
    for (const n of await readdir(this.proofDir).catch(() => [] as string[])) {
      const at = join(this.proofDir, n);
      const s = await stat(at).catch(() => undefined);
      if (s && now - s.mtimeMs > 30 * 24 * 3_600_000) await rm(at, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // --- phase 4: the one offer -------------------------------------------------------------------------------------------------

  private async offerStory(repo: string): Promise<void> {
    const all = await this.nudges();
    const s = all[repo];
    if (!s || !shouldOffer(s, Date.now())) return;
    // a concrete environment plan is the way forward, not a story: the scan offers to try it
    if ((await this.profileOf(repo))?.plan?.concrete) return;
    const w = weekly(s, Date.now());
    const total = counted(s);
    const a = await askPerson({
      kind: 'choose',
      title: `Add an agentic E2E setup to ${repo}?`,
      detail: `${total.length} validations in ${repo} were done by hand (${w.count} in the last 7 days${w.minutes ? `, about ${w.minutes} min` : ''}), because no automated end-to-end suite J.O.B.S can run proves the criteria. J.O.B.S can draft a story to add one, with what it found in the repo. You see it before anything is created.`,
      options: ['Draft the story', 'Not now', 'Never for this repo'],
    });
    const answer: NudgeAnswer = !a.ok || a.value === 'Not now' ? 'not-now' : a.value === 'Never for this repo' ? 'never' : 'draft';
    const now = Date.now();
    const fresh = await this.nudges();
    fresh[repo] = answerOffer(fresh[repo] ?? s, answer, now);
    await this.saveNudges(fresh);
    if (answer === 'draft') await this.draftStory(repo, { count: total.length, minutes: total.reduce((n, h) => n + h.minutes, 0) });
  }

  /** The story for an automated testing environment, drafted in a chat with everything the scan found (the person approves it there). */
  private async draftStory(repo: string, hand: { count: number; minutes: number } = { count: 0, minutes: 0 }): Promise<void> {
    const p = await this.profileOf(repo);
    const query = storyPrompt(repo, {
      ...(p ? { stack: `${p.profile.stack} (${p.profile.goal})`, layers: p.profile.layers, tools: p.profile.tools.map((t) => `${t.name} (${t.state})`), gaps: [...(p.plan?.missing ?? []), ...p.profile.gaps], ...(p.plan ? { plan: planLines(p.plan) } : {}), ...(p.recipe ? { recipe: recipeLines(p.recipe) } : {}) } : {}),
      ...hand,
    });
    await vscode.commands.executeCommand('workbench.action.chat.open', { query, isPartialQuery: false });
  }
}

let host: TestingHost | undefined;

/** The window's testing host (undefined before activation). */
export const testingHost = (): TestingHost | undefined => host;

export function startTesting(context: vscode.ExtensionContext, trace: (line: string) => void = (l) => console.log(l), scan?: (text: string) => Promise<boolean>): TestingHost {
  host = new TestingHost(context.globalStorageUri.fsPath, trace, scan);
  void host.pruneProof();
  context.subscriptions.push(vscode.commands.registerCommand('jobs.testing.scan', () => host!.scan()));
  return host;
}
