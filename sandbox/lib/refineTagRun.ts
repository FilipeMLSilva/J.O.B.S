//
import { badgeOf, type BacklogRecord } from '../../extension/src/backlog/types.js';
import { buildQueue, type TicketInput } from '../../extension/src/queue/states.js';

const NOW = Date.parse('2026-11-04T12:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const DAY = 86_400_000;

const ticket = (key: string, over: Partial<TicketInput> = {}): TicketInput => ({ key, summary: `Sandbox ${key}`, status: 'To Do', assignee: null, reporter: 'rita', created: ago(DAY), recent: 'added', sprint: false, labels: [], ...over });

export async function runRefineTag(_argv: string[]): Promise<number> {
  const lines: string[] = [];
  const out = (k: string, v: unknown) => lines.push(`[refine-tag-run] ${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  const me = { jira: 'alice-dev' };
  // the checker ran on ABC-302 and left two open questions (advice)
  const record = { key: 'ABC-302', status: 'refined', ambiguities: [{ id: 'a1', question: 'Which berth tiers?', source: 'detector', resolved: false }], missingAccs: ['How will we know this story is done?'], startChoices: [], updatedAt: NOW } as unknown as BacklogRecord;
  const q = buildQueue({
    now: NOW,
    me,
    tickets: [ticket('ABC-301', { labels: ['refine-by-devs'] }), ticket('ABC-302', { labels: ['qa'], refined: false }), ticket('ABC-303', { labels: [] })],
  });
  const row = (key: string): string => {
    const i = q.items.find((x) => x.key === key)!;
    return `${i.group === 'needs-you' ? 'needs-you' : i.stateId}/${i.state}`;
  };
  out('tagged', row('ABC-301'));
  out('untagged_with_findings', row('ABC-302').replace('needs-you/', 'needs-you/'));
  out('advice', badgeOf(record).label);
  out('untagged_unchecked', row('ABC-303'));
  out('needs_you_rows', q.items.filter((i) => i.group === 'needs-you').length);
  const st = buildQueue({
    now: NOW,
    me,
    refine: { mode: 'statuses', name: 'Refine by Devs' },
    tickets: [ticket('ABC-304', { status: 'Refine by Devs' }), ticket('ABC-305', { labels: ['refine-by-devs'] })],
  });
  const word = (key: string): string => {
    const i = st.items.find((x) => x.key === key)!;
    return `${i.group === 'needs-you' ? 'needs-you' : i.stateId}/${i.state}`;
  };
  out('statuses_mode', `${word('ABC-304')},${word('ABC-305')}`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}
