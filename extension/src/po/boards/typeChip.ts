// The ticket's kind as a chip, shared by the board, the ticket page and the creation page. A leaf module: the board's renderer and the
// ticket page's renderer import each other otherwise (a require cycle at load).

import { esc } from '../../cockpit/focus.js';

export function typeChip(type: string | undefined, compact = false): string {
  if (!type) return '';
  const t = type.toLowerCase();
  const kind = /epic/.test(t) ? 'epic' : /story/.test(t) ? 'story' : /bug|defect|incident|problem/.test(t) ? 'bug' : /sub-?task/.test(t) ? 'sub' : /task|chore/.test(t) ? 'task' : /spike|research/.test(t) ? 'spike' : 'other';
  // defects in the cockpit's red (its .tone-red), the one red the design allows
  // compact: beside the key (the ticket's own kind, apart from its labels): the coloured mark and the name in small caps
  return `<span class="wty ty-${kind}${kind === 'bug' ? ' tone-red' : ''}${compact ? ' wty-k' : ''}" title="${esc(type)}">${esc(type)}</span>`;
}
