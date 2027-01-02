// A small fake Jira Data Center for the PO cockpit's real-window run. Invented data only: the projects, people and tickets of the design frames
// (canvas-v23 `w-overview`, `w-focus-*`). The window reads it through its own Jira client (`jobs.jira.url` points here), so the tracker, the Overview's counts
// and the focus panel's detail are the product's real reads, not a stand-in inside the product. It answers only what the PO surface asks: serverInfo, myself,
// project, priority, field, search (by what the JQL looks like), issue (with the changelog on `expand=changelog`), and an empty agile board list.
// Adds what Create needs: the project's epics / labels / components (reads), and ONE write it accepts: `POST /issue` (a new ticket). Every accepted write is
// kept in `writes` (method, path, body) so the run can prove "exactly one create, after consent, with the marker, and nothing else"; any other write is refused and
// listed as a WRITE ATTEMPT.
// Adds what Batch needs: the read-only text search for a possible existing ticket (SHOP-44, in `world.extra`, never a tracker row), the fresh read of a batch's tickets
// by their `batch-<n>` label, `refuse.summaryIncludes` (Jira refuses the create of a ticket whose summary has that text: the partial result) and `attempts` (every create tried).
// NOT the sandbox's jiraRest.mjs (that one is outside this territory and has no comments in search results): this one is the PO world.
import http from 'node:http';

export const PO_ME = { name: 'powner', displayName: 'P. Owner' };
const PEOPLE = {
  lovelace: { name: 'alovelace', displayName: 'A. Lovelace' },
  hopper: { name: 'ghopper', displayName: 'G. Hopper' },
  johnson: { name: 'kjohnson', displayName: 'K. Johnson' },
};
export const COMPONENTS = { SHOP: ['Basket', 'Checkout', 'Pricing'], BILL: ['Billing service'], MOB: ['App'], OPS: ['Tools'], DATA: ['Pipelines'], WEB: ['Site'] };
export const PROJECTS = { SHOP: 'checkout', BILL: 'billing', MOB: 'mobile app', OPS: 'internal tools', DATA: 'data platform', WEB: 'marketing site' };
/** backlog, ready, in progress, in review, done (the Overview's tiles). */
export const COUNTS = { SHOP: [14, 3, 2, 1, 38], BILL: [9, 2, 1, 1, 21], MOB: [11, 1, 1, 0, 17], OPS: [6, 0, 0, 1, 12], DATA: [8, 2, 1, 0, 9], WEB: [12, 1, 2, 1, 26] };

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// E: the watched boards read Jira Software's agile API: a board per project, its columns' statuses (ids), a saved filter. Invented, read only.
const STATUS_IDS = new Map();
export const statusId = (name) => {
  if (!STATUS_IDS.has(name)) STATUS_IDS.set(name, 10001 + STATUS_IDS.size);
  return STATUS_IDS.get(name);
};
/** The board's column a status name stands in (Backlog, Ready, In Progress, In Review, Done). */
export const columnOfStatus = (name) => (/done/i.test(name) ? 'Done' : /review/i.test(name) ? 'In Review' : /progress/i.test(name) ? 'In Progress' : /^ready/i.test(name) ? 'Ready' : 'Backlog');
export const mkStatus = (name) => ({ id: String(statusId(name)), name, statusCategory: { key: /progress|review/i.test(name) ? 'indeterminate' : /done/i.test(name) ? 'done' : 'new' } });
export const BOARD_COLUMNS = ['Backlog', 'Ready', 'In Progress', 'In Review', 'Done'];
export const BOARD_IDS = { SHOP: 1, BILL: 2, MOB: 3, OPS: 4, DATA: 5, WEB: 6 };
for (const n of ['Backlog', 'Ready to Do', 'In Progress', 'In Review', 'Done', 'Pending', 'Selected for refinement']) statusId(n);

export function buildWorld(now = Date.now()) {
  const iso = (ago) => new Date(now - ago).toISOString();
  const status = (name) => ({ id: String(statusId(name)), name, statusCategory: { key: /progress|review/i.test(name) ? 'indeterminate' : /done/i.test(name) ? 'done' : 'new' } });
  const mk = (key, o) => ({
    key,
    fields: {
      summary: o.summary,
      status: status(o.status ?? 'Backlog'),
      issuetype: { name: o.type ?? 'Story' },
      labels: o.labels ?? [],
      components: (o.components ?? []).map((name) => ({ name })),
      priority: { name: o.priority ?? 'Medium' },
      reporter: o.reporter ?? PEOPLE.lovelace,
      assignee: o.assignee ?? null,
      project: { key: key.replace(/-\d+$/, ''), name: PROJECTS[key.replace(/-\d+$/, '')] },
      created: iso(o.created ?? 20 * DAY),
      updated: iso(o.updated ?? HOUR),
      description: o.description ?? '',
      comment: { comments: (o.comments ?? []).map((c, i) => ({ id: String(900 + i), author: c.by, body: c.body, created: iso(c.ago) })) },
      issuelinks: o.links ?? [],
      ...(o.parent ? { parent: o.parent } : {}),
      ...(o.flagged ? { flagged: true } : {}),
    },
    history: (o.history ?? []).map((h, i) => ({ id: String(10040 + i), author: h.by, created: iso(h.ago), items: [{ field: h.field, fromString: h.from, toString: h.to }] })),
  });
  const mine = [
    mk('OPS-2', { summary: 'Backup job fails on Sundays', status: 'In Progress', updated: 3 * DAY, links: [{ type: { name: 'Blocks' }, inwardIssue: { key: 'OPS-1', fields: { status: status('In Progress') } } }], priority: 'Highest' }),
    mk('SHOP-41', { summary: 'Refund window for guest orders', status: 'Pending', updated: 2 * MIN, priority: 'High', components: ['Checkout'], labels: ['refunds'] }),
    mk('BILL-14', {
      summary: 'Invoice rounding on part payments', status: 'Selected for refinement', updated: 9 * MIN, labels: ['billing', 'rounding', 'refine-by-devs'], components: ['Billing service'], priority: 'High',
      parent: { key: 'BILL-3', fields: { summary: 'Payments' } },
      description: '## What\nEach part payment shows its own rounded amount on the invoice, and the invoice total stays the sum of the charges.\n## Why\nFinance wants the cents to add up to the invoice total.\n## Edge cases\n- A part payment of a single line shows the rounded line amount.\n- VAT per line is rounded before the total.\n## Acceptance criteria\n- Given an invoice paid in two parts, when each part is rounded to two decimals, then the parts add up to the invoice total.\n- Given a part payment of a single line, when it is shown, then the amount is the rounded line amount.\n- Given VAT per line, when the invoice is issued, then VAT is rounded per line before the total.',
      comments: [{ by: PEOPLE.lovelace, ago: HOUR, body: 'Finance wants the cents to add up to the invoice total.' }, { by: PEOPLE.hopper, ago: 9 * MIN, body: 'Part payments split one invoice across two charges. Round each line, or only the total?' }],
      history: [{ by: PEOPLE.lovelace, ago: DAY, field: 'labels', from: 'billing', to: 'billing rounding' }],
    }),
    mk('SHOP-38', { summary: 'Two new comments on export format', updated: 32 * MIN, comments: [{ by: PEOPLE.lovelace, ago: 40 * MIN, body: 'We would like the export as CSV.' }, { by: PEOPLE.hopper, ago: 32 * MIN, body: 'Either is fine for us.' }] }),
    mk('SHOP-33', {
      summary: 'Gift message limit', status: 'Ready to Do', updated: HOUR, labels: ['gift', 'backlog-ready'], components: ['Checkout'], parent: { key: 'SHOP-9', fields: { summary: 'Guest checkout' } },
      description: '## What\nAs a shopper\nI want a gift message of up to 200 characters\nSo that the label fits on the parcel\n## Acceptance criteria\n- A gift message of 200 characters is accepted.\n- A message of 201 characters is refused with the limit stated.\n- The label prints the whole message.',
      history: [{ by: PEOPLE.hopper, ago: HOUR, field: 'description', from: 'As a shopper\nI want a gift message of up to 140 characters\nSo that the label fits on the parcel', to: 'As a shopper\nI want a gift message of up to 200 characters\nSo that the label fits on the parcel' }],
    }),
    mk('BILL-9', { summary: 'Credit note layout', updated: HOUR, comments: [{ by: PEOPLE.lovelace, ago: HOUR, body: 'The totals box moved to the right.' }] }),
    mk('MOB-7', { summary: 'Offline order history', updated: 2 * HOUR, priority: 'High', history: [{ by: PEOPLE.johnson, ago: 2 * HOUR, field: 'priority', from: 'Medium', to: 'High' }] }),
    mk('SHOP-61', { summary: 'Order lookup times out', status: 'Backlog', updated: 8 * DAY, labels: ['refine-by-devs'] }),
    mk('SHOP-47', { summary: 'Postcode check before payment', updated: 2 * MIN, components: ['Checkout'], parent: { key: 'SHOP-9', fields: { summary: 'Guest checkout' } }, labels: [] }),
    mk('BILL-22', { summary: 'Late fee wording', updated: 4 * MIN, labels: [] }),
  ];
  // The Board of SHOP (invented). Ready (3) equals the Overview's Ready tile for SHOP. SHOP-66 moved back: G. Hopper took `backlog-ready` off it three hours ago and said why.
  const epic9 = { key: 'SHOP-9', fields: { summary: 'Guest checkout' } };
  const epic5 = { key: 'SHOP-5', fields: { summary: 'Order exports' } };
  const moved = mk('SHOP-66', {
    summary: 'Guest order lookup by email', status: 'Backlog', updated: 3 * HOUR, labels: ['lookup'], parent: epic9, assignee: PEOPLE.lovelace,
    comments: [{ by: PEOPLE.hopper, ago: 3 * HOUR - 4 * MIN, body: 'The ACs contradict the refund policy, so I took it out of backlog ready until we agree.' }],
    history: [{ by: PEOPLE.hopper, ago: 3 * HOUR, field: 'labels', from: 'lookup backlog-ready', to: 'lookup' }],
  });
  mine.push(moved);
  const board = [
    mk('SHOP-58', { summary: 'Saved addresses on mobile', status: 'Backlog', updated: 20 * MIN, labels: ['refine-by-devs', 'mobile'], parent: epic9, assignee: PEOPLE.hopper }),
    mine.find((i) => i.key === 'SHOP-61'),
    mk('SHOP-57', { summary: 'Footer links audit', status: 'Backlog', updated: 2 * HOUR, labels: ['performance'], assignee: PEOPLE.lovelace }),
    moved,
    mk('SHOP-44', { summary: 'Basket lost on sign-in (mobile)', status: 'Backlog', updated: 40 * MIN, labels: ['po-check', 'basket'], parent: epic9, assignee: PEOPLE.hopper }),
    mk('SHOP-21', { summary: 'Export CSV encoding', status: 'Backlog', updated: DAY, labels: ['po-check', 'export'], parent: epic5, assignee: PEOPLE.hopper }),
    mk('SHOP-35', { summary: 'Copy for the empty basket', status: 'Backlog', updated: 5 * HOUR, labels: ['backlog-ready', 'basket'], parent: epic9, assignee: PEOPLE.lovelace }),
    mk('SHOP-20', { summary: 'Export button on the orders page', status: 'Backlog', updated: 6 * HOUR, labels: ['backlog-ready', 'export'], parent: epic5, assignee: PEOPLE.lovelace }),
    mine.find((i) => i.key === 'SHOP-33'),
  ];
  const named = [['SHOP-70', 'Returns policy page copy', 'Highest', HOUR], ['BILL-31', 'Statement export to CSV', 'Highest', 3 * HOUR], ['MOB-14', 'Push notification opt-in', 'High', DAY], ['WEB-8', 'Cookie banner wording', 'High', 2 * DAY], ['DATA-5', 'Nightly sales rollup', 'Medium', 2 * DAY], ['OPS-9', 'Rotate the staging keys', 'Low', 4 * DAY]];
  const wiki = (t) => t.replace(/^## (.*)$/gm, 'h2. $1').replace(/^- /gm, '* ');
  const full = (summary) => ({
    components: ['Checkout'],
    description: wiki(`## What
${summary}, written so a developer can build it without asking.
## Why
The team asked for it in the last planning, and the customers notice it every week.
## Edge cases
- A guest who is not signed in sees the same result.
- An empty list shows a plain message.
## Acceptance criteria
- Given a signed-in customer, when they open the page, then ${summary.toLowerCase()} is shown within two seconds.
- Given an empty list, when the page loads, then the message "Nothing here yet" is shown.`),
  });
  const quick = new Set(['WEB-8', 'MOB-14']);
  const watching = named.map(([key, summary, priority, ago]) => mk(key, { summary, priority, updated: ago, ...(quick.has(key) ? { description: 'We need this quickly, please look at it.' } : full(summary)) }));
  // ONE card of the SHOP board is In Progress, so the watched board's Close items can be seen off, with the guard's sentence, on a ticket someone is on.
  watching.find((i) => i.key === 'SHOP-70').fields.status = status('In Progress');
  // close-out (S5): the ticket the research screens look at (SHOP-90) and a ticket somebody already has In Progress that reads like it (SHOP-52, in `extra`: found by the
  // text search, no tracker row): research raises it as a possible duplicate, and one in flight is a BLOCKER.
  const WHAT90 = 'Guests who leave checkout keep their basket for 7 days; on day 8 it is emptied.';
  watching.push(mk('SHOP-90', {
    summary: 'Keep a guest basket for 7 days', priority: 'High', updated: 2 * HOUR, components: ['Checkout'], parent: { key: 'SHOP-9', fields: { summary: 'Guest checkout' } },
    description: wiki(`## What
${WHAT90}
## Why
A guest who leaves checkout loses the basket and starts again, which costs us finished orders.
## Edge cases
- A guest signs in: the basket merges into the account basket.
- An item is no longer on sale after day 3: the guest is told it was removed.
## Acceptance criteria
- Given a guest with items, when they return within 7 days, then the basket holds the same items.
- Given day 8, when the guest returns, then the basket is empty.`),
  }));
  // SHOP-21 waits in "Ready for PO check": a full ticket, so Mark backlog ready has a ticket it can pass once research is skipped with a reason.
  const s21 = board.find((i) => i.key === 'SHOP-21');
  s21.fields.description = full('Export CSV encoding').description;
  s21.fields.components = [{ name: 'Checkout' }];
  const projects = Object.keys(PROJECTS);
  for (let n = 0; n < 35; n++) watching.push(mk(`${projects[n % 6]}-${100 + n}`, { summary: `Backlog item ${n + 1}`, priority: 'Low', updated: (5 + n) * DAY, ...full(`Backlog item ${n + 1}`) }));
  // Real-sized data on the DATA board: a title of a full sentence, one word with nowhere to break, many labels and components.
  const real = (key, o) => Object.assign(watching.find((i) => i.key === key).fields, o);
  real('DATA-104', { summary: 'As an analyst I want the consolidated quarterly revenue report to keep the currency each order was paid in, so that the totals of the regional teams match what finance sees at the end of the month', labels: ['reporting-and-analytics', 'quarterly-close', 'needs-finance-approval', 'multi-currency', 'regional-teams', 'data-platform-migration'], components: [{ name: 'Revenue consolidation service' }, { name: 'Currency conversion' }, { name: 'Reporting' }], assignee: { name: 'mlongname', displayName: 'Maximiliana Wolfeschlegelsteinhausen-Bergerdorff' } });
  real('DATA-110', { summary: `reports.finance.${'consolidated_revenue_by_region_and_currency_'.repeat(3)}v2` });
  // The project's epics (Create's Epic picker): not tracker rows, only reads.
  const epics = [['SHOP-9', 'Guest checkout'], ['SHOP-5', 'Order exports'], ['SHOP-12', 'Mobile basket'], ['SHOP-14', 'Returns and refunds']].map(([key, summary]) => mk(key, { summary, type: 'Epic', status: 'In Progress', labels: [] }));
  // Possible existing tickets for the Batch's "maybe existing" hint: found by a text search only, so no row of the tracker and no count changes.
  const extra = [
    mk('SHOP-44', { summary: 'Basket empties after login on the Android app', status: 'Backlog', priority: 'High' }),
    mk('SHOP-52', { summary: 'Guest basket kept for 7 days after checkout', status: 'In Progress', priority: 'High', components: ['Checkout'], parent: { key: 'SHOP-9', fields: { summary: 'Guest checkout' } }, assignee: PEOPLE.hopper, description: wiki(`## What
${WHAT90}
## Why
Guests lose the basket and start again.`) }),
  ];
  // E: the watched boards also feed the tracker, so a ticket on a board with no text would now be raised as unfinished. Only WEB-8 and MOB-14 are meant to be (P10):
  // every other invented ticket that has no description gets a complete one.
  for (const i of [...mine, ...board]) if (i && !i.fields.description) {
    i.fields.description = full(i.fields.summary).description;
    if (!i.fields.components.length) i.fields.components = [{ name: 'Checkout' }];
  }
  const have = new Set([...mine, ...watching, ...epics, ...extra].map((i) => i.key));
  return { mine, watching, epics, extra, board, mk, all: [...mine, ...watching, ...epics, ...extra, ...board.filter((i) => !have.has(i.key))] };
}

export async function startPoJira({ now = Date.now(), log = () => {} } = {}) {
  const world = buildWorld(now);
  const byKey = new Map(world.all.map((i) => [i.key, i]));
  const plain = (i) => ({ key: i.key, id: String(1000 + [...byKey.keys()].indexOf(i.key)), fields: i.fields });
  const calls = [];
  const writes = [];
  const attempts = [];
  const refuse = { summaryIncludes: null };
  let made = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json;charset=UTF-8' });
        res.end(JSON.stringify(body));
      };
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const p = url.pathname.replace(/^.*\/rest\/api\/2/, '').replace(/^.*(?=\/rest\/agile)/, '');
      calls.push(`${req.method} ${url.pathname}${url.search}`.slice(0, 200));
      if (/\/rest\/agile\/1\.0\/board/.test(url.pathname)) {
        const proj = url.searchParams.get('projectKeyOrId');
        const cfg = /\/board\/(\d+)\/configuration/.exec(url.pathname);
        const one = /\/board\/(\d+)\/(project|backlog)/.exec(url.pathname);
        const keyOf = (id) => Object.entries(BOARD_IDS).find(([, v]) => v === Number(id))?.[0];
        if (cfg) {
          const names = new Set(world.all.map((i) => i.fields.status.name));
          return send(200, {
            id: Number(cfg[1]), name: `${keyOf(cfg[1])} board`, type: 'kanban', filter: { id: String(10100 + Number(cfg[1])) },
            columnConfig: { columns: BOARD_COLUMNS.map((c) => ({ name: c, statuses: [...names].filter((n) => columnOfStatus(n) === c).map((n) => ({ id: String(statusId(n)) })) })) },
          });
        }
        if (one?.[2] === 'project') return send(200, { values: [{ key: keyOf(one[1]) ?? '' }] });
        if (one?.[2] === 'backlog') return send(200, { issues: [], total: 0 });
        const list = Object.entries(BOARD_IDS).filter(([k]) => !proj || k === proj).map(([k, id]) => ({ id, name: `${k} board`, type: 'kanban' }));
        return send(200, { values: list });
      }
      if (p === '/status') return send(200, [...STATUS_IDS].map(([name, id]) => ({ id: String(id), name, statusCategory: mkStatus(name).statusCategory })));
      if (p === '/serverInfo') return send(200, { version: '9.12.1', versionNumbers: [9, 12, 1], deploymentType: 'Server', baseUrl: `http://127.0.0.1:${server.address().port}` });
      if (p === '/myself') return send(200, { ...PO_ME, key: PO_ME.name, emailAddress: 'powner@example.test', timeZone: 'UTC' });
      if (p === '/project') return send(200, Object.entries(PROJECTS).map(([key, name], i) => ({ key, name, id: String(10000 + i) })));
      if (p === '/priority') return send(200, ['Highest', 'High', 'Medium', 'Low', 'Lowest'].map((name, i) => ({ id: String(i + 1), name })));
      if (p === '/field') {
        return send(200, [
          { id: 'summary', name: 'Summary', custom: false, schema: { type: 'string' } },
          { id: 'customfield_10200', name: 'Acceptance Criteria', custom: true, schema: { type: 'string', custom: 'com.atlassian.jira.plugin.system.customfieldtypes:textarea' } },
          { id: 'customfield_10014', name: 'Epic Link', custom: true, schema: { type: 'any', custom: 'com.pyxis.greenhopper.jira:gh-epic-link' } },
          { id: 'customfield_10011', name: 'Epic Name', custom: true, schema: { type: 'string', custom: 'com.pyxis.greenhopper.jira:gh-epic-label' } },
        ]);
      }
      const comps = /^\/project\/([A-Z]+)\/components$/.exec(p);
      if (comps && req.method === 'GET') return send(200, (COMPONENTS[comps[1]] ?? []).map((name, i) => ({ id: String(500 + i), name })));
      // Create: the one write the PO world takes (a new ticket). The body is kept whole, so the run can read the marker, the fields and the count.
      if (p === '/issue' && req.method === 'POST') {
        const f = body.fields ?? {};
        const project = f.project?.key ?? 'SHOP';
        attempts.push(String(f.summary ?? ''));
        if (refuse.summaryIncludes && String(f.summary ?? '').includes(refuse.summaryIncludes)) return send(400, { errorMessages: ['The field Severity is not available for defects in the Checkout component.'], errors: {} });
        made += 1;
        const key = `${project}-${300 + made}`;
        const issue = world.mk(key, { summary: String(f.summary ?? ''), type: f.issuetype?.name ?? 'Story', status: 'Backlog', labels: f.labels ?? [], components: (f.components ?? []).map((c) => c.name), priority: f.priority?.name ?? 'Medium', reporter: PO_ME, created: 0, updated: 0, description: String(f.description ?? '') });
        issue.fields.customfield_10200 = f.customfield_10200 ?? null;
        if (f.customfield_10014) issue.fields.parent = { key: f.customfield_10014, fields: { summary: byKey.get(f.customfield_10014)?.fields.summary ?? '' } };
        byKey.set(key, issue);
        world.mine.unshift(issue);
        writes.push({ method: req.method, path: url.pathname, body });
        return send(201, { id: String(2000 + made), key });
      }
      if (p === '/search') {
        const jql = String((req.method === 'GET' ? url.searchParams.get('jql') : body.jql) ?? '');
        const max = Number((req.method === 'GET' ? url.searchParams.get('maxResults') : body.maxResults) ?? 50);
        const startAt = Number((req.method === 'GET' ? url.searchParams.get('startAt') : body.startAt) ?? 0);
        const project = /project = ([A-Z]+)\b/.exec(jql)?.[1];
        let list = [];
        let total;
        const batch = /labels = "(batch-\d+)" AND summary ~ "([^"]*)"/.exec(jql);
        const bf = /filter = 101(\d\d)/.exec(jql);
        if (bf) {
          // a watched board's read: its filter is the project; the statuses on its columns; Done only when recent
          const key = Object.entries(BOARD_IDS).find(([, v]) => v === Number(bf[1]))?.[0];
          const ids = /status in \(([^)]*)\)/.exec(jql)?.[1].split(',').map((x) => x.trim()) ?? [];
          list = [...world.mine, ...world.watching, ...world.board].filter((i, n, a) => i && i.key.startsWith(`${key}-`) && i.fields.issuetype.name !== 'Epic' && a.findIndex((z) => z && z.key === i.key) === n && ids.includes(String(i.fields.status.id)) && (i.fields.status.statusCategory.key !== 'done' || Date.parse(i.fields.updated) > Date.now() - 14 * DAY));
        } else if (batch) list = world.mine.filter((i) => i.fields.labels.includes(batch[1]) && i.fields.summary === batch[2]);
        else if (project && /text ~ "/.test(jql)) {
          // the Batch's "maybe existing" search is ONE phrase (three of its words in a summary); the research run's similar-ticket search is several one-word terms OR-ed (any in the text)
          const terms = [...jql.matchAll(/text ~ "([^"]*)"/g)].map((m) => m[1].toLowerCase());
          const words = terms.flatMap((t) => t.split(' ')).filter((x) => x.length > 3);
          const orQuery = terms.length > 1;
          list = world.extra.filter((e) => e.key.startsWith(`${project}-`) && words.filter((x) => (orQuery ? `${e.fields.summary} ${e.fields.description}` : e.fields.summary).toLowerCase().includes(x)).length >= (orQuery ? 1 : 3));
        } else if (project === 'SHOP' && /sprint is EMPTY/.test(jql)) list = world.board.filter((i) => !i.fields.labels.includes('backlog-ready') && i.fields.status.statusCategory.key === 'new');
        else if (project === 'SHOP' && /labels = "backlog-ready"/.test(jql) && max > 0) list = world.board.filter((i) => i.fields.labels.includes('backlog-ready'));
        else if (project && /issuetype = Epic/.test(jql)) list = world.epics.filter((e) => e.key.startsWith(`${project}-`));
        else if (project && /labels is not EMPTY/.test(jql)) list = [...world.mine, ...world.watching].filter((i) => i.key.startsWith(`${project}-`) && i.fields.labels.length > 0);
        else if (project && max === 0) {
          const c = COUNTS[project];
          const i = /resolved >=/.test(jql) ? 4 : /status = "In Review"/.test(jql) ? 3 : /"In Progress"/.test(jql) ? 2 : /labels = /.test(jql) ? 1 : 0;
          total = c ? c[i] : 0;
        } else if (/reporter = currentUser\(\)/.test(jql)) list = world.mine;
        else if (project && /statusCategory/i.test(jql)) list = world.watching.filter((w) => w.key.startsWith(`${project}-`));
        else if (/key in \(/.test(jql)) {
          const keys = /key in \(([^)]*)\)/.exec(jql)[1].split(',').map((k) => k.trim());
          list = keys.map((k) => byKey.get(k)).filter(Boolean);
        }
        return send(200, { startAt, maxResults: max, total: total ?? list.length, issues: max === 0 ? [] : list.slice(startAt, startAt + max).map(plain) });
      }
      const m = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/i.exec(p);
      if (m && req.method === 'GET') {
        const i = byKey.get(m[1].toUpperCase());
        if (!i) return send(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} });
        const changelog = (url.searchParams.get('expand') ?? '').includes('changelog') ? { changelog: { histories: i.history } } : {};
        return send(200, { ...plain(i), ...changelog });
      }
      // What the Board writes. A label change (`PUT /issue/KEY` with Jira's own verbs) changes the invented ticket, so the Board reads the move back; a close is the workflow's
      // own transition. Every accepted write is kept whole in `writes`.
      const put = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)$/i.exec(p);
      if (put && req.method === 'PUT') {
        const i = byKey.get(put[1].toUpperCase());
        if (!i) return send(404, { errorMessages: ['Issue does not exist.'], errors: {} });
        for (const v of body.update?.labels ?? []) {
          if (v.add && !i.fields.labels.includes(v.add)) i.fields.labels.push(v.add);
          if (v.remove) i.fields.labels = i.fields.labels.filter((l) => l !== v.remove);
        }
        writes.push({ method: req.method, path: url.pathname, body });
        return send(204, {});
      }
      const tr = /^\/issue\/([A-Z][A-Z0-9_]*-\d+)\/transitions$/i.exec(p);
      const TRANS = { 11: 'Backlog', 12: 'Ready to Do', 21: 'In Progress', 22: 'In Review', 31: 'Done' };
      if (tr && req.method === 'GET') return send(200, { transitions: [{ id: '21', name: 'Start progress', to: { id: String(statusId('In Progress')), name: 'In Progress' } }, ...Object.entries(TRANS).filter(([id]) => id !== '21').map(([id, name]) => ({ id, name: id === '31' ? 'Done' : name, to: { id: String(statusId(name)), name } }))] });
      if (tr && req.method === 'POST') {
        const i = byKey.get(tr[1].toUpperCase());
        const to = TRANS[Number(body.transition?.id)] ?? 'Done';
        if (i) i.fields.status = mkStatus(to);
        writes.push({ method: req.method, path: url.pathname, body });
        return send(204, {});
      }
      // close-out (S5): Close as duplicate the Jira way: the site's resolutions (read) and the Duplicate link (the one more write it accepts).
      if (p === '/resolution' && req.method === 'GET') return send(200, [{ name: 'Done' }, { name: 'Duplicate' }, { name: "Won't Do" }]);
      if (p === '/issueLink' && req.method === 'POST') {
        writes.push({ method: req.method, path: url.pathname, body });
        return send(201, {});
      }
      // Anything that would write is refused: the PO world is read-only, and a write reaching it would be a finding.
      if (req.method !== 'GET') calls.push(`WRITE ATTEMPT ${req.method} ${url.pathname}`);
      return send(req.method === 'GET' ? 404 : 405, { errorMessages: ['The PO world answers reads only.'], errors: {} });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;
  log(`[po-world] fake Jira at ${url}`);
  return { url, calls, writes, attempts, refuse, world, close: () => new Promise((r) => server.close(() => r())) };
}
