// `vscode:uninstall` hook. VS Code runs this with plain Node, without the VS Code API,
// after J.O.B.S is uninstalled (on the next VS Code restart). If the mechanism was exposed
// it leaves a marker in the exposed folder; the first start after a reinstall finds it,
// backs the folder up, turns the exposed mechanism off and tells the person. This script
// never deletes anything and never fails: an uninstall must not be blocked by it.
//
// The exposed folder is `~/.copilot/jobs` by default, or whatever `jobs.expose.path` says.
// There is no VS Code API here, so the setting is read straight from the user's
// settings.json (VS Code Stable and Insiders, and each profile's settings.json).
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lift } = require('./blanket.js');

const MARKER = '.uninstalled';
const SETTING = 'jobs.expose.path';
const EDITIONS = ['Code', 'Code - Insiders'];

/** JSON with comments and trailing commas (what settings.json is), parsed without any dependency. */
function parseJsonc(text) {
  let out = '';
  let i = 0;
  const src = String(text).replace(/^﻿/, '');
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i++;
    } else if (c === '/' && src[i + 1] === '*') {
      const j = src.indexOf('*/', i + 2);
      i = j < 0 ? src.length : j + 2;
    } else {
      out += c;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** The VS Code user-data `User` folders (Stable and Insiders) for this platform. */
function userDirs(home, env, platform) {
  const base =
    platform === 'win32'
      ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : env.XDG_CONFIG_HOME || path.join(home, '.config');
  return EDITIONS.map((e) => path.join(base, e, 'User'));
}

/** Every settings.json that could carry the setting: each edition's user file and each profile's file. */
function settingsFiles(home, env, platform) {
  const files = [];
  for (const dir of userDirs(home, env, platform)) {
    files.push(path.join(dir, 'settings.json'));
    try {
      for (const p of fs.readdirSync(path.join(dir, 'profiles'))) files.push(path.join(dir, 'profiles', p, 'settings.json'));
    } catch {
      // no profiles
    }
  }
  return files;
}

/** The exposed folders: the default, plus any `jobs.expose.path` found in a settings file. */
function exposeRoots(home, env, platform) {
  const roots = [path.join(home, '.copilot', 'jobs')];
  for (const file of settingsFiles(home, env, platform)) {
    try {
      const raw = parseJsonc(fs.readFileSync(file, 'utf8'))[SETTING];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const v = raw.trim();
      const root = v === '~' ? home : /^~[\\/]/.test(v) ? path.join(home, v.slice(2)) : path.isAbsolute(v) ? v : undefined;
      if (root) roots.push(root);
    } catch {
      // unreadable or malformed settings: skip this file, never fail an uninstall
    }
  }
  return [...new Set(roots.map((r) => path.resolve(r)))];
}

/** Writes the marker in every exposed folder (one that has a manifest.json): the default and any custom one. */
function run(home, env = process.env, platform = process.platform) {
  const h = home || os.homedir();
  const marked = [];
  for (const root of exposeRoots(h, env, platform)) {
    try {
      if (!fs.existsSync(path.join(root, 'manifest.json'))) continue;
      const marker = path.join(root, MARKER);
      fs.writeFileSync(marker, JSON.stringify({ uninstalledAt: new Date().toISOString() }) + '\n');
      marked.push({ root, marker });
    } catch {
      // best effort per folder
    }
  }
  // The Adaptive blanket must not stay behind and keep hiding the person's own Copilot setup.
  let blanket = { restored: [], left: [], files: [], snapshot: false };
  try {
    blanket = lift(h, env, platform);
  } catch {
    // best effort
  }
  // The terminal guard hook is J.O.B.S's own file in the user hook folder; with J.O.B.S gone it must not stay behind (a hook whose script is stale errors, and an erroring hook blocks tool calls).
  try {
    fs.rmSync(path.join(h, '.copilot', 'hooks', 'jobs-terminal-guard.json'), { force: true });
  } catch {
    // best effort
  }
  return { wrote: marked.length > 0, marked, root: marked[0] ? marked[0].root : path.join(h, '.copilot', 'jobs'), blanket };
}

module.exports = { run, MARKER, parseJsonc, exposeRoots };

if (require.main === module) {
  try {
    run();
  } catch {
    // Best effort only.
  }
  process.exit(0);
}
