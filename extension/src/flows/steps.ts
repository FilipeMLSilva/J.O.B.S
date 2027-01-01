// The steps a flow can be made of. One block each; the page, the checks and the consent read it, so a new step needs nothing else there. What a step DOES is
// bound to its id in `run.ts` and is the same function the button calls: a flow adds no second way to do something. Free of `vscode`.

import { SPLIT_BY, SPLIT_WAYS } from './facts.js';
import { lineDef } from './lines.js';
import type { Field, Kind, StepDef } from './types.js';

const f = (kind: Kind, label: string, o: Partial<Field> = {}): Field => ({ kind, label, ...o });
const DONE = ['done', 'failed'] as const;
export const TICKET_CHANGES = ['is new on my boards', 'moves to a status', 'gets a label'] as const;

export const STEPS: readonly StepDef[] = [
  // ---- Start
  { id: 'on.time', group: 'Start', name: 'At a time', says: 'Starts at a time of the day, on the days you choose.', in: { at: f('time', 'Time'), days: f('days', 'Days', { optional: true }), zone: f('zone', 'Time zone', { optional: true }) }, out: { day: f('text', 'The day') }, ways: ['then'], effect: 'start', alone: 'yes' },
  { id: 'on.editor-opened', group: 'Start', name: 'VS Code opens', says: 'Starts when VS Code opens.', in: {}, out: {}, ways: ['then'], effect: 'start', alone: 'yes' },
  { id: 'on.tag', group: 'Start', name: 'A tag appears', says: 'Starts when a ticket or a pull request gets one of these J.O.B.S tags, while Flow is on.', in: { tags: f('tags', 'Tags') }, out: { ticket: f('ticket', 'The ticket'), pr: f('pr', 'The pull request'), title: f('text', 'Its title') }, ways: ['then'], effect: 'start', alone: 'yes' },
  { id: 'on.ticket', group: 'Start', name: 'A ticket changes', says: 'Starts when this happens to a ticket on your boards, while Flow is on.', in: { when: f('text', 'When it', { oneOf: TICKET_CHANGES }), value: f('word', 'Which', { optional: true }) }, out: { ticket: f('ticket', 'The ticket'), title: f('text', 'Its title') }, ways: ['then'], effect: 'start', alone: 'yes' },
  { id: 'on.by-hand', group: 'Start', name: 'By hand', says: 'Starts only when you press Run.', in: { about: f('text', 'You give it', { optional: true, oneOf: ['nothing', 'a ticket', 'a pull request'] }) }, out: { ticket: f('ticket', 'The ticket'), pr: f('pr', 'The pull request'), title: f('text', 'Its title') }, ways: ['then'], effect: 'start', alone: 'yes' },
  { id: 'on.pr-opened', group: 'Start', name: 'A PR is opened', says: 'Starts when a pull request appears in your list.', in: {}, out: { pr: f('pr', 'The pull request'), title: f('text', 'Its title') }, ways: ['then'], effect: 'start', alone: 'yes' },
  { id: 'on.ticket-assigned', group: 'Start', name: 'Assigned to me', says: 'Starts when a ticket becomes yours.', in: {}, out: { ticket: f('ticket', 'The ticket'), title: f('text', 'Its title') }, ways: ['then'], effect: 'start', alone: 'yes' },

  // ---- Decide (it reads what is known already; nothing is asked of Jira for it twice)
  { id: 'if.ticket', group: 'Decide', name: 'If', says: 'Two ways on: yes and no.', in: { if: f('conditions', 'If'), match: f('text', 'Of these', { optional: true, oneOf: ['all', 'any'] }) }, out: {}, ways: ['yes', 'no'], effect: 'read', alone: 'yes' },
  { id: 'if.split', group: 'Decide', name: 'Split', says: 'One way on for each value, and one for the rest.', in: { by: f('text', 'By', { oneOf: SPLIT_BY }), values: f('words', 'Values') }, out: {}, ways: [...SPLIT_WAYS, 'other'], effect: 'read', alone: 'yes' },

  // ---- Look up (nothing is written, no model)
  { id: 'get.my-work', group: 'Look up', name: 'My open work', says: 'Reads what waits for you in Jira and GitHub.', in: {}, out: { text: f('text', 'The list') }, ways: DONE, effect: 'read', alone: 'yes' },
  { id: 'get.standup', group: 'Look up', name: 'Standup notes', says: 'Puts together what you did from the record on this PC.', in: { period: f('text', 'Period', { optional: true, oneOf: ['today', 'yesterday', 'since-yesterday'] }) }, out: { text: f('text', 'The notes') }, ways: DONE, effect: 'read', alone: 'yes' },
  { id: 'get.docs', group: 'Look up', name: 'Search the docs', says: 'Looks for words in the documentation.', in: { query: f('text', 'Words') }, out: { text: f('text', 'What it found') }, ways: DONE, effect: 'read', alone: 'yes' },
  { id: 'get.archive', group: 'Look up', name: 'Find past work', says: 'Looks for words in finished tickets and reviews.', in: { query: f('text', 'Words') }, out: { text: f('text', 'What it found') }, ways: DONE, effect: 'read', alone: 'yes' },

  // ---- Work (it uses a model; what it makes stays on this PC)
  { id: 'do.review-draft', group: 'Work', name: 'Draft a review', says: 'Reads the pull request and writes a draft. Nothing is posted.', in: { pr: f('pr', 'Pull request'), ticket: f('ticket', 'Ticket', { optional: true }) }, out: { review: f('draft', 'The draft') }, ways: DONE, effect: 'local', alone: 'yes', spends: true },
  { id: 'do.check-ticket', group: 'Work', name: 'Check a ticket', says: 'Reads the ticket and says what is missing before work starts.', in: { ticket: f('ticket', 'Ticket') }, out: { text: f('text', 'What it found') }, ways: DONE, effect: 'local', alone: 'yes', spends: true },
  { id: 'do.address', group: 'Work', name: 'Address comments', says: 'Answers each comment on your pull request, with a change where one is asked for.', in: { pr: f('pr', 'Pull request') }, out: {}, ways: DONE, effect: 'write', alone: 'consent', spends: true, outside: true },
  { id: 'do.fix', group: 'Work', name: 'Fix the checks', says: 'Reads the red check of your pull request, repairs it and pushes.', in: { pr: f('pr', 'Pull request') }, out: {}, ways: DONE, effect: 'write', alone: 'consent', spends: true, outside: true },

  // ---- Flows
  { id: 'do.flow', group: 'Flows', name: 'Run a flow', says: 'Another flow as one step, on the same ticket or pull request. This one goes on when that one ended.', in: { flow: f('flow', 'Flow') }, out: {}, ways: DONE, effect: 'local', alone: 'yes', spends: true, outside: true },

  // ---- Person
  { id: 'ask.go-on', group: 'Person', name: 'Ask me', says: 'Asks you, and waits for the answer.', in: { question: f('text', 'Question') }, out: {}, ways: ['yes', 'no', 'noAnswer'], effect: 'ask', alone: 'yes' },
  { id: 'ask.show-text', group: 'Person', name: 'Show me the text', says: 'Shows you the text. What you approve is what goes on, word for word.', in: { text: f('draft', 'Text') }, out: { text: f('approved', 'The approved text') }, ways: ['approved', 'notNow', 'noAnswer'], effect: 'ask', alone: 'yes' },

  // ---- Write (never repeated, never with a text nobody approved)
  { id: 'write.post-review', group: 'Write', name: 'Post the review', says: 'Posts the review you approved on the pull request.', in: { pr: f('pr', 'Pull request'), text: f('approved', 'Review') }, out: {}, ways: DONE, effect: 'write', alone: 'never' },
  { id: 'write.comment', group: 'Write', name: 'Comment in Jira', says: 'Posts the text you approved on the ticket.', in: { ticket: f('ticket', 'Ticket'), text: f('approved', 'Comment') }, out: {}, ways: DONE, effect: 'write', alone: 'never' },
  // the small ones: in a flow that is on they go by themselves, on a ticket that is the person's or nobody's, with a value a person typed
  { id: 'write.assign-me', group: 'Write', name: 'Assign to me', says: 'Makes a ticket nobody has yours.', in: { ticket: f('ticket', 'Ticket') }, out: {}, ways: DONE, effect: 'write', alone: 'consent' },
  { id: 'write.label', group: 'Write', name: 'Add a label', says: 'Adds the label you name to your ticket.', in: { ticket: f('ticket', 'Ticket'), label: f('word', 'Label') }, out: {}, ways: DONE, effect: 'write', alone: 'consent' },
  { id: 'write.unlabel', group: 'Write', name: 'Take a label off', says: 'Takes the label you name off your ticket.', in: { ticket: f('ticket', 'Ticket'), label: f('word', 'Label') }, out: {}, ways: DONE, effect: 'write', alone: 'consent' },
  { id: 'write.flag', group: 'Write', name: 'Flag the ticket', says: 'Puts the flag of Jira on your ticket.', in: { ticket: f('ticket', 'Ticket') }, out: {}, ways: DONE, effect: 'write', alone: 'consent' },
  { id: 'write.move', group: 'Write', name: 'Move the ticket', says: 'Moves your ticket to the status you name.', in: { ticket: f('ticket', 'Ticket'), to: f('word', 'Status') }, out: {}, ways: DONE, effect: 'write', alone: 'consent' },

  // ---- Tell
  { id: 'tell.notify', group: 'Tell', name: 'Notify me', says: 'Shows you a notice.', in: { text: f('text', 'Text') }, out: {}, ways: ['done'], effect: 'local', alone: 'yes' },
  { id: 'tell.inbox', group: 'Tell', name: 'Put in my feed', says: 'Adds it to the feed of your flows.', in: { text: f('text', 'Text') }, out: {}, ways: ['done'], effect: 'local', alone: 'yes' },
  { id: 'tell.report', group: 'Tell', name: 'Save a report', says: 'Saves it as a file on this PC.', in: { text: f('text', 'Text') }, out: {}, ways: DONE, effect: 'local', alone: 'yes' },
];

const BY_ID = new Map(STEPS.map((s) => [s.id, s]));
export const stepDef = (id: string): StepDef | undefined => BY_ID.get(id) ?? lineDef(id);
