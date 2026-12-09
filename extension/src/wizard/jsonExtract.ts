// Liberal JSON extraction for model replies. The probe PROMPT itself is no
// longer assembled here: it comes from the Rust sidecar over
// `wizard/probePrompt` (jobs-core/src/wizard_rpc.rs), the single source of
// truth, so the wizard cannot drift from what production sends.

/** Liberal-parse: extracts the first balanced top-level `{...}` object from
 * `text`, tolerating a markdown code fence or stray prose around it. The TS
 * mirror of `po::propose::extract_json`
 * (jobs-pipeline/src/po/propose.rs) — kept structurally identical
 * (brace-balancing over a string-aware scan, not `lastIndexOf('}')`, so a
 * `}` inside a JSON string value doesn't truncate the match early) so "the
 * model returned usable JSON" means the same thing on both sides of the
 * bridge. Strictness belongs to the caller, on the parsed value — this only
 * finds the candidate substring. */
export function extractJsonObject(text: string): string | undefined {
  const start = text.indexOf('{');
  if (start === -1) {
    return undefined;
  }

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (c === '\\') {
        escape = true;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
    } else if (c === '{') {
      depth += 1;
    } else if (c === '}') {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, i + 1);
      }
    }
  }
  return undefined;
}
