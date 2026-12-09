// Test speed: a git fixture (repos, bare origins, branches) is built ONCE per test process and every test gets its own copy.
// Running `git init` / `config` / `commit` / `push` per test is ~20 process spawns each (~2 s on this machine); copying the folder is a few ms.
// Isolation is unchanged: each test owns a private copy under os.tmpdir() (swept at process exit like any mkdtemp folder), nobody ever
// touches the template, and the absolute paths git wrote into the copy (remote URLs, worktree pointers) are rewritten to the copy's own location.
import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';

const templates = new Map<string, { root: string; meta: unknown }>();

/** Files git writes absolute paths into. Objects and refs never hold one. */
const PATH_FILES = new Set(['config', '.git', 'gitdir', 'commondir', 'FETCH_HEAD']);

/**
 * A fresh private copy of the fixture named `key`. The first call in this process runs `build(root)` on a template folder and keeps what it
 * returns (plain objects, arrays and strings only: the paths of the fixture); every call, the first included, copies the template to a new
 * folder under os.tmpdir() starting with `prefix` and returns that description with each path moved from the template to the copy.
 * `key` must name everything `build` depends on, so a fixture with options uses one key per option set. The description must not hold
 * functions or class instances (they would still point at the template): build those from the returned paths.
 */
export function cloneWorld<T>(prefix: string, key: string, build: (root: string) => T): T {
  let template = templates.get(key);
  if (template === undefined) {
    const root = mkdtempSync(join(tmpdir(), `${prefix}tpl-`));
    template = { root, meta: build(root) };
    templates.set(key, template);
  }
  const root = mkdtempSync(join(tmpdir(), prefix));
  cpSync(template.root, root, { recursive: true });
  rewritePaths(root, template.root);
  return retarget(template.meta, template.root, root) as T;
}

const slashes = (p: string): string => p.replaceAll('\\', '/');

/** Move every string that is the template root, or inside it, to the same place under `to`. */
function retarget(value: unknown, from: string, to: string): unknown {
  if (typeof value === 'string') {
    if (value === from) return to;
    if (value.startsWith(from + sep) || value.startsWith(`${from}/`)) return to + value.slice(from.length);
    if (value.startsWith(slashes(from) + '/')) return slashes(to) + value.slice(slashes(from).length);
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => retarget(v, from, to));
  if (value !== null && typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype) throw new Error('cloneWorld: the description of a fixture holds a class instance; build it from the paths instead');
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, retarget(v, from, to)]));
  }
  if (typeof value === 'function') throw new Error('cloneWorld: the description of a fixture holds a function; build it from the paths instead');
  return value;
}

function rewritePaths(root: string, template: string): void {
  const pairs: [string, string][] = [
    [template, root],
    [slashes(template), slashes(root)],
    // git escapes every backslash in a config value, so a remote URL given as a Windows path is stored with doubled backslashes
    [template.replaceAll('\\', '\\\\'), root.replaceAll('\\', '\\\\')],
  ];
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name !== 'objects') walk(p);
      } else if (PATH_FILES.has(e.name)) {
        const before = readFileSync(p, 'utf8');
        let after = before;
        for (const [from, to] of pairs) after = after.split(from).join(to);
        if (after !== before) writeFileSync(p, after);
      }
    }
  };
  walk(root);
}
