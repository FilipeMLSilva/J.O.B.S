// J.O.B.S allows `git` only in exact argv shapes (live/allowList.ts, devagent/pipeline/gitOps.ts). This file is the
// shared front door to both: it sees through the ways a command can hide its real subcommand. `git -c k=v <cmd>` and
// `git -C <dir> <cmd>` run <cmd> with a config or a directory the shape check never saw (`-c core.hooksPath=...` turns
// hooks off), and `a && b`, `a; b`, `a | b` run a second command behind an allowed first one. Pure; no `vscode`.

/** Global options that come before the subcommand. `takesValue` ones read the next token when written without `=`. */
const GLOBAL_OPTIONS: { name: string; takesValue: boolean }[] = [
  { name: '-c', takesValue: true },
  { name: '-C', takesValue: true },
  { name: '--git-dir', takesValue: true },
  { name: '--work-tree', takesValue: true },
  { name: '--namespace', takesValue: true },
  { name: '--config-env', takesValue: true },
  { name: '--super-prefix', takesValue: true },
  { name: '--exec-path', takesValue: false },
  { name: '--bare', takesValue: false },
  { name: '--no-pager', takesValue: false },
  { name: '--paginate', takesValue: false },
  { name: '-p', takesValue: false },
  { name: '-P', takesValue: false },
  { name: '--no-replace-objects', takesValue: false },
  { name: '--literal-pathspecs', takesValue: false },
  { name: '--no-optional-locks', takesValue: false },
];

export interface GitInvocation {
  /** Global options found before the subcommand, as written (`-c core.hooksPath=x`, `-C ..`). */
  globals: string[];
  /** The subcommand and its arguments. Empty when the command was `git` alone or only options. */
  args: string[];
}

function globalOptionAt(token: string): { name: string; takesValue: boolean; attached: boolean } | undefined {
  for (const o of GLOBAL_OPTIONS) {
    if (token === o.name) return { ...o, attached: false };
    if (!o.takesValue) continue;
    // `--git-dir=x`, and the short forms `-ck=v` / `-C../dir` git also accepts.
    if (o.name.startsWith('--') && token.startsWith(`${o.name}=`)) return { ...o, attached: true };
    if (o.name.length === 2 && token.startsWith(o.name) && token.length > 2) return { ...o, attached: true };
  }
  return undefined;
}

/** Splits `git <globals> <subcommand> <rest>` argv (without the leading `git`). */
export function splitGitGlobals(args: string[]): GitInvocation {
  const globals: string[] = [];
  let i = 0;
  while (i < args.length) {
    const token = args[i]!;
    if (!token.startsWith('-')) break;
    const known = globalOptionAt(token);
    if (!known) break; // a flag with no subcommand, such as `--version`: the shape check refuses it
    if (known.takesValue && !known.attached) {
      globals.push(`${token} ${args[i + 1] ?? ''}`.trim());
      i += 2;
    } else {
      globals.push(token);
      i += 1;
    }
  }
  return { globals, args: args.slice(i) };
}

/** Why argv with global options is refused, or `undefined` when there are none. */
export function gitGlobalOptionRefusal(args: string[]): string | undefined {
  const { globals } = splitGitGlobals(args);
  if (globals.length === 0) return undefined;
  return `'git ${globals.join(' ')} ...' is not on the allow-list: git global options (-c, -C, --git-dir, --work-tree and the rest) change the config or the directory a command runs with, so J.O.B.S allows none of them`;
}

/** Shell-style split of one command line into tokens; quotes group, a backslash escapes outside single quotes. */
function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let has = false;
  let quote: string | undefined;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else if (ch === '\\' && quote === '"' && i + 1 < segment.length) cur += segment[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < segment.length) {
      cur += segment[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has || cur) tokens.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (has || cur) tokens.push(cur);
  return tokens;
}

function matchParen(line: string, open: number): number {
  let depth = 0;
  for (let i = open; i < line.length; i++) {
    if (line[i] === '(') depth++;
    else if (line[i] === ')' && --depth === 0) return i;
  }
  return line.length;
}

/** Splits a command line at `&&`, `||`, `;`, `|`, `&` and newlines (outside quotes), and pulls the body out of
 * `$(...)`, backticks and `( ... )` groups as further segments, because those run too. */
export function splitCompound(line: string): string[] {
  const out: string[] = [];
  const push = (s: string): void => {
    const t = s.trim();
    if (t) out.push(t);
  };
  let cur = '';
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = undefined;
      else if (ch === '\\' && quote === '"' && i + 1 < line.length) cur += line[++i];
      else if (quote === '"' && ch === '$' && line[i + 1] === '(') {
        // Command substitution still runs inside double quotes.
        const end = matchParen(line, i + 1);
        for (const inner of splitCompound(line.slice(i + 2, end))) push(inner);
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === '\\' && i + 1 < line.length) {
      cur += ch + line[++i];
    } else if (ch === '$' && line[i + 1] === '(') {
      const end = matchParen(line, i + 1);
      for (const inner of splitCompound(line.slice(i + 2, end))) push(inner);
      cur += ' ';
      i = end;
    } else if (ch === '`') {
      const end = line.indexOf('`', i + 1);
      const stop = end < 0 ? line.length : end;
      for (const inner of splitCompound(line.slice(i + 1, stop))) push(inner);
      cur += ' ';
      i = stop;
    } else if ('(){};|&\n\r'.includes(ch)) {
      push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  push(cur);
  return out;
}

const WRAPPERS = new Set(['env', 'sudo', 'command', 'exec', 'time', 'nohup', 'xargs', 'nice']);

/** Every command inside a command line, in order. A `git` one has its global options split off. Leading `VAR=value`
 * assignments and wrappers that only run another command (`env`, `sudo`, `command`, `exec`, `time`, `nohup`, `xargs`)
 * are looked through. */
export function gitInvocations(line: string): { segment: string; git: GitInvocation | undefined }[] {
  return splitCompound(line).map((segment) => {
    let tokens = tokenize(segment);
    for (;;) {
      while (tokens[0] !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) tokens = tokens.slice(1);
      if (tokens[0] !== undefined && WRAPPERS.has(tokens[0])) {
        tokens = tokens.slice(1);
        while (tokens[0] !== undefined && tokens[0].startsWith('-')) tokens = tokens.slice(1);
        continue;
      }
      break;
    }
    const command = tokens[0]?.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
    return { segment, git: command === 'git' ? splitGitGlobals(tokens.slice(1)) : undefined };
  });
}

/**
 * Why a model-proposed command line is refused, or `undefined` when every part of it is an allowed `git` command.
 * `argvRefusal` is the exact-shape check of the place the line would run (`refusalFor('git', ...)` or `pipelineGitRefusal`).
 * Global options are refused outright, and a compound line is allowed only when each part is.
 */
export function gitCommandLineRefusal(line: string, argvRefusal: (args: string[]) => string | undefined): string | undefined {
  const parts = gitInvocations(line);
  if (parts.length === 0) return 'an empty command is not a git command';
  for (const p of parts) {
    if (!p.git) return `'${p.segment.slice(0, 60)}' is not a git command, and a compound command is allowed only when every part is`;
    if (p.git.globals.length > 0) {
      return `'git ${p.git.globals.join(' ')} ...' is not on the allow-list: git global options (-c, -C, --git-dir, --work-tree and the rest) change the config or the directory a command runs with, so J.O.B.S allows none of them`;
    }
    const refusal = argvRefusal(p.git.args);
    if (refusal) return refusal;
  }
  return undefined;
}
