// J.O.B.S's own earlier copies of its Dev and PO agents leave ~/.copilot/agents once, moved to a .bak; any
// other agent, or a file named like one of J.O.B.S's but not J.O.B.S's, is never touched. Fakes only.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isJobsAgentCopy, retireAgentCopies, retiredMessage } from './retireAgentCopies.js';

const DEV = '---\nname: J.O.B.S Dev\ndescription: J.O.B.S Dev mode - plan a Jira ticket, hand it to the Copilot coding agent.\ntools: [\'jobsPlanTicket\']\n---\n# J.O.B.S Dev\n';
const PO = '---\nname: J.O.B.S PO\ndescription: J.O.B.S PO mode - check, refine and create user stories.\n---\n# J.O.B.S PO\n';

test('a file is J.O.B.S\'s copy only when its name AND its header say so', () => {
  assert.equal(isJobsAgentCopy('jobs-dev.agent.md', DEV), true);
  assert.equal(isJobsAgentCopy('jobs-po.agent.md', PO), true);
  assert.equal(isJobsAgentCopy('jobs-po.agent.md', DEV), false, 'the PO file naming the Dev agent');
  assert.equal(isJobsAgentCopy('my-dev.agent.md', DEV), false, 'another file name');
  assert.equal(isJobsAgentCopy('jobs-dev.agent.md', '---\nname: J.O.B.S Dev\ndescription: my own agent\n---\n'), false, 'not J.O.B.S\'s header');
  assert.equal(isJobsAgentCopy('jobs-dev.agent.md', '# J.O.B.S Dev\nno front matter'), false);
});

test('J.O.B.S\'s copies are moved to a stamped .bak in the same folder; the person\'s agents are left alone', () => {
  const files = new Map<string, string>([
    ['/h/.copilot/agents/jobs-dev.agent.md', DEV],
    ['/h/.copilot/agents/jobs-po.agent.md', '---\nname: Mine\ndescription: mine\n---\n'],
    ['/h/.copilot/agents/reviewer.agent.md', '---\nname: J.O.B.S Dev\ndescription: J.O.B.S x\n---\n'],
  ]);
  const moves: string[] = [];
  const fs = { readFile: (f: string) => files.get(f), rename: (a: string, b: string) => void (moves.push(`${a} -> ${b}`), files.set(b, files.get(a)!), files.delete(a)) };
  const moved = retireAgentCopies(['/h/.copilot/agents', '/h/missing'], fs, (...p) => p.join('/'), Date.UTC(2026, 10, 17, 15, 4, 5));
  assert.deepEqual(moved, ['/h/.copilot/agents/jobs-dev.agent.md.2026-11-17T15-04-05Z.bak']);
  assert.equal(files.get(moved[0]!), DEV, 'kept, not deleted');
  assert.equal(files.has('/h/.copilot/agents/jobs-po.agent.md'), true);
  assert.equal(files.has('/h/.copilot/agents/reviewer.agent.md'), true);
  assert.match(retiredMessage(moved), /moved aside, not deleted/);
});

test('a copy that cannot be moved is left as it is and said in the log; nothing throws', () => {
  const log: string[] = [];
  const moved = retireAgentCopies(['/a'], { readFile: () => DEV, rename: () => { throw new Error('EACCES'); } }, (...p) => p.join('/'), 0, (l) => void log.push(l));
  assert.deepEqual(moved, []);
  assert.match(log.join('\n'), /could not be moved aside: EACCES/);
});
