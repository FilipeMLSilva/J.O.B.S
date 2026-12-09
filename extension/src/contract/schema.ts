// A small JSON-answer schema for contracts. `jsonSchema(check, json?)`: the model's text (bare or fenced JSON) is parsed and handed to `check`, which returns
// the validated value or a string saying what is wrong. A text that is not JSON, or `check` failing, is a refusal: nothing is half-used. `vscode`-free.

import type { Schema, SchemaResult } from './types.js';

export function extractJson(text: string): unknown {
  let t = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*)\n```$/i.exec(t);
  if (fenced) t = fenced[1]!.trim();
  return JSON.parse(t);
}

export function jsonSchema<O>(check: (v: unknown) => O | string, json?: Record<string, unknown>): Schema<O> {
  const validate = (v: unknown): SchemaResult<O> => {
    const r = check(v);
    return typeof r === 'string' ? { ok: false, error: r } : { ok: true, value: r };
  };
  return {
    parse(text) {
      let v: unknown;
      try {
        v = extractJson(text);
      } catch {
        return { ok: false, error: 'the answer is not JSON' };
      }
      return validate(v);
    },
    validate,
    ...(json ? { json } : {}),
  };
}
