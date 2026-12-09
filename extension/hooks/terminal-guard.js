// J.O.B.S terminal guard: a Copilot Chat PreToolUse hook (rule `terminal-guard-hook`, 2.5.0 B7b). Plain Node, no dependency, no VS Code API.
//
// VS Code (1.147) runs this file before every tool call. For a terminal tool it reads the command and answers with a permission decision:
//   deny  : `aws` other than a read verb (list, describe, get), a ServiceNow CLI, `gh pr merge`, `gh pr review --approve`, a `gh api` call that merges
//           or approves, and `git push`. (J.O.B.S pushes through its own door, never through the terminal.)
//   ask   : the same cases when the person switched the rule to Warn (jobs.rules.warn): VS Code then asks them instead of refusing.
//   (nothing) for everything else: an allow.
// The hook is consulted BEFORE Allow all (chat.permissions.default = autoApprove): a deny ends the call, an ask forces a confirmation.
// Evidence: VS Code 1.147 workbench.desktop.main.js lines 3786-3795 and extensions/copilot/dist/extension.js `executePreToolUseHook`.
//
// IMPORTANT: a hook that ERRORS is a DENY of the tool call in VS Code, so this file never throws and never exits non-zero: on anything it does not
// understand it writes nothing (an allow). The decision function is exported for the unit tests (extension/src/terminalGuard/decide.test.ts).
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const TERMINAL_TOOLS = ['bash', 'powershell', 'local_shell', 'runInTerminal', 'run_in_terminal', 'Bash'];
const SERVICENOW = new Set(['snc', 'now-cli', 'servicenow', 'sncli', 'snow', 'sn']);
const SHELL_C = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish']);
const PS = new Set(['powershell', 'pwsh']);
const WRAPPERS = new Set(['env', 'sudo', 'time', 'nohup', 'command', 'exec', 'call', 'nice', 'builtin', 'xargs', 'start']);
const AWS_READ = /^(list|describe|get)(-|$)/;
const MAX_DEPTH = 6;

/** Words of one command segment: quotes removed, a backslash escape honoured inside double quotes only (so a Windows path keeps its backslashes). */
function words(seg) {
  const out = [];
  let cur = '';
  let has = false;
  let q = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (q) {
      if (c === q) q = '';
      else if (q === '"' && c === '\\' && (seg[i + 1] === '"' || seg[i + 1] === '$' || seg[i + 1] === '`')) cur += seg[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      has = true;
    } else if (/\s/.test(c)) {
      if (has || cur) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has || cur) out.push(cur);
  return out;
}

/** Splits at an unquoted `&&`, `||`, `;`, `|`, `&` or a newline. */
function segments(text) {
  const out = [];
  let cur = '';
  let q = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === q) q = '';
      else if (q === '"' && c === '\\') {
        cur += c + (text[i + 1] ?? '');
        i++;
        continue;
      }
      cur += c;
    } else if (c === '"' || c === "'") {
      q = c;
      cur += c;
    } else if (c === ';' || c === '|' || c === '&' || c === '\n' || c === '\r') {
      out.push(cur);
      cur = '';
      if ((c === '&' || c === '|') && text[i + 1] === c) i++;
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Commands inside `$( ... )`, backticks and `<( ... )`, so a nested command is judged too (quotes are not honoured here: over-reading only denies more). */
function nested(text) {
  const out = [];
  for (const m of text.matchAll(/\$\(([^()]*)\)/g)) out.push(m[1]);
  for (const m of text.matchAll(/`([^`]*)`/g)) out.push(m[1]);
  return out;
}

const programOf = (w) => w.replace(/^.*[\\/]/, '').replace(/\.(cmd|exe|bat|ps1)$/i, '').toLowerCase();

/** The positional words of an `aws` call, skipping the global options (those that take a value are listed). */
const AWS_VALUE_OPTS = new Set(['--profile', '--region', '--output', '--query', '--endpoint-url', '--ca-bundle', '--cli-read-timeout', '--cli-connect-timeout', '--color', '--cli-input-json', '--cli-input-yaml', '--cli-binary-format']);
function awsPositionals(args) {
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      if (!a.includes('=') && AWS_VALUE_OPTS.has(a)) i++;
    } else pos.push(a);
  }
  return pos;
}

function awsRefusal(args) {
  const pos = awsPositionals(args);
  if (pos.length === 0) return undefined; // aws --version, aws help
  const [service, op, ...more] = pos;
  if (service === 'help') return undefined;
  if (service === 'configure') {
    if (op === 'list' || op === 'list-profiles') return undefined;
    return 'aws configure changes the AWS setup';
  }
  if (service === 's3' && op === 'ls') return undefined;
  // B7b ruling 6: signing in writes no AWS resource (it opens the browser sign-in and caches a token). Only this exact verb: `aws sso logout`, `aws configure sso` and the sso-admin API are not it.
  if (service === 'sso' && op === 'login' && more.length === 0) return undefined;
  if (op === undefined) return undefined; // `aws s3`: prints help
  if (op === 'help') return undefined;
  void more;
  if (AWS_READ.test(op)) return undefined;
  return `aws ${service} ${op} is not a read (list, describe, get)`;
}

const GH_VALUE_OPTS = new Set(['-R', '--repo', '--hostname']);
function ghRefusal(args, text) {
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      if (!a.includes('=') && GH_VALUE_OPTS.has(a)) i++;
    } else pos.push(a);
  }
  const [group, verb] = pos;
  if (group === 'pr' && verb === 'merge') return 'gh pr merge merges a pull request';
  if (group === 'pr' && verb === 'review' && args.some((a) => a === '--approve' || a === '-a' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(a))) return 'gh pr review --approve approves a pull request';
  if (group === 'api') {
    let method = '';
    let body = false;
    let input = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '-X' || a === '--method') method = String(args[++i] ?? '').toUpperCase();
      else if (a.startsWith('--method=')) method = a.slice(9).toUpperCase();
      else if (/^-X./.test(a)) method = a.slice(2).toUpperCase();
      else if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field') body = true;
      else if (a === '--input') input = true;
    }
    const effective = method || (body || input ? 'POST' : 'GET');
    const merges = /pulls\/[^\s/]+\/merge\b/i.test(text) || /\b(mergePullRequest|enablePullRequestAutoMerge|mergeBranch)\b/.test(text);
    const reviews = /pulls\/[^\s/]+\/reviews/i.test(text) || /\b(addPullRequestReview|submitPullRequestReview)\b/.test(text);
    if (merges && (effective !== 'GET' || /\bmutation\b/i.test(text))) return 'this gh api call merges a pull request';
    if (reviews && /\bAPPROVE\b/i.test(text)) return 'this gh api call approves a pull request';
    if (/pulls\/[^\s/]+\/reviews/i.test(text) && effective !== 'GET' && input) return 'this gh api call posts a review from a file the guard cannot read, so it may approve';
  }
  return undefined;
}

const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);
function gitRefusal(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('-')) {
      if (!a.includes('=') && GIT_VALUE_OPTS.has(a)) i++;
      continue;
    }
    return a === 'push' ? 'git push sends code to the remote' : undefined;
  }
  return undefined;
}

/** The refusal of one segment ('' words: nothing), or undefined. */
function segmentRefusal(seg, depth) {
  if (depth > MAX_DEPTH) return 'it is nested too deeply for the guard to read';
  let w = words(seg);
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1);
    if (w.length && (w[0] === '&' || w[0] === '.') && w.length > 1) {
      w = w.slice(1);
      continue;
    }
    if (w.length && WRAPPERS.has(programOf(w[0]))) {
      w = w.slice(1);
      while (w.length && (w[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(1);
      continue;
    }
    break;
  }
  if (!w.length) return undefined;
  const first = w[0];
  const prog = programOf(first);
  const args = w.slice(1);
  if (/^\$[({]?\w/.test(first) || first.startsWith('`')) return `it starts with ${first.slice(0, 20)}, a program the guard cannot see`;
  if (prog === 'cmd') {
    const c = args.findIndex((a) => /^\/[ck]$/i.test(a));
    if (c >= 0) return inner(args.slice(c + 1).join(' '), depth + 1);
    return undefined;
  }
  if (PS.has(prog)) {
    if (args.some((a) => /^-e(nc|ncodedcommand)?$/i.test(a))) return 'it runs an encoded PowerShell command the guard cannot read';
    const c = args.findIndex((a) => /^-c(ommand)?$/i.test(a));
    if (c >= 0) return inner(args.slice(c + 1).join(' '), depth + 1);
    return undefined;
  }
  if (SHELL_C.has(prog)) {
    const c = args.indexOf('-c');
    if (c >= 0) return inner(args.slice(c + 1).join(' '), depth + 1);
    return undefined;
  }
  const text = seg;
  if (prog === 'aws') {
    const r = awsRefusal(args);
    return r && `${r}. J.O.B.S only lets an agent read AWS from a terminal`;
  }
  if (SERVICENOW.has(prog)) return `${prog} is a ServiceNow command-line tool. ServiceNow changes go through the J.O.B.S ITSM tools, which check them first`;
  if (prog === 'gh') {
    const r = ghRefusal(args, text);
    return r && `${r}. Merging and approving are yours to do, not an agent's`;
  }
  if (prog === 'git') {
    const r = gitRefusal(args);
    return r && `${r}. J.O.B.S pushes for you after its checks (the jobsPushChatJob tool), never through the terminal`;
  }
  return undefined;
}

function inner(text, depth) {
  const t = String(text);
  for (const n of nested(t)) {
    const r = inner(n, depth + 1);
    if (r) return r;
  }
  for (const seg of segments(t)) {
    const r = segmentRefusal(seg, depth);
    if (r) return r;
  }
  return undefined;
}

/** The decision for one terminal command. mode 'warn' turns every deny into an ask. */
function decide(command, mode) {
  let refusal;
  try {
    refusal = inner(String(command ?? ''), 0);
  } catch {
    return { decision: 'allow' };
  }
  if (!refusal) return { decision: 'allow' };
  const reason = `J.O.B.S terminal guard: ${refusal}.`.replace(/[^\x20-\x7e]/g, '?');
  return { decision: mode === 'warn' ? 'ask' : 'deny', reason };
}

function record(decision) {
  if (process.env.JOBS_TERMINAL_GUARD_STATE === 'off') return;
  try {
    const file = path.join(__dirname, 'fired.json');
    let n = 0;
    try {
      n = JSON.parse(fs.readFileSync(file, 'utf8')).count || 0;
    } catch {
      // first call
    }
    fs.writeFileSync(file, JSON.stringify({ count: n + 1, lastAt: new Date().toISOString(), lastDecision: decision }));
  } catch {
    // the record is a convenience for the setup probe; never a reason to fail
  }
}

function main() {
  let raw = '';
  try {
    raw = fs.readFileSync(0, 'utf8');
  } catch {
    return;
  }
  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    return;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const toolInput = input.tool_input;
  const command = toolInput && typeof toolInput === 'object' ? toolInput.command : undefined;
  if (input.jobs_probe === true) {
    // The setup probe: answers for a command without being a terminal call, and does not count as a real call.
    const d = decide(typeof input.command === 'string' ? input.command : '', process.env.JOBS_TERMINAL_GUARD_MODE === 'warn' ? 'warn' : 'enforce');
    process.stdout.write(JSON.stringify({ probe: true, decision: d.decision }));
    return;
  }
  record('seen');
  if (!TERMINAL_TOOLS.includes(String(input.tool_name)) || typeof command !== 'string') return;
  const d = decide(command, process.env.JOBS_TERMINAL_GUARD_MODE === 'warn' ? 'warn' : 'enforce');
  if (d.decision === 'allow') return;
  record(d.decision);
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: d.decision, permissionDecisionReason: d.reason } }));
}

module.exports = { decide, TERMINAL_TOOLS };

if (require.main === module) {
  try {
    main();
  } catch {
    // never fail: a failing hook denies every tool call
  }
  process.exitCode = 0;
}
