// The biggest single wait of a slow start-up can be another extension's `workspaceContains` file search timing out on a very large
// workspace (measured on 2026-11-19: 9.4 s of a 17 s start, `ms-python` searching for **/pylock.*.toml). J.O.B.S cannot fix that, but the Health
// report can name it. Pure and `vscode`-free: the host reads the extension host log and passes its text.

export interface WorkspaceTimeout {
  /** The log line's own time stamp, when it has one. */
  at?: string;
  /** What the search was looking for (a glob such as `**\/pylock.*.toml`). */
  pattern: string;
  /** The extension named on the line (`publisher.name`), when the line names one. */
  extension?: string;
}

const TIMED_OUT = /Timed out while searching for\s+(.+)/i;

/** Every "Timed out while searching for ..." line of an extension host log, in order. */
export function workspaceContainsTimeouts(log: string): WorkspaceTimeout[] {
  const found: WorkspaceTimeout[] = [];
  for (const line of log.split(/\r?\n/)) {
    const m = TIMED_OUT.exec(line);
    if (!m) continue;
    // The line ends with the activation event in parentheses (`**/x.toml (workspaceContains)`): the pattern is what comes before it.
    const pattern = (m[1] ?? '').trim().replace(/\s*\(workspaceContains\)\s*\.?$/i, '').trim().replace(/^['"`]+|['"`.]+$/g, '');
    if (!pattern) continue;
    const at = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)/.exec(line)?.[1];
    // An extension is named only when the line carries it in brackets (`[ms-python.python]`); nothing is guessed.
    const extension = /\[([a-z][\w-]*\.[\w.-]*[a-z\d])\]/i.exec(line.slice(0, m.index))?.[1];
    found.push({ ...(at ? { at } : {}), pattern, ...(extension ? { extension } : {}) });
  }
  return found;
}

/** The Health report's section: empty when the log shows no such timeout (nothing is added to a report that has nothing to say). */
export function workspaceTimeoutSection(found: readonly WorkspaceTimeout[]): string {
  if (found.length === 0) return '';
  const names = [...new Set(found.map((f) => `\`${f.pattern}\`${f.extension ? ` (${f.extension})` : ''}`))];
  const times = found.length === 1 ? 'once' : `${found.length} times`;
  return [
    '',
    '## A start-up wait that is not J.O.B.S',
    '',
    `VS Code's extension host log shows an extension's \`workspaceContains\` search timing out ${times}: ${names.join(', ')}. J.O.B.S activates after every extension that starts eagerly, so a search that runs into its time limit on a very large workspace delays J.O.B.S too.`,
    '',
    'J.O.B.S cannot fix this. Open a narrower folder, or exclude the big folders (build output, dependencies, data) with `files.exclude` and `search.exclude`.',
    '',
  ].join('\n');
}
