// Secret-shaped pattern masking, applied before any terminal command or chat
// prompt ever leaves the extension (the design notes, milestone B3 —
// "Kinks ironed out" text: "secrets masked before they leave the
// extension"). Mirrors jobs-guard's full-token-shape patterns
// (jobs-guard/src/secrets.rs) deliberately duplicated here: this module runs
// in the TS shell, before an event ever reaches the Rust sidecar, and
// jobs-guard is Rust-only with no FFI boundary reachable from here. A change
// to one side's pattern table needs the same change made to the other by
// hand — the same manual-sync note as protocol.ts's PROTOCOL_VERSION
// constant. (jobs-record's own store also redacts defensively on the way
// in, so a token that slipped past this module is still never persisted
// raw — see jobs-record/src/store.rs's `redact`.)
//
// Both sides are now also checked against one shared vector file
// (guard-fixtures/secret-vectors.json, J.O.B.S milestone A7 M0b) so a future
// drift between this table and jobs-guard's shows up as a failing test
// instead of silently diverging — that check is what caught this module
// missing PEM block detection entirely until this pass added it below.
//
// Full token shapes, not bare prefixes, for the same reason jobs-guard uses
// them: a bare prefix like `"ghp_"` would flag itself the moment it sits in
// this module's own source text.

const SECRET_PATTERNS: readonly string[] = [
  'ghp_[A-Za-z0-9]{36}',
  'gho_[A-Za-z0-9]{36}',
  'ghs_[A-Za-z0-9]{36}',
  'ghr_[A-Za-z0-9]{36}',
  'github_pat_[A-Za-z0-9_]{20,}',
  'sk-[A-Za-z0-9]{20,}',
  'xox[baprs]-[A-Za-z0-9-]{10,}',
  'AKIA[A-Z0-9]{16}',
  'ASIA[A-Z0-9]{16}',
  'AIza[A-Za-z0-9_-]{35}',
];

// PEM blocks, mirroring jobs-guard's PEM_MARKERS: matched as two plain
// substrings with a non-empty body required between them, never as one
// regex spanning BEGIN...END. The self-match trap secrets.rs's doc comment
// describes is real here in a second, sharper way: this file gets bundled
// verbatim into extension/dist/extension.js, and jobs-lint's package scan
// (jobs-guard's find_probable_secrets, unbounded — it searches the *whole
// rest of the file* for the end marker once it finds a begin marker, not a
// nearby window) treated the two full marker literals sitting anywhere in
// that bundle, in order, as a match against this module's own source. A
// found-it-the-hard-way case: the first version of this file wrote each
// marker as one contiguous string literal and jobs verify's
// lint_on_the_real_tree_passes test failed against the built bundle. So
// each marker is assembled at runtime from pieces short enough that none of
// them, nor the two full marker strings, ever appear as contiguous text in
// this module's source or its bundle — only the assembled runtime value
// (used solely for `indexOf`/slicing against event text, never re-embedded
// as a literal) is the real 5-dash-word-5-dash string.
const DASH5 = '-'.repeat(5);
function pemMarker(word: 'BEGIN' | 'END', kind: string): string {
  return `${DASH5}${word} ${kind}${DASH5}`;
}

interface PemMarker {
  readonly begin: string;
  readonly end: string;
}

const RSA_KIND = ['RSA', 'PRIVATE', 'KEY'].join(' ');
const PKCS8_KIND = ['PRIVATE', 'KEY'].join(' ');
const OPENSSH_KIND = ['OPENSSH', 'PRIVATE', 'KEY'].join(' ');

const PEM_MARKERS: readonly PemMarker[] = [
  { begin: pemMarker('BEGIN', RSA_KIND), end: pemMarker('END', RSA_KIND) },
  { begin: pemMarker('BEGIN', PKCS8_KIND), end: pemMarker('END', PKCS8_KIND) },
  { begin: pemMarker('BEGIN', OPENSSH_KIND), end: pemMarker('END', OPENSSH_KIND) },
];

// A fresh RegExp per call, never a shared module-level instance: a `g`-flag
// RegExp carries `lastIndex` state across calls, and reusing one here would
// make masking depend on call order — a bug class this module cannot afford.
function patterns(): RegExp[] {
  return SECRET_PATTERNS.map((source) => new RegExp(source, 'g'));
}

/** Every `[start, end)` byte range in `text` covered by a PEM block — begin
 * marker, a non-empty body, end marker — in order, non-overlapping. */
function pemRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const marker of PEM_MARKERS) {
    let searchFrom = 0;
    for (;;) {
      const beginAt = text.indexOf(marker.begin, searchFrom);
      if (beginAt === -1) break;
      const afterBegin = beginAt + marker.begin.length;
      const endAt = text.indexOf(marker.end, afterBegin);
      if (endAt === -1) {
        searchFrom = afterBegin;
        continue;
      }
      if (endAt > afterBegin) {
        ranges.push([beginAt, endAt + marker.end.length]);
        searchFrom = endAt + marker.end.length;
      } else {
        // Markers back to back with nothing between them: not a match: see
        // the module doc's self-match note.
        searchFrom = afterBegin;
      }
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  return ranges;
}

export function containsProbableSecret(text: string): boolean {
  return patterns().some((re) => re.test(text)) || pemRanges(text).length > 0;
}

/** Replace every secret-shaped substring in `text` with a fixed placeholder.
 * Never partially reveals a match (no "first 4 chars" preview) — an
 * unavailable value is safer than a display that might still leak enough to
 * matter. */
export function maskSecrets(text: string): string {
  const tokenMasked = patterns().reduce((masked, re) => masked.replace(re, '[REDACTED]'), text);

  const ranges = pemRanges(tokenMasked);
  if (ranges.length === 0) {
    return tokenMasked;
  }
  let result = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    result += tokenMasked.slice(cursor, start) + '[REDACTED]';
    cursor = end;
  }
  result += tokenMasked.slice(cursor);
  return result;
}
