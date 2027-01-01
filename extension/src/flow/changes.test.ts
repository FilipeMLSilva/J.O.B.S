import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { TicketInput } from '../queue/states.js';
import { TicketChanges } from './changes.js';

const t = (key: string, status = 'To Do', labels: string[] = []): TicketInput => ({ key, summary: `Title of ${key}`, status, assignee: null, labels });

async function board() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'flow-changes-'));
  const win = () => {
    const said: string[] = [];
    const c = new TicketChanges(path.join(dir, 'flows', 'seen', 'boards.json'), async (e) => void said.push(`${e.given.ticket} ${e.change.mark}`));
    return { said, c };
  };
  return { win };
}

test('the first reading says nothing; then a new ticket, a move and a label are each said once', async () => {
  const { win } = await board();
  const { said, c } = win();
  await c.note([t('ABC-1'), t('ABC-2')], true);
  assert.deepEqual(said, []);
  await c.note([t('ABC-1', 'In Progress'), t('ABC-2', 'To Do', ['spike']), t('ABC-3')], true);
  assert.deepEqual(said, ['ABC-1 moves to a status|in progress|1', 'ABC-2 gets a label|spike|1', 'ABC-3 is new on my boards']);
  await c.note([t('ABC-1', 'In Progress'), t('ABC-2', 'To Do', ['spike']), t('ABC-3')], true);
  assert.equal(said.length, 3);
});

test('a change that comes back later is a new one, and two windows that see the same one say the same', async () => {
  const { win } = await board();
  const [a, b] = [win(), win()];
  await a.c.note([t('ABC-1')], true);
  await Promise.all([a.c.note([t('ABC-1', 'Done soon')], true), b.c.note([t('ABC-1', 'Done soon')], true)]);
  assert.equal(new Set([...a.said, ...b.said]).size, 1, 'the claim on the mark leaves one');
  await a.c.note([t('ABC-1')], true);
  await a.c.note([t('ABC-1', 'Done soon')], true);
  assert.deepEqual(a.said.at(-1), 'ABC-1 moves to a status|done soon|3');
});

test('a reload makes nothing new, an empty answer empties nothing, and what changed while Flow was off is not made up for', async () => {
  const { win } = await board();
  const a = win();
  await a.c.note([t('ABC-1')], true);
  await a.c.note([], true);
  const b = win();
  await b.c.note([t('ABC-1')], true);
  await b.c.note([t('ABC-1', 'In Progress')], false);
  await b.c.note([t('ABC-1', 'In Progress')], true);
  assert.deepEqual([...a.said, ...b.said], []);
});
