//
import { Gh } from '../../extension/src/github/gh.js';
import { mergeClickFromUi } from '../../extension/src/github/mergeConsent.js';
import { MergeControl } from '../../extension/src/cockpit/mergeControl.js';
import { createJiraClient } from '../../extension/src/jira/factory.js';
import { acceptanceLines, MemoryLifecycleMemory, TicketLifecycle } from '../../extension/src/jira/lifecycle.js';
import { GuardedRunner } from '../../extension/src/live/allowList.js';
import { readIssue } from '../../extension/src/live/issueShape.js';
import { MemoryTransitionMemory } from '../../extension/src/viewers/transitions.js';
import { NodeCommandRunner } from '../../extension/src/wizard/nodePorts.js';

export async function runMerge(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const arg = (name: string): string => argv[argv.indexOf(name) + 1] ?? '';
  const repo = arg('--repo');
  const number = Number(arg('--pr'));
  const text = arg('--text');
  if (!repo || !number) throw new Error('merge-run needs --repo and --pr');
  const say = (o: Record<string, unknown>): void => console.log(JSON.stringify(o));

  const gh = new Gh({ runner: new GuardedRunner(new NodeCommandRunner()), mergeRunner: (click) => new GuardedRunner(new NodeCommandRunner(), click), trace: (l) => console.error(l) });
  const jira = createJiraClient({ env: { ...env, JOBS_JIRA_PAT: env.JOBS_JIRA_PAT ?? env.JOBS_ATLASSIAN_TOKEN }, url: () => env.JOBS_JIRA_URL });
  const life = new TicketLifecycle({
    jira,
    config: () => ({ transitions: {}, autoTransitions: false }),
    memory: new MemoryLifecycleMemory(),
    transitionMemory: new MemoryTransitionMemory(),
    chooseTransition: async () => undefined,
    notify: () => undefined,
    trace: (l) => console.error(l),
  });
  const ctl = new MergeControl({
    fresh: (r, n) => gh.freshRow(r, n, 'alice-dev'),
    methodSetting: () => 'default',
    methods: (r) => gh.mergeMethods(r),
    merge: (click, method) => gh.mergePr(click, method),
    mergeSha: async () => undefined,
    ticketFacts: async (key) => {
      const v = readIssue(await jira.issue(key, ['summary', 'description']));
      return { summary: v.summary, acceptance: acceptanceLines(v.description) };
    },
    life,
    journal: (l) => console.error(l),
  });

  // What the person sees: the panel from the listing row.
  const row = await gh.freshRow(repo, number, 'alice-dev');
  if (!row) {
    say({ stage: 'panel', error: 'not an open pull request' });
    return 2;
  }
  const view = ctl.view(row);
  say({ stage: 'panel', canMerge: view?.canMerge ?? false, checks: view?.checks.map((c) => `${c.ok ? 'ok' : 'no'}:${c.id}`) });

  // The click. (The real button is disabled when canMerge is false; the harness presses it anyway to prove the fresh re-check refuses.)
  const click = mergeClickFromUi({ repo: row.repo, number: row.number, headSha: row.headSha }, Date.now());
  const merged = await ctl.merge(click, row);
  say({ stage: 'merge', status: merged.status, message: merged.message });
  if (merged.status !== 'merged') return 2;

  // Move to Done: the drafted note is shown first; nothing is posted until Publish.
  const id = `${row.repo}#${row.number}`;
  const drafted = await ctl.openDraft(id);
  const draft = ctl.view(undefined, id)?.draft;
  say({ stage: 'draft', status: drafted.status, source: draft?.source, text: draft?.text });
  const published = await ctl.publish(id, text);
  say({ stage: 'publish', status: published.status, message: published.message });
  return published.status === 'done' ? 0 : 1;
}
