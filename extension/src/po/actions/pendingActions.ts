// PO mode, chat first. The three actions the chat uses to work on many tickets at once: put a SET in focus (a JQL search inside the PO projects,
// read-only), stage a lifecycle action for that set (nothing is written: it waits in Pending changes until the person presses Apply in the panel), and
// read what is staged. The writes themselves stay the ordinary write actions (markBacklogReady, markRefined, tagRefineByDevs, untagRefineByDevs).

import { SET_ACTIONS, type SetAction } from '../pending/setActions.js';
import { PoRefuse } from './refuse.js';
import type { PoActionDef, PoActionPorts } from './types.js';

const str = (p: Record<string, unknown>, k: string): string => (typeof p[k] === 'string' ? (p[k] as string) : '');
const list = (p: Record<string, unknown>, k: string): string[] => (Array.isArray(p[k]) ? (p[k] as unknown[]).filter((x): x is string => typeof x === 'string') : []);

function pending(ports: PoActionPorts): NonNullable<PoActionPorts['pending']> {
  if (!ports.pending) throw new PoRefuse('failed', 'Pending changes are not available in this window yet.');
  return ports.pending;
}

const counts = (rows: readonly { stage: string }[]): string => {
  const by = new Map<string, number>();
  for (const r of rows) by.set(r.stage, (by.get(r.stage) ?? 0) + 1);
  return [...by].sort((a, b) => b[1] - a[1]).map(([s, n]) => `${n} ${s}`).join(', ');
};

export const PENDING_ACTIONS: readonly PoActionDef[] = [
  {
    id: 'focusSet',
    title: 'Show a set of tickets',
    kind: 'nav',
    description:
      'Show a SET of tickets in the PO focus panel, so the person sees exactly what you are talking about: a JQL search, kept inside the configured PO projects (do not name the project), at most 500 tickets, read-only. Answers how many matched, how many are in each lifecycle stage, and the first keys. Use it before staging an action for many tickets (stageForSet).',
    params: {
      title: { type: 'string', required: true, description: 'What the set is, in a few words: "Stories already in the backlog".', maxLength: 80 },
      jql: { type: 'string', required: true, description: 'The JQL condition, without the project: for example issuetype = Story AND statusCategory = "To Do". An ORDER BY may follow.', maxLength: 1000 },
    },
    confirm: (p) => `Show ${str(p, 'title')} in the panel`,
    async handler(p, { ports }) {
      const set = await pending(ports).showSet(str(p, 'title'), str(p, 'jql')).catch((err: unknown) => {
        throw new PoRefuse('failed', `The set could not be read: ${err instanceof Error ? err.message : String(err)}`);
      });
      const keys = set.rows.map((r) => r.key);
      const shown = `${keys.slice(0, 40).join(', ')}${keys.length > 40 ? `, and ${keys.length - 40} more` : ''}`;
      return {
        message: `"${set.title}" is in the panel: ${set.total} ticket${set.total === 1 ? '' : 's'}${set.truncated ? ` (the first ${set.rows.length} are shown)` : ''}${set.rows.length ? ` (${counts(set.rows)})` : ''}. ${shown ? `Keys: ${shown}.` : ''}`.trim(),
        data: { total: set.total, keys },
        echo: `You showed "${set.title}" in the panel`,
      };
    },
  },
  {
    id: 'stageForSet',
    title: 'Stage a change for many tickets',
    kind: 'local',
    description:
      'Stage ONE lifecycle change for many tickets: by default every ticket of the set in focus (focusSet), or the keys named. Nothing is written to Jira: each change waits in Pending changes in the focus panel, and the person applies them there with one click (sent one at a time, so Jira is not flooded). A ticket already where the change would put it is skipped. Tell the person what you staged and that they apply it in the panel.',
    params: {
      action: { type: 'string', required: true, description: 'markBacklogReady, markRefined, tagRefineByDevs or untagRefineByDevs.', oneOf: SET_ACTIONS },
      keys: { type: 'string[]', description: 'Only these tickets. Leave out for every ticket of the set in focus.' },
      except: { type: 'string[]', description: 'Tickets of the set to leave out.' },
      devsRefined: { type: 'boolean', description: 'markRefined / markBacklogReady only: true ONLY when the person said the developers refined them, so the Refine by Devs tag is removed too.' },
    },
    confirm: (p) => `Stage ${str(p, 'action')} for ${list(p, 'keys').length || 'every ticket of the set in focus'}`,
    async handler(p, { ports }) {
      const hub = pending(ports);
      const keys = list(p, 'keys');
      if (keys.length === 0 && !hub.set) throw new PoRefuse('invalid', 'No set is in focus: show one with focusSet first, or name the keys.');
      const r = hub.stageMany(str(p, 'action') as SetAction, keys.length ? keys : undefined, { except: list(p, 'except'), devsRefined: p.devsRefined === true });
      const n = hub.list().length;
      return {
        message: `Staged ${r.staged} change${r.staged === 1 ? '' : 's'} (${str(p, 'action')}); nothing is written to Jira yet. ${n} change${n === 1 ? ' waits' : 's wait'} in Pending changes in the focus panel: the person applies them there with one click.${r.skipped.length ? ` Skipped ${r.skipped.length}, already there.` : ''}${r.refused.length ? ` Not staged: ${r.refused.slice(0, 5).join('; ')}${r.refused.length > 5 ? '; ...' : ''}.` : ''}`,
        data: { staged: r.staged, skipped: r.skipped.length, refused: r.refused.length, waiting: n },
        echo: `You staged ${r.staged} change${r.staged === 1 ? '' : 's'} in the panel`,
      };
    },
  },
  {
    id: 'pendingChanges',
    title: 'Read the pending changes',
    kind: 'nav',
    description: 'What is staged in Pending changes (waiting for the person to apply it in the focus panel), and the outcome of the last Apply. Nothing is written.',
    params: {},
    confirm: () => 'Read the pending changes',
    async handler(_p, { ports }) {
      const hub = pending(ports);
      const items = hub.list();
      const lines = items.slice(0, 30).map((c) => `- ${c.text}`);
      return {
        message: [items.length ? `${items.length} change${items.length === 1 ? '' : 's'} staged, waiting for the person to apply:` : 'Nothing is staged.', ...lines, items.length > 30 ? `- and ${items.length - 30} more` : '', hub.progress ? `Applying now: ${hub.progress.line}` : '', hub.said ? `Last Apply: ${hub.said}` : ''].filter(Boolean).join('\n'),
        data: { count: items.length },
        echo: 'You read the pending changes',
      };
    },
  },
];
