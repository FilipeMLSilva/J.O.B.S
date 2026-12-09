// What a check command reaches, read before it runs, FAILING CLOSED.
// 's check only followed `npm run`/`yarn x` inside package.json and let everything else run: a script body of `./scripts/release.sh`,
// `node tools/release.js`, `make release`, `git -C . push`, `npx eas-cli build`, `./gradlew assembleRelease`, `expo publish`, shorthands (`npm test`,
// `pnpm build`), an env prefix (`CI=1 yarn build`), `yarn workspace`, `pnpm -r` and `--prefix` all ran. Now the inspector follows each of them, and
// refuses what it cannot read: an unreadable package.json, an unknown or unresolvable script, a missing file, a Makefile target that is not there,
// a workspace that cannot be listed, an `npx` of a package that is not installed (it would download and run it).
// It is a TEXTUAL check of what the repository's scripts say, not a sandbox. Reads are synchronous and bounded (depth, steps, file size). No `vscode` import.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve as resolvePath, sep } from 'node:path';

const RUNNERS = /^(npm|pnpm|yarn|bun)$/;
/** What a check must never do, in a script it runs (directly or through another script or file). Textual, on every command line. */
export interface UnsafeRule {
  re: RegExp;
  what: string;
}
const UNSAFE: readonly UnsafeRule[] = [
  // `git -C dir push`, `git -c k=v push`, `git --git-dir=x push`: anything between `git` and the verb that is not a separator.
  { re: /\bgit\b[^;&|\n]*?\b(stash|push|commit|reset|checkout|switch|tag|rebase|merge|clean|restore|pull|cherry-pick|revert|am|apply|add|rm|mv|update-ref|gc|prune)\b/i, what: 'changes git (stash, commit, push, reset...)' },
  { re: /\b(npm|yarn|pnpm|bun)\b[^;&|\n]*?\b(version|publish)\b/i, what: 'bumps a version or publishes' },
  { re: /\b(fastlane|pod\s+trunk\s+push|twine\s+upload|cargo\s+publish|docker\s+push|gh\s+release)\b/i, what: 'runs fastlane or publishes' },
  { re: /\b(semantic-release|standard-version|release-it|changeset\s+(publish|version)|lerna\s+(publish|version))\b/i, what: 'makes a release' },
  { re: /\beas(-cli)?\s+(build|submit|update)\b/i, what: 'starts an app build or submission' },
  { re: /\bexpo\s+(publish|build|export|prebuild|eject)\b/i, what: 'starts an app build or publish' },
  { re: /\bxcodebuild\b[^;&|\n]*\barchive\b/i, what: 'archives an app build' },
];
/** Gradle tasks a check may run; anything else (assembleRelease, publish, bundle...) is refused. */
const SAFE_GRADLE = /^(test\w*|connected\w*AndroidTest|check|lint\w*|compile\w*|detekt|ktlint\w*|assemble\w*Debug|\w*UnitTest|integrationTest|functionalTest|e2eTest|\w*IntegrationTest)$/i;
/** A name that reads like these is never a test task, whatever it ends with (`deployToTest`, `flywayCleanTest`). */
const UNSAFE_GRADLE = /deploy|publish|upload|release|flyway|liquibase|migrat|clean|push|drop|seed/i;
/** Gradle options whose next word is a value, not a task (`--tests 'com.x.FooTest'`, `-x lint`). */
const GRADLE_VALUE_OPTS = new Set(['--tests', '-x', '--exclude-task']);
/** `python -m <module>` runs an installed module, not a file: these are test and lint tools; any other module cannot be read, so it is refused. */
const SAFE_PY_MODULES = new Set(['pytest', 'unittest', 'mypy', 'flake8', 'ruff', 'pylint', 'coverage', 'tox', 'nose2', 'doctest', 'py_compile', 'compileall', 'pyright', 'json.tool']);
/** Python's own options that take the next word as their value (it is not the script or the module). */
const PY_VALUE_OPTS: ReadonlySet<string> = new Set(['-X', '-W', '--check-hash-based-pycs']);
/** Package-manager commands that are not scripts (any other bare word is a script name, and an unknown one is refused). */
const PM_BUILTINS = new Set(['install', 'i', 'ci', 'add', 'remove', 'rm', 'uninstall', 'upgrade', 'up', 'update', 'why', 'list', 'ls', 'info', 'view', 'audit', 'outdated', 'link', 'pack', 'cache', 'config', 'set', 'get', 'init', 'create', 'dedupe', 'rebuild', 'prune', 'patch', 'store', 'env', 'help', 'bin', 'root', 'prefix', 'fund']);
/** The ones that run the package's install lifecycle scripts. */
const INSTALLS = new Set(['install', 'i', 'ci', 'add', 'rebuild', 'link', 'update', 'up', 'upgrade']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const INTERPRETERS = new Set(['node', 'nodejs', 'ts-node', 'tsx', 'deno', 'python', 'python3', 'py', 'ruby', 'perl', 'php']);
const WRAPPERS = new Set(['env', 'cross-env', 'time', 'nohup', 'exec', 'command', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '(', 'sudo']);
const MAX_DEPTH = 8;
const MAX_NODES = 120;
const MAX_FILE = 200_000;

export interface PackageScripts {
  scripts: Record<string, string>;
}

/** What the inspector may read. `undefined` from any of these means "could not": the command is then refused. */
export interface InspectEnv {
  /** package.json's scripts at a folder relative to the checkout root ('' = root); undefined when absent or not readable. */
  pkgAt(dir: string): PackageScripts | undefined;
  /** Whether a package.json file is there at all (false: a package manager has no script to run; true with `pkgAt` undefined: it cannot be read). */
  hasPkg(dir: string): boolean;
  /** A text file relative to the checkout root, at most 200 KB; undefined when absent, unreadable, too big or outside the checkout. */
  read(rel: string): string | undefined;
  /** Whether a program is installed in the checkout (`node_modules/.bin/<name>`), so `npx <name>` downloads nothing. */
  localBin(name: string): boolean;
  /** The workspace packages (folder, name) the root package.json or pnpm-workspace.yaml declares; undefined when they cannot be listed. */
  workspaces(): { dir: string; name: string }[] | undefined;
}

/** package.json's scripts; undefined for text that is not a package.json. */
export function readScripts(text: string | undefined): PackageScripts | undefined {
  if (!text) return undefined;
  try {
    const raw = (JSON.parse(text) as { scripts?: unknown }).scripts;
    const scripts: Record<string, string> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) for (const [k, v] of Object.entries(raw)) if (typeof v === 'string') scripts[k] = v;
    return { scripts };
  } catch {
    return undefined;
  }
}

export const programOf = (word: string): string => word.replace(/^.*[\\/]/, '').replace(/\.(cmd|exe|bat)$/i, '').toLowerCase();
const unquote = (w: string): string => w.replace(/^(['"])(.*)\1$/, '$2');
const has = (o: Record<string, string>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const glob = (pattern: string): RegExp => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
/** Words of a command segment, quoted strings kept whole (`bash -c "git push"` is three words). */
export const wordsOf = (seg: string): string[] => seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];

/** `dir/rel` inside the checkout ('' = root), or undefined when it climbs out of it. */
function joinDir(dir: string, rel: string): string | undefined {
  const parts: string[] = [];
  for (const part of `${dir}/${rel}`.replace(/\\/g, '/').split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join('/');
}

interface Frame {
  /** What is being read, for the message: `the script 'build'`, `the file 'scripts/release.sh'`. */
  where: string;
  /** The script the check named (for "run by"). */
  top?: string;
  /** The folder commands run in, relative to the checkout root. */
  dir: string;
  depth: number;
}

class Inspector {
  private nodes = 0;
  private readonly seen = new Set<string>();
  private readonly unsafe: readonly UnsafeRule[];
  constructor(private readonly env: InspectEnv, extra: readonly UnsafeRule[] = []) {
    this.unsafe = [...UNSAFE, ...extra];
  }

  private bad(f: Frame, what: string): string {
    const by = f.top && !f.where.includes(`'${f.top}'`) ? ` (run by '${f.top}')` : '';
    return `${f.where}${by} ${what}`;
  }

  line(text: string, f: Frame): string | undefined {
    if (f.depth > MAX_DEPTH || ++this.nodes > MAX_NODES) return this.bad(f, `reaches more than ${MAX_NODES} steps, which is too much to read, so it is refused`);
    const joined = text.replace(/\\\r?\n/g, ' ');
    for (const u of this.unsafe) if (u.re.test(joined)) return this.bad(f, `${u.what}, which a check never does`);
    for (const seg of joined.split(/&&|\|\||[;|&\n]/)) {
      const r = this.segment(seg.trim(), f);
      if (r) return r;
    }
    return undefined;
  }

  private segment(seg: string, f: Frame): string | undefined {
    if (!seg || seg.startsWith('#')) return undefined;
    let w = wordsOf(seg);
    for (;;) {
      while (w.length && /^[A-Za-z_]\w*=/.test(w[0]!)) w = w.slice(1);
      if (w.length && WRAPPERS.has(programOf(w[0]!))) {
        w = w.slice(1);
        continue;
      }
      break;
    }
    if (!w.length) return undefined;
    const first = unquote(w[0]!);
    const prog = programOf(first);
    const rest = w.slice(1).map(unquote);
    if (/^\$[({]?\w/.test(first) || first.startsWith('`')) return this.bad(f, `starts '${first}', a program the check cannot see, so it is refused`);
    if (SHELLS.has(prog)) {
      const c = rest.indexOf('-c');
      if (c >= 0) return rest[c + 1] === undefined ? this.bad(f, `runs '${prog} -c' with nothing the check can read, so it is refused`) : this.line(rest.slice(c + 1).join(' '), { ...f, depth: f.depth + 1 });
      const file = rest.find((x) => !x.startsWith('-'));
      return file ? this.file(file, f) : undefined;
    }
    if (prog === 'source' || first === '.') return rest[0] ? this.file(rest[0], f) : undefined;
    if (INTERPRETERS.has(prog)) {
      if (rest.some((x) => x === '-e' || x === '-p' || x === '-c' || x === '--eval' || x === '--print')) return undefined; // inline code: the text rule already read it
      // `-m` is the module flag only among the interpreter's own options: after the script's path it is the script's argument (`release.py -m pytest`)
      if (/^python|^py$/.test(prog)) {
        // An option that takes a value (`-X dev`, `-W ignore`) is stepped over with its value, so `python -X dev -m tool` still finds the module
        for (let i = 0; i < rest.length && rest[i]!.startsWith('-'); i++) {
          if (PY_VALUE_OPTS.has(rest[i]!)) {
            i++;
            continue;
          }
          if (rest[i] !== '-m') continue;
          const mod = rest[i + 1] ?? '';
          return SAFE_PY_MODULES.has(mod) ? undefined : this.bad(f, `runs the Python module '${mod}', which the check cannot read, so it is refused`);
        }
      }
      const skip = new Set(['--import', '-r', '--require', '--loader', '--experimental-loader', '-m', ...(/^python|^py$/.test(prog) ? PY_VALUE_OPTS : [])]);
      for (let i = 0; i < rest.length; i++) {
        if (skip.has(rest[i]!)) i++;
        else if (!rest[i]!.startsWith('-')) return this.file(rest[i]!, f);
      }
      return undefined;
    }
    if (prog === 'make' || prog === 'gmake') return this.make(rest, f);
    if (prog === 'npx' || prog === 'bunx') return this.npx(rest, f);
    if (prog === 'gradlew' || prog === 'gradle') {
      // the task of `:module:task` is its last segment; a value after `--tests` or `-x` is not a task
      const task = rest.find((x, n) => {
        if (x.startsWith('-') || GRADLE_VALUE_OPTS.has(rest[n - 1] ?? '')) return false;
        const name = x.split(':').pop() ?? x;
        return UNSAFE_GRADLE.test(name) || !SAFE_GRADLE.test(name);
      });
      return task ? this.bad(f, `runs the Gradle task '${task}', which may build or publish a release, so it is refused`) : undefined;
    }
    if (RUNNERS.test(prog)) return this.pm(prog, rest, f);
    if (/^(run-s|run-p|npm-run-all2?)$/.test(prog)) return this.runAll(rest, f);
    if (prog === 'concurrently') {
      for (const x of rest) {
        const m = /^(?:npm|yarn|pnpm|bun):(.+)$/.exec(x);
        const r = m ? this.runAll([m[1]!], f) : x.startsWith('-') ? undefined : this.line(x, { ...f, depth: f.depth + 1 });
        if (r) return r;
      }
      return undefined;
    }
    if (first.includes('/') || first.includes('\\') || /\.(sh|bash|js|mjs|cjs|ts|py|rb)$/i.test(first)) return this.file(first, f);
    return undefined;
  }

  private file(rel: string, f: Frame): string | undefined {
    const at = joinDir(f.dir, rel);
    if (at === undefined) return this.bad(f, `calls '${rel}', which is outside the checkout, so it is refused`);
    if (this.seen.has(`file:${at}`)) return undefined;
    this.seen.add(`file:${at}`);
    const text = this.env.read(at);
    if (text === undefined) return this.bad(f, `calls '${rel}', which could not be read, so it is refused`);
    const frame: Frame = { where: `the file '${at}'`, ...(f.top ? { top: f.top } : {}), dir: f.dir, depth: f.depth + 1 };
    // Only a shell script is read line by line as commands. JavaScript, Python and the like are text: their lines are not commands (`require('./a/b');`),
    // so only the textual rules read them (git changes, releases, publishes).
    const first = text.split(/\r?\n/, 1)[0] ?? '';
    const shell = /\.(sh|bash|zsh)$/i.test(at) || /^#!.*\b(ba|z|da|k)?sh\b/.test(first) || !/\.[A-Za-z0-9]+$/.test(at.split('/').pop() ?? '');
    if (!shell) {
      for (const u of this.unsafe) if (u.re.test(text)) return this.bad(frame, `${u.what}, which a check never does`);
      return undefined;
    }
    for (const l of text.split(/\r?\n/)) {
      const r = this.line(l.trim().startsWith('#') ? '' : l, frame);
      if (r) return r;
    }
    return undefined;
  }

  private make(args: string[], f: Frame): string | undefined {
    let dir = f.dir;
    let mk: string | undefined;
    const targets: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '-C' || a === '--directory') {
        const d = joinDir(dir, args[++i] ?? '');
        if (d === undefined) return this.bad(f, 'runs make in a folder outside the checkout, so it is refused');
        dir = d;
      } else if (/^(-f|--file)$/.test(a)) mk = args[++i];
      else if (a === '-j' || a === '-l') {
        if (/^\d+$/.test(args[i + 1] ?? '')) i++;
      } else if (a.startsWith('-') || a.includes('=')) continue;
      else targets.push(a);
    }
    let text: string | undefined;
    for (const name of mk ? [mk] : ['Makefile', 'makefile', 'GNUmakefile']) {
      const at = joinDir(dir, name);
      text = at === undefined ? undefined : this.env.read(at);
      if (text !== undefined) break;
    }
    if (text === undefined) return this.bad(f, 'runs make, and its Makefile could not be read, so it is refused');
    const rules = new Map<string, { pre: string[]; recipe: string[] }>();
    let current: string[] = [];
    let first: string | undefined;
    for (const raw of text.split(/\r?\n/)) {
      if (raw.startsWith('\t')) {
        for (const c of current) rules.get(c)?.recipe.push(raw.replace(/^\t[@\-+]*/, ''));
        continue;
      }
      const m = /^([^\s#:=][^:=#]*?)\s*::?(?!=)\s*([^#]*)/.exec(raw);
      if (!m || (m[1]!.startsWith('.') && !m[1]!.startsWith('./'))) {
        current = [];
        continue;
      }
      current = m[1]!.split(/\s+/);
      for (const c of current) {
        const r = rules.get(c) ?? { pre: [], recipe: [] };
        r.pre.push(...m[2]!.split(/\s+/).filter(Boolean));
        rules.set(c, r);
        first ??= c;
      }
    }
    const todo = targets.length ? targets : first ? [first] : [];
    if (!todo.length) return this.bad(f, 'runs make, and its Makefile has no target the check can read, so it is refused');
    const done = new Set<string>();
    const walk = (t: string): string | undefined => {
      if (done.has(t)) return undefined;
      done.add(t);
      const rule = rules.get(t);
      if (!rule) return this.bad(f, `runs the make target '${t}', which is not in the Makefile (or cannot be resolved), so it is refused`);
      const frame: Frame = { where: `the make target '${t}'`, ...(f.top ? { top: f.top } : {}), dir, depth: f.depth + 1 };
      for (const l of rule.recipe) {
        const r = this.line(l.replace(/\$\(MAKE\)|\$\{MAKE\}/g, 'make').replace(/\$\$/g, '$'), frame);
        if (r) return r;
      }
      for (const p of rule.pre) {
        if (p.includes('$') || p.includes('%') || !rules.has(p)) continue;
        const r = walk(p);
        if (r) return r;
      }
      return undefined;
    };
    for (const t of todo) {
      const r = walk(t);
      if (r) return r;
    }
    return undefined;
  }

  private npx(args: string[], f: Frame): string | undefined {
    let offline = false;
    let pkgFlag: string | undefined;
    let i = 0;
    for (; i < args.length && args[i]!.startsWith('-'); i++) {
      const a = args[i]!;
      if (a === '--no-install' || a === '--no' || a === '--offline' || a === '--prefer-offline') offline = true;
      else if (a === '-p' || a === '--package') pkgFlag = args[++i];
      else if (a.startsWith('--package=')) pkgFlag = a.slice(10);
    }
    const name = args[i];
    if (!name) return undefined;
    const bin = name.replace(/^(@[^/@]+\/[^@]+|[^@]+)@.*$/, '$1');
    if (pkgFlag && !offline) return this.bad(f, `runs 'npx -p ${pkgFlag}', which downloads a package, so it is refused`);
    const short = bin.replace(/^@[^/]+\//, '');
    if (!offline && !this.env.localBin(bin) && !this.env.localBin(short)) return this.bad(f, `runs 'npx ${name}', but ${bin} is not installed in the checkout, so npx would download and run it: refused`);
    return this.segment([short, ...args.slice(i + 1)].join(' '), f);
  }

  private runAll(args: string[], f: Frame): string | undefined {
    for (const word of args) {
      if (word.startsWith('-')) continue;
      const pkg = this.env.pkgAt(f.dir);
      if (!pkg) return this.env.hasPkg(f.dir) ? this.bad(f, 'runs scripts, and package.json could not be read, so it is refused') : undefined;
      const hits = word.includes('*') ? Object.keys(pkg.scripts).filter((s) => glob(word).test(s)) : has(pkg.scripts, word) ? [word] : [];
      if (!hits.length) return this.bad(f, `runs the script '${word}', which is not in package.json, so it is refused`);
      for (const h of hits) {
        const r = this.script(h, f.dir, f.top ?? h, f.depth + 1);
        if (r) return r;
      }
    }
    return undefined;
  }

  /** Every hook of a package script: pre, the script, post; and `prepare` (a package manager runs it around an install) for the script a check names. */
  private script(name: string, dir: string, top: string, depth: number): string | undefined {
    const key = `script:${dir}:${name}`;
    if (this.seen.has(key)) return undefined;
    this.seen.add(key);
    const where = dir ? ` in '${dir}'` : '';
    const pkg = this.env.pkgAt(dir);
    if (!pkg) return this.env.hasPkg(dir) ? `the script '${name}' is in a package.json${where} that could not be read, so it is refused` : undefined; // no package.json: a package manager has no script to run
    if (!has(pkg.scripts, name)) return `the script '${name}' is not in package.json${where}, so what it runs is unknown and it is refused`;
    for (const hook of [...(depth === 0 ? ['prepare'] : []), `pre${name}`, name, `post${name}`]) {
      const body = pkg.scripts[hook];
      if (body === undefined) continue;
      const r = this.line(body, { where: `the script '${hook}'`, top, dir, depth: depth + 1 });
      if (r) return r;
    }
    return undefined;
  }

  private pm(prog: string, args: string[], f: Frame): string | undefined {
    let dir = f.dir;
    const names: string[] = [];
    let recursive = false;
    let i = 0;
    for (; i < args.length && args[i]!.startsWith('-'); i++) {
      const a = args[i]!;
      const eq = a.indexOf('=');
      const flag = eq > 0 ? a.slice(0, eq) : a;
      const value = (): string => (eq > 0 ? a.slice(eq + 1) : (args[++i] ?? ''));
      if (['--prefix', '--cwd', '-C', '--dir'].includes(flag)) {
        const d = joinDir(f.dir, value());
        if (d === undefined) return this.bad(f, `runs ${prog} in a folder outside the checkout, so it is refused`);
        dir = d;
      } else if (['--filter', '-F', '--workspace'].includes(flag) || (flag === '-w' && prog === 'npm')) names.push(value());
      else if (['-r', '--recursive', '--workspaces', '-ws'].includes(flag)) recursive = true;
    }
    let sub: string | undefined = args[i];
    let rest = args.slice(i + 1);
    if (prog === 'yarn' && sub === 'workspace') {
      names.push(rest[0] ?? '');
      sub = rest[1];
      rest = rest.slice(2);
    } else if (prog === 'yarn' && sub === 'workspaces') {
      recursive = true;
      rest = rest.filter((x) => x !== 'foreach' && !x.startsWith('-'));
      sub = rest.shift();
    }
    if (sub === undefined) return this.bad(f, `runs '${prog}' with no script, which is not a command the check can read, so it is refused`);
    if (sub === 'exec' || sub === 'dlx' || sub === 'x') return this.npx(rest, { ...f, dir });
    let name: string;
    let explicit = false;
    if (sub === 'run' || sub === 'run-script') {
      name = rest.find((x) => !x.startsWith('-')) ?? '';
      explicit = true;
    } else if (sub === 't' || sub === 'tst' || sub === 'test') name = 'test';
    else name = sub;
    if (!name) return this.bad(f, `runs '${prog} ${sub}' with no script name, so it is refused`);
    const targets: string[] = [];
    if (names.length || recursive) {
      const all = this.env.workspaces();
      if (!all) return this.bad(f, `runs ${prog} in a workspace, and the workspaces could not be listed, so it is refused`);
      for (const want of names) {
        const bare = want.replace(/^\.\.\.|\.\.\.$/g, '').replace(/^\.\//, '');
        const hit = all.filter((w) => glob(bare).test(w.name) || w.dir === bare);
        if (!hit.length) return this.bad(f, `runs ${prog} in the workspace '${want}', which is not declared, so it is refused`);
        targets.push(...hit.map((h) => h.dir));
      }
      if (recursive && !names.length) targets.push(...all.map((w) => w.dir), '');
    } else targets.push(dir);
    if (!explicit && PM_BUILTINS.has(name) && !has(this.env.pkgAt(targets[0]!)?.scripts ?? {}, name)) {
      // `yarn install`, `npm ci`: not a script, but an install runs the package's lifecycle scripts.
      if (!INSTALLS.has(name)) return undefined;
      const pkg = this.env.pkgAt(targets[0]!);
      if (!pkg) return this.env.hasPkg(targets[0]!) ? this.bad(f, `runs '${prog} ${name}', and package.json could not be read, so it is refused`) : undefined;
      for (const hook of ['preinstall', 'install', 'postinstall', 'prepare']) {
        if (pkg.scripts[hook] === undefined) continue;
        const r = this.line(pkg.scripts[hook]!, { where: `the script '${hook}'`, top: name, dir: targets[0]!, depth: f.depth + 1 });
        if (r) return r;
      }
      return undefined;
    }
    let any = false;
    for (const t of targets) {
      const pkg = this.env.pkgAt(t);
      if (recursive && pkg && !has(pkg.scripts, name)) continue;
      any = true;
      const r = this.script(name, t, f.top ?? name, f.depth);
      if (r) return r;
    }
    return any ? undefined : `the script '${name}' is not in any package.json, so what it runs is unknown and it is refused`;
  }
}

/**
 * Why this check command must not run, or undefined when it may. FAILS CLOSED: an unreadable package.json, a script that is not there, a file, Makefile
 * target or workspace the inspector cannot read, and an `npx` that would download a package are all refused, with the reason. It follows what the
 * command reaches: package scripts, their pre/post hooks and `prepare`, `run-s`, shell and node files, `make` targets, `a && b` chains, `bash -c`,
 * `git -C dir push`, env prefixes, `--prefix`/`--cwd`, `yarn workspace`, `pnpm -r`/`--filter`, `npm test` and the `yarn`/`pnpm`/`bun` shorthands.
 */
/** `extra`: rules on top of a check's (the Testing agent's probes add theirs), read on every line the command reaches. */
export function commandRefusal(command: string, env: InspectEnv, extra: readonly UnsafeRule[] = []): string | undefined {
  try {
    return new Inspector(env, extra).line(command, { where: 'the command', dir: '', depth: 0 });
  } catch (e) {
    return `it could not be inspected (${e instanceof Error ? e.message : String(e)}), so it is refused`;
  }
}

/** The package-scripts-only form: no file can be read, so a command that calls a file, a Makefile or a workspace is refused. */
export function scriptRefusal(command: string, pkg: PackageScripts | undefined): string | undefined {
  return commandRefusal(command, { pkgAt: (d) => (d === '' ? pkg : undefined), hasPkg: () => true, read: () => undefined, localBin: () => false, workspaces: () => undefined });
}

/** The inspector's view of a real checkout: synchronous, bounded reads inside `root`. */
export function fsInspectEnv(root: string): InspectEnv {
  const abs = (rel: string): string | undefined => {
    const base = resolvePath(root);
    const full = resolvePath(base, rel);
    return full === base || full.startsWith(base + sep) ? full : undefined;
  };
  const stat = (rel: string): ReturnType<typeof statSync> | undefined => {
    try {
      const p = abs(rel);
      return p ? statSync(p) : undefined;
    } catch {
      return undefined;
    }
  };
  const read = (rel: string): string | undefined => {
    try {
      const p = abs(rel);
      const st = stat(rel);
      return p && st?.isFile() && st.size <= MAX_FILE ? readFileSync(p, 'utf8') : undefined;
    } catch {
      return undefined;
    }
  };
  const isFile = (rel: string): boolean => stat(rel)?.isFile() === true;
  return {
    pkgAt: (dir) => readScripts(read(dir ? `${dir}/package.json` : 'package.json')),
    hasPkg: (dir) => isFile(dir ? `${dir}/package.json` : 'package.json'),
    read,
    localBin: (name) => /^[\w.-]+$/.test(name) && (isFile(`node_modules/.bin/${name}`) || isFile(`node_modules/.bin/${name}.cmd`) || stat(`node_modules/${name}`)?.isDirectory() === true || (name === 'tsc' && isFile('node_modules/typescript/bin/tsc'))),
    workspaces: () => {
      const patterns: string[] = [];
      try {
        const ws = (JSON.parse(read('package.json') ?? '{}') as { workspaces?: unknown }).workspaces;
        const list = Array.isArray(ws) ? ws : ws && typeof ws === 'object' && Array.isArray((ws as { packages?: unknown }).packages) ? (ws as { packages: unknown[] }).packages : [];
        for (const w of list) if (typeof w === 'string') patterns.push(w);
      } catch {
        return undefined;
      }
      const yaml = read('pnpm-workspace.yaml');
      if (yaml) for (const m of yaml.matchAll(/^\s*-\s*['"]?([^'"\s#]+)['"]?/gm)) patterns.push(m[1]!);
      if (!patterns.length) return undefined;
      const out: { dir: string; name: string }[] = [];
      for (const pat of patterns) {
        const dirs: string[] = [];
        if (/\/\*\*?$/.test(pat)) {
          const star = pat.replace(/\/\*\*?$/, '');
          try {
            const base = abs(star);
            if (!base) return undefined;
            for (const e of readdirSync(base, { withFileTypes: true })) if (e.isDirectory() && e.name !== 'node_modules') dirs.push(`${star}/${e.name}`);
          } catch {
            return undefined;
          }
        } else if (!pat.includes('*')) dirs.push(pat.replace(/^\.\//, ''));
        else return undefined;
        for (const d of dirs) {
          if (!isFile(`${d}/package.json`)) continue;
          let name = d;
          try {
            const n = (JSON.parse(read(`${d}/package.json`) ?? 'null') as { name?: unknown } | null)?.name;
            if (typeof n === 'string') name = n;
          } catch {
            // the folder stands for the name
          }
          out.push({ dir: d, name });
        }
      }
      return out;
    },
  };
}
