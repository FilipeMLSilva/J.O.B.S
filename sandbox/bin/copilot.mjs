#!/usr/bin/env node
// Stand-in for the GitHub Copilot CLI. It accepts only the flags real CLIs are known to take, answers from the
// scenario's model.jsonl, and journals every call. Condition replicated: J9 (a 95 KB answer stream: `bulk`),
// J12 (an empty `--available-tools=` does not remove tools: journalled as a finding), J13 (`{"empty": N}`: exit 0
// with no stdout for the first N calls), J16 (a text-only call must carry `--available-tools=none_such_tool`).
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { readStdin, record, sha } from '../lib/journal.mjs';

const argv = process.argv.slice(2);
const BOOLEAN = new Set(['-s', '--silent', '--no-ask-user', '--disable-builtin-mcps']);
const VALUED = new Set(['--model', '--prompt', '--output-format', '--add-dir']);
const EQ_LIST = new Set(['--allow-tool', '--deny-tool', '--available-tools']);

const flags = {};
let unknown;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const eq = a.indexOf('=');
  const name = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
  if (BOOLEAN.has(name)) flags[name] = true;
  else if (EQ_LIST.has(name)) {
    if (eq < 0) unknown = `${a} (list options must be written --flag=value)`;
    else flags[name] = a.slice(eq + 1);
  } else if (VALUED.has(name)) flags[name] = eq > 0 ? a.slice(eq + 1) : argv[++i];
  else if (a.startsWith('-')) unknown = a;
  if (unknown) break;
}

const stdin = readStdin();
const marker = process.env.JOBS_SANDBOX_TICKET_MARKER;
const base = {
  who: 'copilot',
  argv,
  stdinLen: stdin.length,
  stdinSha: sha(stdin),
  carriesTicket: marker ? stdin.includes(marker) || (flags['--prompt'] ?? '').includes(marker) : undefined,
  // Which model this call asked for. A call with no `--model` leaves it to the CLI's default (null).
  model: flags['--model'] ?? null,
};

if (unknown) {
  record({ ...base, exit: 2, unknownFlag: unknown });
  process.stderr.write(`error: unknown option '${unknown}'\n`);
  process.exit(2);
}
// JOBS_SANDBOX_MODELS_UNAVAILABLE=claude-haiku-5.5,claude-sonnet-5.5 lists models this account cannot use. A call that asks for one
// fails the way the Copilot CLI is assumed to (exit 1, "model '<id>' is not available"); the assumed wording is the one thing the
// first field run has to confirm (extension/src/models/roles.ts isModelUnavailableError).
// `name@N` is unavailable from the Nth call of the scenario on (a model that works at first and is then withdrawn).
const unavailable = (process.env.JOBS_SANDBOX_MODELS_UNAVAILABLE ?? '').split(',').map((m) => m.trim().toLowerCase()).filter(Boolean);
const overallCall = (() => {
  const f = process.env.JOBS_SANDBOX_STATE ? path.join(process.env.JOBS_SANDBOX_STATE, 'copilot-used.json') : undefined;
  try {
    return (f && fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')).calls ?? 0) : 0) + 1;
  } catch {
    return 1;
  }
})();
const modelGone = (model) => unavailable.some((u) => {
  const [name, after] = u.split('@');
  return name === model.toLowerCase() && (after === undefined || overallCall > Number(after));
});
if (flags['--model'] && modelGone(String(flags['--model']))) {
  const sf = process.env.JOBS_SANDBOX_STATE ? path.join(process.env.JOBS_SANDBOX_STATE, 'copilot-used.json') : undefined;
  if (sf) {
    // A refused call still counts as a call, so `name@N` counts every call the scenario made.
    const prev = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, 'utf8')) : {};
    fs.mkdirSync(path.dirname(sf), { recursive: true });
    fs.writeFileSync(sf, JSON.stringify({ ...prev, calls: overallCall }));
  }
  record({ ...base, exit: 1, modelUnavailable: true, callNo: overallCall });
  process.stderr.write(`error: model '${flags['--model']}' is not available\n`);
  process.exit(1);
}
if (Object.prototype.hasOwnProperty.call(flags, '--available-tools') && flags['--available-tools'] === '') {
  base.finding = 'empty --available-tools= does not remove tools (J12)';
}

// J16: every call J.O.B.S makes is text-only (no tool is wanted), so each must carry the one flag that really
// removes tools. Without it the model ran `bash` in 3 of 8 field calls. A call that explicitly allows tools is exempt.
// J6: the one exception is a checker, which reads the checkout: its tool list is made only of view, grep and glob
// (no shell, no edit), it has no `--allow-tool`, and the checkout is given through `--add-dir`.
const tools = flags['--available-tools'];
const readOnlyChecker = typeof tools === 'string' && tools !== '' && tools.split(',').every((t) => ['view', 'grep', 'glob'].includes(t));
if (readOnlyChecker && '--allow-tool' in flags) {
  base.finding = 'J6: a checker call was given --allow-tool';
} else if (readOnlyChecker && !flags['--add-dir']) {
  base.finding = 'J6: a checker call without --add-dir (the checkout is not readable)';
} else if (!base.finding && !readOnlyChecker && !('--allow-tool' in flags) && tools !== 'none_such_tool') {
  base.finding = 'J16: text-only call without --available-tools=none_such_tool';
}
const prompt = flags['--prompt'] ?? stdin;
if (process.env.JOBS_SANDBOX_DEBUG_PROMPTS === '1') base.promptHead = prompt.slice(0, 160);
if (process.env.JOBS_SANDBOX_DUMP_PROMPTS) {
  fs.mkdirSync(process.env.JOBS_SANDBOX_DUMP_PROMPTS, { recursive: true });
  fs.writeFileSync(path.join(process.env.JOBS_SANDBOX_DUMP_PROMPTS, `prompt-${Date.now()}-${process.pid}.txt`), prompt);
}
const modelFile = process.env.JOBS_SANDBOX_MODEL;
let entries = [];
if (modelFile && fs.existsSync(modelFile)) {
  entries = fs
    .readFileSync(modelFile, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith('//'))
    .map((l) => JSON.parse(l));
}
const stateFile = process.env.JOBS_SANDBOX_STATE ? path.join(process.env.JOBS_SANDBOX_STATE, 'copilot-used.json') : undefined;
const used = stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};

// J13: an entry `{"empty": N}` with no `match` swallows the first N calls overall (exit 0, no stdout).
const callsSoFar = used.calls ?? 0;
used.calls = callsSoFar + 1;
const persist = () => {
  if (!stateFile) return;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify(used));
};
const emptyEntry = entries.find((e) => typeof e.empty === 'number' && e.match === undefined);
if (emptyEntry && callsSoFar < emptyEntry.empty) {
  persist();
  record({ ...base, exit: 0, empty: true, callNo: callsSoFar + 1 });
  process.exit(0);
}
entries = entries.filter((e) => e !== emptyEntry);

let index = -1;
for (let i = 0; i < entries.length; i++) {
  if (entries[i].once && used[i]) continue;
  if (new RegExp(entries[i].match, 'is').test(prompt)) {
    index = i;
    break;
  }
}
if (index < 0) {
  record({ ...base, exit: 1, promptHead: prompt.slice(0, 160), finding: [base.finding, 'unscripted prompt: no model.jsonl entry matched'].filter(Boolean).join('; '), });
  process.stderr.write('sandbox copilot: no scripted answer matched this prompt\n');
  process.exit(1);
}
const entry = entries[index];
used[index] = (used[index] ?? 0) + 1;
persist();
// A matched entry with its own `empty: N` is empty for its first N matches (J13, per stage).
if (typeof entry.empty === 'number' && used[index] <= entry.empty) {
  record({ ...base, exit: 0, empty: true, matched: index });
  process.exit(0);
}

// testing-structure z01: an entry with `"hang": true` never answers and never exits (a stuck model call), so the runner's hard
// per-scenario time limit has something real to kill. The CLI's own limit is minutes; the scenario's `timeoutSec` is seconds.
if (entry.hang) {
  record({ ...base, event: 'hang', injected: 'hang', matched: index });
  setInterval(() => {}, 1 << 30);
  await new Promise(() => {});
}

// k01: an entry with `"delayMs": N` answers after N ms, so a run stays inside its model call long enough for a second process to
// try the same ticket (the cross-process ticket lock). Nothing else about the entry changes.
if (typeof entry.delayMs === 'number' && entry.delayMs > 0) {
  record({ ...base, event: 'delay', injected: 'delay', matched: index, delayMs: entry.delayMs });
  await new Promise((r) => setTimeout(r, entry.delayMs));
}

// the design notes r03: an entry with `"killSidecar": true` kills the sidecar of the CLI that is waiting for this very answer, the first
// time it matches (a crash in the middle of a request). Only THIS run's sidecar: the process tree is walked upward from here to the
// first ancestor that has a jobs-core child, so another scenario running beside this one is never touched.
if (entry.killSidecar && used[index] === 1) {
  const killed = killOwnSidecar();
  record({ ...base, event: 'sidecar-killed', injected: 'sidecar-crash', killed });
}

// `edits`: a local writer session changes the repo in this process's cwd.
const applied = [];
for (const e of entry.edits ?? []) {
  const target = path.resolve(process.cwd(), e.path);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, e.content);
  applied.push(e.path);
}

let answer = typeof entry.answer === 'string' ? entry.answer : JSON.stringify(entry.answer);
if (entry.bulk) {
  const filler = 'Thinking about the repository layout and the ticket text before answering. ';
  answer = filler.repeat(Math.ceil(entry.bulk / filler.length)).slice(0, entry.bulk) + '\n' + answer;
}
record({ ...base, exit: 0, matched: index, answerLen: answer.length, applied: applied.length ? applied : undefined });
process.stdout.write(answer + '\n');

function killOwnSidecar() {
  const table = new Map();
  try {
    const raw = process.platform === 'win32'
      ? execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }'], { encoding: 'utf8', windowsHide: true })
      : execFileSync('ps', ['-A', '-o', 'pid=,ppid=,comm='], { encoding: 'utf8' });
    for (const line of raw.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
      if (m) table.set(Number(m[1]), { ppid: Number(m[2]), name: m[3] });
    }
  } catch {
    return false;
  }
  const isCore = (n) => /(^|[\/])jobs-core(\.exe)?$/i.test(n);
  let pid = process.ppid;
  for (let hops = 0; pid && hops < 8; hops++) {
    const child = [...table.entries()].find(([, v]) => v.ppid === pid && isCore(v.name));
    if (child) {
      try {
        process.kill(child[0], 'SIGKILL');
        return true;
      } catch {
        return false;
      }
    }
    pid = table.get(pid)?.ppid;
  }
  return false;
}
