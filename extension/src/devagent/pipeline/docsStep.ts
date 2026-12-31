//
// The generator had no place of its own to write (it hands its markdown to an editor tab), so the pipeline gives each source file ONE
// document, mirrored under `docs/generated/<source path>.md`, whose first line records the hash of the source it describes:
//   <!-- jobs-docs source=<path> hash=<sha256 of the source text> -->
// A touched file whose document already carries its current hash is not re-documented. The order: touched files from git -> the hash check
// (nothing stale = skipped, no quote, no cost) -> a QUOTE per stale file (no model request) -> ONE docs-commit approval for the lot ("Update docs
// for N touched files (~N model requests)? Commit docs / Skip") -> only on a yes each plan id goes back and the model runs -> the documents are
// written -> secret scan -> one commit of whatever changed (nothing changed = no commit) -> a re-index. where the repository has a
// documentation structure the step is mandatory (session.ts stops before the push when it is declined or fails); with none, nothing is written.
// Each file is sent whole up to a large cap (within `jobs.context.maxChars`); a file that still had to be cut is never silent: its
// document's header records `partial-source=<shown>/<total>`, and the step's Activity line names it.
// No `vscode` import.

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { dirname, join } from 'node:path';
import { tunable } from '../../resilience/tunables.js';
import type { EachResult } from '../../research/engine.js';
import type { DevAgentUi } from '../engine.js';
import type { PipelineGitPort } from './gitOps.js';
import { blockedFilesMessage } from './gitOps.js';
import type { PipelineSidecar } from './session.js';
import { describeDocsSystems, describeLayout, docPathIn, docsSystemsIn, isDocumentable, JOBS_DOCS_DIR, JOBS_HEADER_RE, layoutOf, listRepoFiles, type DocsLayout } from './docsLayout.js';

/** Where the documents go, relative to the repo's root: one per source file, mirroring its path. */
export const DOCS_DIR = JOBS_DOCS_DIR;

export const docPathFor = (source: string): string => `${DOCS_DIR}/${source}.md`;
export const hashOf = (text: string): string => createHash('sha256').update(text).digest('hex');
const HEADER_RE = JOBS_HEADER_RE;
/** How much of a source the model was shown when it had to be cut (the rest went as an outline of its declarations). */
export interface PartialSource {
  shownChars: number;
  totalChars: number;
}

const headerOf = (source: string, text: string, cut?: PartialSource): string =>
  `<!-- jobs-docs source=${source} hash=${hashOf(text)}${cut ? ` partial-source=${cut.shownChars}/${cut.totalChars}` : ''} -->`;

/** `src/a.ts (45,000 of 150,000 characters)`. */
export const describeCut = (file: string, cut: PartialSource): string => `${file} (${cut.shownChars.toLocaleString('en-US')} of ${cut.totalChars.toLocaleString('en-US')} characters)`;

/** The Activity wording for the files whose source was cut; '' when none was. */
export function partialNote(partial: string[]): string {
  return partial.length ? `; partial source: the model was shown only part of ${partial.join(', ')}, the rest as an outline (their documents' headers say so)` : '';
}

export interface DocsCost {
  files: string[];
  modelRequests: number;
  inputChars: number;
}

export interface DocsClosing {
  /** The existing generator, one plan per file: quote all, ask once, generate each (`ResearchEngine.generateEach`). */
  generateEach(input: { files: string[]; workspaceRoot: string; confirm: (cost: DocsCost) => Promise<boolean> }): Promise<EachResult>;
  /** Re-index the docs after the commit. Best effort. */
  reindex?: (root: string) => Promise<void>;
  /** One document the repository already had, brought up to date in its own structure (the `docs-update` prompt). */
  update?: (input: { file: string; source: string; doc: string }) => Promise<{ ok: true; markdown: string; cut?: PartialSource } | { ok: false; message: string }>;
  /** The repository's documentation structure; defaults to reading the checkout (`docsLayout.ts`). */
  layout?: (root: string) => Promise<DocsLayout | undefined>;
  /** File access for the hash check and the writes; defaults to the file system. */
  readText?: (abs: string) => Promise<string | undefined>;
  writeFile?: (abs: string, text: string) => Promise<void>;
  removeFile?: (abs: string) => Promise<void>;
}

export type DocsOutcome =
  | { kind: 'skipped'; reason: string }
  /** The repository has no recognised documentation structure: nothing is written piecemeal; a documentation ticket is suggested. */
  | { kind: 'no-structure' }
  | { kind: 'declined' }
  /** The person answered the docs question in chat by sending the work back to the writer. */
  | { kind: 'revise'; instructions: string }
  | { kind: 'committed'; sha: string; files: string[]; modelCalls: number; failed: string[]; /** 2.4.3: sources the model saw only in part. */ partial?: string[] }
  /** `commit: false`. The documents are written into the worktree and go out in the run's ONE commit (nothing is committed before Commit & Push). */
  | { kind: 'written'; files: string[]; modelCalls: number; failed: string[]; /** 2.4.3: sources the model saw only in part. */ partial?: string[] }
  | { kind: 'failed'; message: string; incidentReport?: string };

export interface DocsStepInput {
  key: string;
  git: PipelineGitPort;
  /** The checkout (the run's worktree) the docs are generated in and committed to. */
  root: string;
  label?: string;
  docs: DocsClosing;
  ui: DevAgentUi;
  sidecar: PipelineSidecar;
  storagePath: string;
  /** The rendered commit message of the docs commit. */
  commitMessage: string;
  /** False writes the documents and stops (they are committed with the rest at Commit & Push). Default true: a commit of its own, as before. */
  commit?: boolean;
  trace: (line: string) => void;
  /** How the question is asked. Absent: `ui.confirm`, one question for this repo. `docsForRepos` passes one shared question for all repos. */
  confirm?: (cost: DocsCost) => Promise<boolean>;
  /** A "revise" answer the question's `confirm` recorded (set by whoever supplied `confirm`). */
  takeRevise?: () => string | undefined;
  /** The files to document; absent, every file the branch changed (`git.filesChanged()`). A joined branch passes only the person's own. */
  scope?: string[];
  /** The documentation ticket's run. With no structure yet, every documentable source is documented J.O.B.S's way, which sets the structure up. */
  establish?: boolean;
  /** The full documentation's settings (docsConfig.ts): which sources it covers, and how many one run documents. */
  establishScope?: { filter?: (file: string) => boolean; maxFiles?: number };
}

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function report(input: DocsStepInput, method: 'devagent/stepFailed' | 'devagent/secretBlocked'): Promise<{ incidentReport?: string }> {
  try {
    const r = await input.sidecar.request<{ incidentReport?: string | null }>(method, { storagePath: input.storagePath, ...(method === 'devagent/stepFailed' ? { step: 'docs' } : {}) });
    return r.incidentReport ? { incidentReport: r.incidentReport } : {};
  } catch {
    return {};
  }
}

/** The full documentation's own question (every source of the repository, run by the person's button): it says what it is and what it costs. */
export function fullDocsApprovalTitle(cost: { files: string[]; modelRequests: number }, repo?: string): string {
  const n = cost.files.length;
  return `J.O.B.S: run the FULL documentation${repo ? ` of ${repo}` : ''}: ${n} source${n === 1 ? '' : 's'} this run (~${cost.modelRequests} model request${cost.modelRequests === 1 ? '' : 's'})?`;
}

export function docsApprovalTitle(cost: { files: string[]; modelRequests: number }): string {
  const n = cost.files.length;
  return `J.O.B.S: update docs for ${n} touched file${n === 1 ? '' : 's'} (~${cost.modelRequests} model request${cost.modelRequests === 1 ? '' : 's'})?`;
}

/** The documentation is mandatory where the repository has it: no pull request opens with it out of date. */
export const DOCS_MANDATORY = 'The documentation is part of the change: the pull request opens only with it up to date. Decline, and the run stops before the push; nothing is sent to the model.';

export function docsApprovalDetail(cost: DocsCost, where = `under ${DOCS_DIR}/`): string {
  return `Files:\n${cost.files.slice(0, 20).join('\n')}${cost.files.length > 20 ? `\n... and ${cost.files.length - 20} more` : ''}\n\nThis sends ${cost.modelRequests} model request(s) with ${cost.inputChars.toLocaleString('en-US')} characters, one per file. Each file's document is written ${where} (only files whose source changed since their document are re-documented) and committed on the ticket branch; your repository's hooks run, and it goes out with the push. ${DOCS_MANDATORY}`;
}

export function docsApprovalTitleMany(costs: { repo: string; cost: DocsCost }[]): string {
  const files = costs.reduce((n, c) => n + c.cost.files.length, 0);
  const requests = costs.reduce((n, c) => n + c.cost.modelRequests, 0);
  return `J.O.B.S: update docs for ${files} touched file${files === 1 ? '' : 's'} in ${costs.length} repos (${costs.map((c) => c.repo).join(', ')}) (~${requests} model request${requests === 1 ? '' : 's'})?`;
}

export function docsApprovalDetailMany(costs: { repo: string; cost: DocsCost }[]): string {
  const chars = costs.reduce((n, c) => n + c.cost.inputChars, 0);
  const requests = costs.reduce((n, c) => n + c.cost.modelRequests, 0);
  return `${costs.map((c) => `${c.repo}:\n${c.cost.files.slice(0, 20).join('\n')}${c.cost.files.length > 20 ? `\n... and ${c.cost.files.length - 20} more` : ''}`).join('\n\n')}\n\nThis sends ${requests} model request(s) with ${chars.toLocaleString('en-US')} characters, one per file. Each file's document is written in its repository's documentation structure (only files whose source changed since their document are re-documented) and committed on each repo's ticket branch; your repositories' hooks run, and it goes out with the push. ${DOCS_MANDATORY}`;
}

const defaultRead = (abs: string): Promise<string | undefined> => fsp.readFile(abs, 'utf8').catch(() => undefined);

/** The touched files whose document is missing or carries another hash than the source has now (J.O.B.S's own structure). */
export async function staleFiles(root: string, touched: string[], read: (abs: string) => Promise<string | undefined>): Promise<string[]> {
  const stale: string[] = [];
  for (const file of touched) {
    if (file.startsWith(`${DOCS_DIR}/`)) continue; // a document is never documented
    const src = await read(join(root, ...file.split('/')));
    if (src === undefined) continue; // deleted, or not text
    const doc = await read(join(root, ...docPathFor(file).split('/')));
    const m = doc ? HEADER_RE.exec(doc) : null;
    if (!m || m[2] !== hashOf(src)) stale.push(file);
  }
  return stale;
}

/** What one run documents in a structure: new documents (the generator) and documents the repository already had (the updater). */
export interface DocsWork {
  generate: string[];
  update: { file: string; docPath: string; source: string; doc: string }[];
}

/** What a run would document now (the full documentation's settings and status read it too). */
export const docsWorkIn = (root: string, layout: DocsLayout, files: readonly string[]): Promise<DocsWork> => workIn(root, layout, files, defaultRead);

async function workIn(root: string, layout: DocsLayout, touched: readonly string[], read: (abs: string) => Promise<string | undefined>): Promise<DocsWork> {
  const work: DocsWork = { generate: [], update: [] };
  for (const file of touched) {
    if (file.startsWith(`${layout.dir}/`) || file.startsWith(`${DOCS_DIR}/`)) continue; // a document is never documented
    if (layout.kind === 'mirror' && !isDocumentable(file)) continue;
    const docPath = docPathIn(layout, file);
    if (!docPath) continue; // outside what the structure covers
    const source = await read(join(root, ...file.split('/')));
    if (source === undefined) continue; // deleted, or not text
    const doc = await read(join(root, ...docPath.split('/')));
    const m = doc ? HEADER_RE.exec(doc) : null;
    if (m && m[2] === hashOf(source)) continue; // up to date
    if (layout.kind === 'mirror' && doc !== undefined) work.update.push({ file, docPath, source, doc: doc.replace(HEADER_RE, '').trimStart() });
    else work.generate.push(file);
  }
  return work;
}

/** The model's answer as a document: no header of its own, no code fence around the whole. */
function cleanDocument(markdown: string): string {
  const unfenced = /^```[a-z]*\n([\s\S]*)\n```\s*$/i.exec(markdown.trim());
  return (unfenced ? unfenced[1]! : markdown).replace(HEADER_RE, '').trim();
}

/** The docs step for ONE checkout. Never throws. */
export async function docsForRepo(input: DocsStepInput): Promise<DocsOutcome> {
  const { git, docs, ui, trace } = input;
  const at = input.label ? ` in ${input.label}` : '';
  const read = docs.readText ?? defaultRead;
  const fail = async (message: string, extra: { incidentReport?: string } = {}): Promise<DocsOutcome> => {
    trace(`[jobs-devagent] docs failed${at}: ${message.split(/\r?\n/)[0]}`);
    const incidentReport = extra.incidentReport ?? (await report(input, 'devagent/stepFailed')).incidentReport;
    return { kind: 'failed', message: `${input.label ? `${input.label}: ` : ''}${message}`, ...(incidentReport ? { incidentReport } : {}) };
  };
  try {
    // The repository's own structure decides where documents go; with none, nothing is written piecemeal.
    const found = await (docs.layout ?? layoutOf)(input.root).catch(() => undefined);
    if (!found && !input.establish) {
      // What the repository does use for documentation, named, so the documentation ticket can follow it.
      const systems = docs.layout ? [] : docsSystemsIn(await listRepoFiles(input.root).catch(() => [] as string[]));
      const uses = systems.length ? ` It uses ${describeDocsSystems(systems)}.` : '';
      trace(`[jobs-devagent] docs${at}: no recognised documentation structure, so no document is written (a documentation ticket sets one up).${uses}`);
      return { kind: 'no-structure' };
    }
    const layout: DocsLayout = found ?? { kind: 'jobs', dir: DOCS_DIR };
    // The documentation ticket documents every source, run after run, until each has its document (each run takes `docs.maxFiles` of them).
    const keep = input.establishScope?.filter ?? (() => true);
    const touched = input.establish ? (await listRepoFiles(input.root)).filter((f) => isDocumentable(f) && keep(f)) : (input.scope ?? (await git.filesChanged()));
    const all = await workIn(input.root, layout, touched, read);
    // One model request per file: a run documents at most `docs.maxFiles` of them; the rest wait for the next run (their hash still differs).
    const cap = (input.establish ? input.establishScope?.maxFiles : undefined) ?? tunable('docs.maxFiles');
    const update = all.update.slice(0, cap);
    const generate = all.generate.slice(0, Math.max(0, cap - update.length));
    const waiting = all.update.length + all.generate.length - update.length - generate.length;
    if (waiting > 0) trace(`[jobs-devagent] docs${at}: ${all.update.length + all.generate.length} files are out of date, ${update.length + generate.length} are documented now (docs.maxFiles)`);
    if (update.length + generate.length === 0) {
      trace(`[jobs-devagent] docs skipped${at}: the documents of the touched files are up to date (no model request)`);
      return { kind: 'skipped', reason: 'the documents of the touched files are up to date' };
    }
    const where = describeLayout(layout);
    const updCost: DocsCost = { files: update.map((u) => u.file), modelRequests: update.length, inputChars: update.reduce((n, u) => n + u.source.length + u.doc.length, 0) };
    const confirm = input.confirm ?? ((cost: DocsCost) => ui.confirm(docsApprovalTitle(cost), docsApprovalDetail(cost, `in ${where}`), 'Commit docs', { action: 'docs-commit', subject: input.key }));
    let answered: boolean | undefined;
    const askOnce = async (gen?: DocsCost): Promise<boolean> => {
      if (answered === undefined) {
        const cost: DocsCost = gen ? { files: [...updCost.files, ...gen.files], modelRequests: updCost.modelRequests + gen.modelRequests, inputChars: updCost.inputChars + gen.inputChars } : updCost;
        answered = await confirm(cost);
      }
      return answered;
    };
    const declined = (): DocsOutcome => {
      const again = input.takeRevise?.();
      if (again) {
        trace(`[jobs-devagent] docs${at}: sent back for a revision (no model request)`);
        return { kind: 'revise', instructions: again };
      }
      trace(`[jobs-devagent] docs${at}: declined (no model request)`);
      return { kind: 'declined' };
    };

    let generated: { file: string; markdown?: string; message?: string; cut?: PartialSource }[] = [];
    let modelCalls = 0;
    if (generate.length > 0) {
      const result = await docs.generateEach({ files: generate, workspaceRoot: input.root, confirm: askOnce });
      if (result.kind === 'declined') return declined();
      if (result.kind === 'refused' || result.kind === 'error') return await fail(`the docs were not generated: ${result.kind === 'refused' ? result.reason : result.message}`);
      if (result.kind === 'done') {
        generated = result.docs;
        modelCalls += result.modelCalls;
      }
    }
    if (update.length === 0 && generated.length === 0) {
      trace(`[jobs-devagent] docs skipped${at}: nothing touched is documentable (no model request)`);
      return { kind: 'skipped', reason: 'nothing touched is documentable' };
    }
    if (update.length > 0 && !(await askOnce())) return declined();

    const write = docs.writeFile ?? (async (p: string, t: string) => (await fsp.mkdir(dirname(p), { recursive: true }), void (await fsp.writeFile(p, t, 'utf8'))));
    const remove = docs.removeFile ?? ((p: string) => fsp.rm(p, { force: true }));
    const written: { file: string; abs: string; docPath: string; /** The text the document had before, undefined for a new one: what an undo puts back. */ before?: string }[] = [];
    const failed: string[] = [];
    const partial: string[] = [];
    for (const d of generated) {
      if (!d.markdown) {
        failed.push(`${d.file}: ${d.message ?? 'no document'}`);
        continue;
      }
      const src = await read(join(input.root, ...d.file.split('/')));
      const docPath = docPathIn(layout, d.file);
      if (src === undefined || !docPath) {
        failed.push(`${d.file}: the source could not be read`);
        continue;
      }
      const abs = join(input.root, ...docPath.split('/'));
      const before = await read(abs);
      await write(abs, `${headerOf(d.file, src, d.cut)}\n\n${d.markdown.trim()}\n`);
      written.push({ file: d.file, abs, docPath, before });
      if (d.cut) partial.push(describeCut(d.file, d.cut));
    }
    for (const u of update) {
      modelCalls++;
      const out = docs.update ? await docs.update({ file: u.file, source: u.source, doc: u.doc }).catch((err: unknown) => ({ ok: false as const, message: text(err) })) : { ok: false as const, message: 'no updater is wired' };
      const body = out.ok ? cleanDocument(out.markdown) : '';
      if (!out.ok || !body) {
        failed.push(`${u.file}: ${out.ok ? 'the model returned an empty document' : out.message}`);
        continue;
      }
      const abs = join(input.root, ...u.docPath.split('/'));
      const cut = out.ok ? out.cut : undefined;
      const before = await read(abs);
      await write(abs, `${headerOf(u.file, u.source, cut)}\n\n${body}\n`);
      written.push({ file: u.file, abs, docPath: u.docPath, before });
      if (cut) partial.push(describeCut(u.file, cut));
    }
    const undo = async (): Promise<void> => {
      // an updated document gets its old text back; only a new one is removed (a tracked document deleted here would be committed by a later run)
      for (const w of written) await (w.before === undefined ? remove(w.abs) : write(w.abs, w.before)).catch(() => undefined);
    };
    if (written.length === 0) return await fail(`the docs were not generated: ${failed.join('; ')}`);

    // The secret scan covers the docs commit: a secret-named file, then the diff `git add -A` would stage.
    const blocked = await git.blockedFiles().catch(() => [] as string[]);
    if (blocked.length > 0) {
      await undo();
      return await fail(blockedFilesMessage(blocked), await report(input, 'devagent/secretBlocked'));
    }
    const pending = await git.pendingDiff().catch(() => '');
    const scan = pending ? await input.sidecar.request<{ found: boolean; count: number; labels: string[] }>('review/scanSecrets', { diff: pending }).catch(() => undefined) : undefined;
    if (scan?.found) {
      await undo();
      return await fail(`${scan.count} probable secret(s) (${scan.labels.join(', ')}) are in the generated docs, so they were not committed`, await report(input, 'devagent/secretBlocked'));
    }

    if (input.commit === false) {
      // The documents are only worth keeping when they reached the disk: a generator that changed nothing is a free skip, as before.
      const onDisk: string[] = [];
      for (const w of written) if ((await read(w.abs)) !== undefined) onDisk.push(w.file);
      if (onDisk.length === 0) {
        trace(`[jobs-devagent] docs skipped${at}: the generator changed nothing, so there is nothing to commit`);
        return { kind: 'skipped', reason: 'the generator changed nothing' };
      }
      trace(`[jobs-devagent] docs written${at} (${written.length} document(s), ${modelCalls} model request(s)); they are committed with the rest${partialNote(partial)}`);
      return { kind: 'written', files: written.map((w) => w.docPath), modelCalls, failed, ...(partial.length ? { partial } : {}) };
    }

    // Whatever the generator changed is the commit; nothing changed means no commit.
    if ((await git.statusPaths().catch(() => ['?'])).length === 0) {
      trace(`[jobs-devagent] docs skipped${at}: the generator changed nothing, so there is nothing to commit`);
      return { kind: 'skipped', reason: 'the generator changed nothing' };
    }
    const done = await git.commit(input.commitMessage);
    if (!done.ok) {
      if (done.nothing) return { kind: 'skipped', reason: 'the generator changed nothing' };
      return await fail(`the docs commit was rejected: ${done.message}`);
    }
    trace(`[jobs-devagent] docs committed ${done.sha}${at} (${written.length} document(s), ${modelCalls} model request(s))${partialNote(partial)}`);
    await docs.reindex?.(input.root).catch(() => undefined);
    return { kind: 'committed', sha: done.sha, files: written.map((w) => w.docPath), modelCalls, failed, ...(partial.length ? { partial } : {}) };
  } catch (err) {
    return await fail(text(err));
  }
}

export type DocsManyAnswer = { action: 'approve' } | { action: 'decline' } | { action: 'approve-subset'; repos: string[] } | { action: 'revise'; instructions: string };

/**
 * The docs step for SEVERAL checkouts with ONE question (Stage Q). Each repo quotes on its own (no model request); once every repo has either
 * quoted or finished without a quote, `ask` is called ONCE with all the costs, and its answer goes back to each repo: approve = all generate,
 * a subset = only those, decline = none, revise = none and `revise` is set. The hash check, the generation, the secret scan and the commit
 * still run per repo, in its own checkout. Never throws.
 */
export async function docsForRepos(inputs: DocsStepInput[], ask: (costs: { repo: string; cost: DocsCost }[]) => Promise<DocsManyAnswer>): Promise<{ results: DocsOutcome[]; revise?: string }> {
  const waiting: { repo: string; cost: DocsCost; resolve: (ok: boolean) => void }[] = [];
  let finished = 0;
  let asked = false;
  let revise: string | undefined;
  const maybeAsk = async (): Promise<void> => {
    if (asked || waiting.length === 0 || waiting.length + finished < inputs.length) return;
    asked = true;
    let answer: DocsManyAnswer = { action: 'decline' };
    try {
      answer = await ask(waiting.map((w) => ({ repo: w.repo, cost: w.cost })));
    } catch {
      // a question that cannot be asked is a no
    }
    if (answer.action === 'revise') revise = answer.instructions;
    for (const w of waiting) w.resolve(answer.action === 'approve' || (answer.action === 'approve-subset' && answer.repos.includes(w.repo)));
  };
  const results = await Promise.all(
    inputs.map((input) =>
      docsForRepo({
        ...input,
        confirm: (cost) =>
          new Promise<boolean>((resolve) => {
            waiting.push({ repo: input.label ?? '', cost, resolve });
            void maybeAsk();
          }),
        takeRevise: () => revise,
      }).finally(() => {
        finished++;
        void maybeAsk();
      }),
    ),
  );
  return { results, ...(revise ? { revise } : {}) };
}
