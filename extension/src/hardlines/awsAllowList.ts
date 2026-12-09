//

export interface AllowListEnv {
  name: string;
  prod: boolean;
}

export interface AwsWriteVerdict {
  /** Why the change is not allowed to run on the strength of the list alone (the person decides); undefined: it is on the list. */
  refusal?: string;
  /** Things the person should see: entries that are ignored, or a setting that is not an object. Said on the trace and on the card. */
  warnings: string[];
}

const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, ' ');

/** The operation names listed for one environment (case-insensitive environment name); `undefined` when the setting is not an object. */
function listFor(setting: unknown, envName: string): { list: string[]; shape?: string } {
  if (setting === undefined || setting === null) return { list: [] };
  if (typeof setting !== 'object' || Array.isArray(setting)) return { list: [], shape: 'jobs.aws.allowedWrites is not an object (an environment name mapped to a list of operations): it is treated as empty, so every change goes to you.' };
  const out: string[] = [];
  for (const [name, ops] of Object.entries(setting as Record<string, unknown>)) {
    if (name.trim().toLowerCase() !== envName.trim().toLowerCase()) continue;
    if (!Array.isArray(ops)) continue;
    for (const o of ops) if (typeof o === 'string' && o.trim()) out.push(norm(o));
  }
  return { list: out };
}

/**
 * Is this AWS change (service + operation, as `checkAwsWrite` returned them) on the allow-list of its environment? Prod is never listed: the verdict then carries no
 * refusal of its own (a prod change goes to the person by `prod-always-to-person`, with the checks' verdicts on the card) and warns when entries exist for it.
 */
export function awsWriteRefusal(input: { env: AllowListEnv; service: string; operation: string; allowed: unknown }): AwsWriteVerdict {
  const warnings: string[] = [];
  const { list, shape } = listFor(input.allowed, input.env.name);
  if (shape) warnings.push(shape);
  if (input.env.prod) {
    if (list.length > 0) warnings.push(`jobs.aws.allowedWrites lists ${list.length} operation${list.length === 1 ? '' : 's'} for ${input.env.name}, which is marked prod: ignored. A prod environment can never be listed, and every change there goes to you.`);
    return { warnings };
  }
  const op = norm(input.operation);
  const both = norm(`${input.service} ${input.operation}`);
  if (list.includes(op) || list.includes(both)) return { warnings };
  const shown = `${input.service} ${input.operation}`;
  return {
    refusal: `${shown} is not on the allow-list for ${input.env.name} (jobs.aws.allowedWrites), so it goes to you: J.O.B.S runs no AWS change that is not listed for its environment. List it in Settings (AWS: allowed changes) to let it run on the checks' verdicts.`,
    warnings,
  };
}
