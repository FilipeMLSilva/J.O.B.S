// Stage F: the Stage K agent mirror (`~/.jobs/agents`, a COPY of the user's agents) hands the J.O.B.S handoff tools to the agents it mirrors,
// so a mirrored agent used as a handoff chat can load the handoff and record a decision. `vscode`-free. The user's original file is never touched
// (the mirror is written from this function's output), and the rule that keeps it harmless is the one the lab found: a `tools:` list in a custom
// agent is an ALLOW-LIST, so adding a `tools:` line to an agent that has none would take away every other tool it has. Hence:
//   - the file has a `tools:` line (flow list, block list or one string): the two tool names are appended to it, and one instruction line is
//     appended to the body under the existing `<!-- jobs:mirror -->` mark;
//   - the file has no `tools:` line (or no front matter): it comes back exactly as it went in. Its agent already has every tool.

import { MIRROR_MARK } from './agents.js';

export const HANDOFF_TOOL_NAMES: readonly string[] = ['jobsHandoffContext', 'jobsHandoffNote'];
export const HANDOFF_LINE = 'When this chat is about a J.O.B.S handoff (the first message names it), load it first with the jobs handoff tool, and record each decision with the jobs handoff note tool.';

const TOOLS_LINE = /^(\s*)tools\s*:(.*)$/i;

/** `jobsHandoffContext`, or `<publisher>.<name>/jobsHandoffContext` when the extension id is known (the form VS Code's tool validator calls clean). */
export function handoffToolRefs(toolPrefix?: string): string[] {
  return HANDOFF_TOOL_NAMES.map((n) => (toolPrefix ? `${toolPrefix}/${n}` : n));
}

const bare = (item: string): string => item.replace(/^['"]|['"]$/g, '').trim().split('/').pop() ?? '';

/** The agent file with the handoff tools and the instruction line added, or `text` itself when it has no `tools:` line. */
export function augmentAgent(text: string, toolPrefix?: string): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return text;
  const close = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
  if (close < 0) return text;
  const at = lines.findIndex((l, i) => i > 0 && i < close && TOOLS_LINE.test(l));
  if (at < 0) return text;

  const refs = handoffToolRefs(toolPrefix);
  const m = TOOLS_LINE.exec(lines[at]!)!;
  const indent = m[1]!;
  const rest = m[2]!.trim();
  const quote = (s: string) => `'${s}'`;
  const out = [...lines];
  const have = new Set<string>();

  // A flow list starts on the `tools:` line, or on the line after it (`tools:` alone, then `[ ... ]`), and may run over several lines.
  const flowAt = rest.startsWith('[') ? at : rest === '' && lines[at + 1]?.trim().startsWith('[') ? at + 1 : -1;
  if (flowAt >= 0) {
    let end = flowAt;
    while (end < close && !lines[end]!.includes(']')) end++;
    if (end >= close) return text; // not a list we understand: leave the file alone
    const body = lines.slice(flowAt, end + 1).join(' ');
    for (const item of (/\[([\s\S]*)\]/.exec(body)?.[1] ?? '').split(',')) if (item.trim()) have.add(bare(item));
    const add = refs.filter((r, i) => !have.has(HANDOFF_TOOL_NAMES[i]!));
    if (add.length > 0) {
      const closing = lines[end]!;
      const pos = closing.lastIndexOf(']');
      const before = closing.slice(0, pos).replace(/\s+$/, '');
      const empty = /\[\s*$/.test(before) || (end === at && /\[$/.test(before));
      out[end] = `${before}${empty ? '' : ', '}${add.map(quote).join(', ')}${closing.slice(pos)}`;
    }
  } else if (rest === '' || rest.startsWith('#')) {
    // A block list: `tools:` then `- item` lines.
    let last = at;
    let itemIndent = `${indent}  `;
    for (let i = at + 1; i < close; i++) {
      const b = /^(\s*)-\s+(.*)$/.exec(lines[i]!);
      if (!b) break;
      itemIndent = b[1]!;
      have.add(bare(b[2]!));
      last = i;
    }
    const add = refs.filter((r, i) => !have.has(HANDOFF_TOOL_NAMES[i]!));
    out.splice(last + 1, 0, ...add.map((r) => `${itemIndent}- ${quote(r)}`));
  } else {
    // One string: `tools: search, edit`.
    const items = rest.split(',').map((s) => s.trim()).filter(Boolean);
    for (const item of items) have.add(bare(item));
    const add = refs.filter((r, i) => !have.has(HANDOFF_TOOL_NAMES[i]!));
    out[at] = `${indent}tools: [${[...items.map((s) => (/^['"]/.test(s) ? s : quote(s))), ...add.map(quote)].join(', ')}]`;
  }

  const body = out.join(eol).replace(/(\r?\n)*$/, '');
  return `${body}${eol}${eol}${MIRROR_MARK}${eol}${HANDOFF_LINE}${eol}`;
}
