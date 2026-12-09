// The one place an agent's name becomes the name of a file. A leaf module (no imports): the engine writes with it and the
// confirmation card of `jobs_writeAgent` (lmtools/core.ts) shows the same name, so the person confirms the path that is written.

/** Windows treats these as devices whatever the extension (`con.agent.md` is the console), so a file is never made with one of them as its name. */
const DEVICE_NAMES = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * What a drafted name becomes: lower case letters, digits and single dashes, nothing else (no `/`, `\`, `..`, drive letter or dot survives), never a
 * device name. Empty when nothing is left: the caller refuses it. Uniqueness (a taken name) is the engine's `uniqueName`.
 */
export function cleanAgentName(base: string): string {
  const clean = base.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  return DEVICE_NAMES.test(clean) ? `my-${clean}` : clean;
}
