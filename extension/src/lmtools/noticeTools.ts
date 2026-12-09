// The "I notice" tools of the configurator (the engine is knowledge/notice.ts, the memory knowledge/noticeMemory.ts). `vscode`-free; the ports
// come in on `SetupToolDeps.config.notice` (lmtools/configWire.ts builds them).
//   jobs_noticeScan    the pending cards (evidence, the exact write they would make, the question) and the "not recognised" lines, for one repo or every repo
//                      of the roster. Writes NOTHING to a setting; the scan only reads.
//   jobs_noticeAnswer  records the person's answer. "configured" is refused unless the setting now holds the proposed value (read back from the store), so the
//                      card path (`jobs_setupApply`, its approval card and `writeVerdict`) cannot be skipped. The write itself never goes through this file.

import { NoticeMemory, NOTICE_ANSWERS, type NoticeAnswer, type NoticeMemoryPort } from '../knowledge/noticeMemory.js';
import { holdsProposed, scanRepo, type Notice, type NoticeReaders, type RepoScan } from '../knowledge/notice.js';
import { repoFilesOf } from '../knowledge/noticeFs.js';
import { sectionTitle } from './configCatalog.js';
import { placeOf } from './configRules.js';
import type { SetupToolDef, SetupToolDeps } from './setupTools.js';

export interface NoticePorts {
  /** The roster's repositories (the names are the roster map's keys) with the checkout path when it was found. */
  repos(): { name: string; path: string | undefined }[];
  /** The readers over one checkout folder. */
  readers(path: string): NoticeReaders;
  /** Every file of a checkout (relative, bounded); defaults to the node:fs walk. */
  files?(path: string): readonly string[];
  memory: NoticeMemoryPort;
  now?(): string;
}

const NOT_AVAILABLE = 'The "I notice" scan is not available in this window (its repository ports are not wired).';
const CHECKS_KEY = 'jobs.checks.repos';

const memoryOf = (ports: NoticePorts): NoticeMemory => new NoticeMemory(ports.memory, ports.now);

/** The roster name the person meant: exact, case-insensitive, or the `/name` suffix (the way jobs_agentsAssign resolves one). */
function resolveRepo(ports: NoticePorts, input: unknown): { name: string; path: string | undefined } | { error: string } {
  const repos = ports.repos();
  const want = typeof input === 'string' ? input.trim() : '';
  const hit = repos.find((r) => r.name === want) ?? repos.find((r) => r.name.toLowerCase() === want.toLowerCase()) ?? repos.find((r) => r.name.toLowerCase().endsWith(`/${want.toLowerCase()}`));
  return hit ?? { error: `${want || 'A repository'} is not in the roster. The repositories are: ${repos.map((r) => r.name).join(', ') || '(none)'}.` };
}

async function scan(ports: NoticePorts, deps: SetupToolDeps, repo: { name: string; path: string }, ignoreExisting = false): Promise<RepoScan> {
  const files = ports.files ? ports.files(repo.path) : repoFilesOf(repo.path);
  return scanRepo(files, ports.readers(repo.path), { repoKey: repo.name, checksRepos: deps.store.read(CHECKS_KEY).value, ...(ignoreExisting ? { ignoreExisting: true } : {}) });
}

const show = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

function cardText(n: Notice): string {
  const place = placeOf(n.proposed.key);
  const where = `${place.screen === 'mechanism' ? 'Mechanism' : place.screen === 'agents' ? 'Agents' : 'Settings'} screen, ${sectionTitle(place.screen, place.section)}`;
  return [
    `- ${n.title}  [id ${n.id}]`,
    `  Evidence: ${n.evidence.join('; ')}`,
    `  Preview, exactly what Configure now writes (${where}): ${n.proposed.key} = ${show(n.proposed.value)}`,
    `  Ask: ${n.question}`,
  ].join('\n');
}

const scanTool: SetupToolDef = {
  name: 'jobs_noticeScan',
  async run(input, deps) {
    const ports = deps.config?.notice;
    if (!ports) return NOT_AVAILABLE;
    const targets = typeof input.repo === 'string' && input.repo.trim() !== '' ? [resolveRepo(ports, input.repo)] : ports.repos();
    if (targets.length === 0) return 'The roster has no repositories, so there is nothing to scan.';
    const memory = memoryOf(ports);
    const blocks: string[] = [];
    let cards = 0;
    for (const t of targets) {
      if ('error' in t) return `Refused: ${t.error}`;
      if (!t.path) {
        blocks.push(`## ${t.name}\nNo checkout folder was found for it, so it was not scanned.`);
        continue;
      }
      const r = await scan(ports, deps, { name: t.name, path: t.path });
      const pending = memory.pending(t.name, r.notices);
      cards += pending.length;
      const hidden = r.notices.length - pending.length;
      blocks.push(
        [
          `## ${t.name}`,
          ...(pending.length > 0 ? pending.map(cardText) : ['No new "I notice" cards.']),
          ...(hidden > 0 ? [`(${hidden} found earlier and answered: Not now until its evidence changes, Never for good, or already configured.)`] : []),
          ...r.notRecognised.map((l) => `- ${l.line}`),
          ...(r.profile.length > 0 ? [`Profile line: ${r.profile.join('; ')}`] : []),
        ].join('\n'),
      );
    }
    deps.trace(`[jobs-notice] scanned ${targets.length} repositories, ${cards} cards`);
    return [
      `${cards} "I notice" ${cards === 1 ? 'card' : 'cards'} to propose. A scan writes nothing. For each card the person answers:`,
      '- yes (Configure now): `jobsSetupApply` with the preview key and value (the approval card), `jobsSetupVerify` with key and value, then `jobsNoticeAnswer` configured;',
      '- Not now: `jobsNoticeAnswer` notNow (the card stays hidden until its evidence changes); Never for this repo: `jobsNoticeAnswer` never.',
      'A "not recognised" line has no setting to propose: its next step is Add by hand (the configurator opens on it), never silent.',
      '',
      ...blocks,
    ].join('\n');
  },
};

const answerTool: SetupToolDef = {
  name: 'jobs_noticeAnswer',
  async run(input, deps) {
    const ports = deps.config?.notice;
    if (!ports) return NOT_AVAILABLE;
    const answer = input.answer as NoticeAnswer;
    if (!NOTICE_ANSWERS.includes(answer)) return `Refused: answer is one of ${NOTICE_ANSWERS.join(', ')}. Nothing was recorded.`;
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!/^[a-z0-9]+:[a-z0-9]+$/.test(id)) return 'Refused: id is the card id from jobsNoticeScan, like e2e:detox. Nothing was recorded.';
    const repo = resolveRepo(ports, input.repo);
    if ('error' in repo) return `Refused: ${repo.error} Nothing was recorded.`;
    if (!repo.path) return `Refused: no checkout folder was found for ${repo.name}. Nothing was recorded.`;
    // The card is rebuilt (even when its suite is already saved) to know its proposed write and its fingerprint.
    const card = (await scan(ports, deps, { name: repo.name, path: repo.path }, true)).notices.find((n) => n.id === id);
    if (!card) return `Refused: ${repo.name} has no "${id}" card now. Run jobsNoticeScan for the current ids. Nothing was recorded.`;
    if (answer === 'configured') {
      const now = deps.store.read(card.proposed.key).value;
      if (!holdsProposed(now, card.proposed.value)) return `Refused: ${card.proposed.key} does not hold the proposed value yet (it reads ${show(now)}). Apply it with jobsSetupApply (the approval card) first, then answer configured. Nothing was recorded.`;
    }
    try {
      memoryOf(ports).answer(repo.name, id, answer, card.fingerprint);
    } catch (err) {
      // the memory is a file: a read-only folder or a lock must come back as a line the agent can say, not a raw error out of the tool
      return `Not recorded: ${(err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0]!.slice(0, 200)}. Nothing was changed.`;
    }
    deps.trace(`[jobs-notice] ${repo.name} ${id}: ${answer}`);
    return answer === 'configured' ? `Recorded: ${id} is configured for ${repo.name} (${card.proposed.key} holds the proposed value).` : answer === 'notNow' ? `Recorded: ${id} stays hidden for ${repo.name} until its evidence changes.` : `Recorded: ${id} is never proposed again for ${repo.name}.`;
  },
};

export const NOTICE_TOOLS: readonly SetupToolDef[] = [scanTool, answerTool];
