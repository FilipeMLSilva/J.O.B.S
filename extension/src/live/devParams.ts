// J1: `jobs.dev.codeWrittenBy` as a `pipeline/runLive` param. The sidecar reads `codeWrittenBy` for a repo with no
// exposed `repos.json` entry; only an explicit "coding-agent" opts out of the local developer agent.

export type CodeWrittenBy = 'local' | 'coding-agent';

export function normalizeCodeWrittenBy(value: unknown): CodeWrittenBy {
  return value === 'coding-agent' ? 'coding-agent' : 'local';
}

export function codeWrittenByParams(read?: () => string | undefined): { codeWrittenBy?: CodeWrittenBy } {
  if (!read) return {};
  return { codeWrittenBy: normalizeCodeWrittenBy(read()) };
}
