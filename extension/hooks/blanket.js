// The blanket, for the `vscode:uninstall` hook. Plain Node, no VS Code API, no dependency.
//
// While J.O.B.S is installed in Adaptive mode it writes four user settings that switch off the user's own Copilot agents,
// skills, instruction files and hooks (extension/src/roster/blanket.ts). Before it writes, it saves the exact
// user-level value of each key in `~/.jobs/blanket.json`. If J.O.B.S is uninstalled the settings must not stay behind and
// keep hiding the person's setup, so this hook puts every key back by that snapshot, editing the settings.json files in
// place (comments and the other settings are left as they are). A key whose value is no longer what J.O.B.S wrote was
// changed by the person since, and is left alone. Nothing is deleted except J.O.B.S's own mirror folder and snapshot.
//
// Never throws: an uninstall must not be blocked by this.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const EDITIONS = ['Code', 'Code - Insiders'];

/** JSON with comments and trailing commas, parsed without a dependency. */
function stripJsonc(text) {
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
  return out.replace(/,(\s*[}\]])/g, '$1');
}

function parseJsonc(text) {
  try {
    return JSON.parse(stripJsonc(text));
  } catch {
    return undefined;
  }
}

function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  }
  return JSON.stringify(v) === undefined ? 'undefined' : JSON.stringify(v);
}

/**
 * Where the top-level property `key` is in JSONC `text`: `{ start, valueStart, valueEnd }` (offsets), or `undefined`.
 * `start` is the opening quote of the key, `valueEnd` is one past the value's last character.
 */
function findTopLevel(text, key) {
  let depth = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      const str = text.slice(i + 1, j);
      if (depth === 1) {
        let k = j + 1;
        while (k < text.length && /\s/.test(text[k])) k++;
        if (text[k] === ':' && str === key) {
          k++;
          while (k < text.length && /\s/.test(text[k])) k++;
          return { start: i, valueStart: k, valueEnd: valueEndOf(text, k) };
        }
      }
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '/' && text[i + 1] === '*') {
      const j = text.indexOf('*/', i + 2);
      i = j < 0 ? text.length : j + 2;
    } else {
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') depth--;
      i++;
    }
  }
  return undefined;
}

function valueEndOf(text, from) {
  const c = text[from];
  if (c === '"') {
    let j = from + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    return j + 1;
  }
  if (c === '{' || c === '[') {
    let depth = 0;
    let i = from;
    while (i < text.length) {
      const d = text[i];
      if (d === '"') {
        let j = i + 1;
        while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
        i = j + 1;
        continue;
      }
      if (d === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') i++;
        continue;
      }
      if (d === '/' && text[i + 1] === '*') {
        const j = text.indexOf('*/', i + 2);
        i = j < 0 ? text.length : j + 2;
        continue;
      }
      if (d === '{' || d === '[') depth++;
      else if (d === '}' || d === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
      i++;
    }
    return text.length;
  }
  let j = from;
  while (j < text.length && !/[,}\]\s]/.test(text[j])) j++;
  return j;
}

/** `text` without the top-level property `key` (its comma and its own line go with it). Unchanged when it is not there. */
function removeKey(text, key) {
  const f = findTopLevel(text, key);
  if (!f) return text;
  let start = f.start;
  let end = f.valueEnd;
  // a trailing comma belongs to this property
  let k = end;
  while (k < text.length && /[ \t]/.test(text[k])) k++;
  if (text[k] === ',') end = k + 1;
  else {
    // last property: take the comma before it instead
    let b = start - 1;
    while (b >= 0 && /\s/.test(text[b])) b--;
    if (text[b] === ',') start = b;
  }
  // take the rest of the line when the property was alone on it
  let lineStart = start;
  while (lineStart > 0 && /[ \t]/.test(text[lineStart - 1])) lineStart--;
  let lineEnd = end;
  while (lineEnd < text.length && /[ \t]/.test(text[lineEnd])) lineEnd++;
  if ((lineStart === 0 || text[lineStart - 1] === '\n') && (text[lineEnd] === '\n' || text[lineEnd] === '\r')) {
    start = lineStart;
    end = text[lineEnd] === '\r' && text[lineEnd + 1] === '\n' ? lineEnd + 2 : lineEnd + 1;
  }
  return text.slice(0, start) + text.slice(end);
}

/** `text` with the top-level property `key` set to `valueJson` (replaced in place; the file is left alone when the key is absent). */
function replaceValue(text, key, valueJson) {
  const f = findTopLevel(text, key);
  if (!f) return text;
  return text.slice(0, f.valueStart) + valueJson + text.slice(f.valueEnd);
}

function userDirs(home, env, platform) {
  const base =
    platform === 'win32'
      ? env.APPDATA || path.join(home, 'AppData', 'Roaming')
      : platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : env.XDG_CONFIG_HOME || path.join(home, '.config');
  return EDITIONS.map((e) => path.join(base, e, 'User'));
}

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

/**
 * Put the blanket's settings back by `~/.jobs/blanket.json`. Returns what it did. A snapshot that cannot be read is left in
 * place (nothing is guessed).
 */
function lift(home, env = process.env, platform = process.platform) {
  const result = { restored: [], left: [], files: [], snapshot: false };
  const jobsHome = path.join(home, '.jobs');
  const snapFile = path.join(jobsHome, 'blanket.json');
  let snap;
  try {
    snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
  } catch {
    return result;
  }
  if (!snap || snap.version !== 1 || !snap.keys || typeof snap.keys !== 'object') return result;
  result.snapshot = true;
  const handled = new Set();
  for (const file of settingsFiles(home, env, platform)) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseJsonc(text);
    if (!parsed || typeof parsed !== 'object') continue;
    let next = text;
    for (const [key, rec] of Object.entries(snap.keys)) {
      if (!(key in parsed)) continue;
      if (canon(parsed[key]) !== canon(rec.wrote)) {
        result.left.push(key);
        continue;
      }
      next = rec.had ? replaceValue(next, key, JSON.stringify(rec.before)) : removeKey(next, key);
      result.restored.push(key);
      handled.add(key);
    }
    if (next !== text) {
      try {
        fs.writeFileSync(file, next);
        result.files.push(file);
      } catch {
        // best effort per file
      }
    }
  }
  try {
    fs.rmSync(path.join(jobsHome, 'agents'), { recursive: true, force: true });
    fs.rmSync(snapFile, { force: true });
    if (fs.readdirSync(jobsHome).length === 0) fs.rmdirSync(jobsHome);
  } catch {
    // best effort
  }
  return result;
}

module.exports = { lift, stripJsonc, parseJsonc, findTopLevel, removeKey, replaceValue, canon, settingsFiles };
