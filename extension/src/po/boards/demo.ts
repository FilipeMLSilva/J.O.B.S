// Two watched boards on the demo's data, for the UI harness: SHOP is a Kanban board in its own words ("Selected for Development",
// "Code Review", "Testing"), BILL a Scrum board whose Backlog is its backlog section. `vscode`-free.

import type { MovePorts } from './move.js';
import { mapColumns } from './stages.js';
import { BoardWatcher, type BoardState, type WatchCard } from './watch.js';
import type { WatchPorts } from '../cockpit/surface.js';

const card = (key: string, title: string, stage: WatchCard['stage'], column: string | undefined, status: string, o: Partial<WatchCard> = {}): WatchCard => ({
  key,
  title,
  project: key.replace(/-\d+$/, ''),
  status,
  statusId: status,
  stage,
  ...(column ? { column } : {}),
  labels: [],
  components: [],
  issueType: 'Story',
  updatedAt: 0,
  ...o,
});

export function demoBoards(now: number): BoardState[] {
  const shopCols = [
    { name: 'Backlog', statusIds: ['Open'] },
    { name: 'Selected for Development', statusIds: ['Selected for Development'] },
    { name: 'In Progress', statusIds: ['In Progress'] },
    { name: 'Code Review', statusIds: ['Code Review'] },
    { name: 'Testing', statusIds: ['Testing'] },
    { name: 'Done', statusIds: ['Done'] },
  ];
  const shopMap = mapColumns(shopCols, { category: (id) => (id === 'Done' ? 'done' : id === 'Open' || id === 'Selected for Development' ? 'new' : 'indeterminate') });
  const basket = { epicKey: 'SHOP-3', epicSummary: 'Basket that lasts' };
  const shop: WatchCard[] = [
    card('SHOP-70', 'Returns policy page copy', 'backlog', 'Backlog', 'Open', { chip: 'refine', assignee: 'K. Johnson' }),
    card('SHOP-72', 'Gift cards at checkout', 'backlog', 'Backlog', 'Open', { chip: 'poCheck', labels: ['po-check', 'payments', 'checkout'], ...basket }),
    card('SHOP-41', 'Keep the basket for 7 days', 'ready', 'Selected for Development', 'Selected for Development', { chip: 'ready', ...basket, changedAt: now - 120_000, from: 'backlog' }),
    card('SHOP-47', 'Basket badge shows the count', 'progress', 'In Progress', 'In Progress', { assignee: 'Grace Hopper', ...basket }),
    card('SHOP-51', 'Address lookup times out on slow networks', 'progress', 'In Progress', 'In Progress', { assignee: 'Alan Turing', issueType: 'Bug', flagged: true }),
    card('SHOP-33', 'Free shipping threshold', 'review', 'Code Review', 'Code Review', { assignee: 'Ada Lovelace', ...basket }),
    card('SHOP-38', 'Saved cards: remove one', 'review', 'Testing', 'Testing', { assignee: 'Edsger Dijkstra', issueType: 'Task', labels: ['wallet'] }),
    card('SHOP-29', 'Basket survives a log out', 'done', 'Done', 'Done', { assignee: 'Grace Hopper', issueType: 'Epic', ...basket }),
  ];
  const billCols = [
    { name: 'To Do', statusIds: ['To Do'] },
    { name: 'In Progress', statusIds: ['In Progress'] },
    { name: 'Done', statusIds: ['Done'] },
  ];
  const billMap = mapColumns(billCols, { category: (id) => (id === 'Done' ? 'done' : id === 'To Do' ? 'new' : 'indeterminate') });
  const bill: WatchCard[] = [
    card('BILL-14', 'Invoice PDF in the customer\'s language', 'backlog', undefined, 'To Do', { chip: 'refine' }),
    card('BILL-18', 'VAT number check', 'ready', 'To Do', 'To Do', { assignee: 'Barbara Liskov' }),
    card('BILL-11', 'Refund to the original card', 'progress', 'In Progress', 'In Progress', { assignee: 'Ken Thompson' }),
  ];
  const names = (m: typeof shopMap): Record<string, string> => Object.fromEntries(m.columns.flatMap((c) => c.statusIds.map((id) => [id, id])));
  return [
    { board: { id: 1, name: 'SHOP board', project: 'SHOP', type: 'kanban' }, reading: false, snap: { board: { id: 1, name: 'SHOP board', project: 'SHOP', type: 'kanban' }, map: shopMap, cards: shop, total: shop.length, readAt: now - 20_000, statusNames: names(shopMap) } },
    { board: { id: 2, name: 'BILL Scrum', project: 'BILL', type: 'scrum' }, reading: false, snap: { board: { id: 2, name: 'BILL Scrum', project: 'BILL', type: 'scrum' }, map: billMap, cards: bill, total: bill.length, readAt: now - 40_000, statusNames: names(billMap) } },
  ];
}

/** The watch ports over the demo boards: nothing reaches Jira (a move is refused in words). */
export function demoWatch(now: number): WatchPorts {
  const watcher = new BoardWatcher({
    jira: { searchAll: async () => [], fields: async () => [], search: async () => ({ startAt: 0, maxResults: 0, total: 0, issues: [] }) },
    projects: () => ['SHOP', 'BILL'],
    chosen: () => [],
    overrides: () => ({}),
    lifecycle: () => ({ mode: 'labels', refineByDevs: 'refine-by-devs', poCheck: 'po-check', backlogReady: 'backlog-ready' }),
    focused: () => true,
    now: () => now,
    changed: () => undefined,
  });
  watcher.seed(demoBoards(now));
  const move: MovePorts = { jira: { transitions: async () => [], transition: async () => ({ id: '', name: '' }) }, choose: async () => undefined, runId: () => 'demo', now: () => now };
  return { watcher, move, itsm: () => [{ id: 'itsm:INC0012345', number: 'INC0012345', title: 'Checkout fails for Maestro cards', state: 'In progress', group: 'FT_shop', needsYou: true }], itsmMap: () => ({ FT_shop: 'SHOP' }), boardUrl: (id) => `https://jira.example.com/secure/RapidBoard.jspa?rapidView=${id}`, openUrl: () => undefined };
}
