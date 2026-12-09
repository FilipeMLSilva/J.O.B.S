// The language-model tools the bundle REGISTERS against the ones `package.json` CONTRIBUTES. Pure over
// source text and a manifest object. A tool registered but not contributed is invisible to the chat; one contributed but never registered fails
// when called. Both are bugs of the build, not of a run.

/** The list names `for (const def of <LIST>)` loops that call `vscode.lm.registerTool` (or the manifest-checking `contextToolRegistrar(context).register`, lmtools/contributed.ts), and any tool name passed to it as a literal. */
export function registrationsIn(text: string): { lists: string[]; literals: string[] } {
  const lists: string[] = [];
  for (const m of text.matchAll(/for \(const def of ([A-Za-z_][A-Za-z0-9_]*)[^{]*\{[\s\S]{0,200}?(?:lm\.registerTool|contextToolRegistrar\(\w+\)\.register)\b/g)) lists.push(m[1]!);
  const literals = [...text.matchAll(/(?:lm\.registerTool(?:<[^>]*>)?|contextToolRegistrar\(\w+\)\.register)\(\s*'([A-Za-z0-9_]+)'/g)].map((m) => m[1]!);
  return { lists, literals };
}

/** The tool names a manifest contributes. */
export function contributedTools(manifest: { contributes?: { languageModelTools?: { name: string }[] } }): string[] {
  return (manifest.contributes?.languageModelTools ?? []).map((t) => t.name);
}

export interface ManifestDrift {
  /** Registered by the bundle, not contributed by the manifest. */
  uncontributed: string[];
  /** Contributed by the manifest, never registered. */
  unregistered: string[];
}

export function toolDrift(registered: readonly string[], contributed: readonly string[]): ManifestDrift {
  const r = new Set(registered);
  const c = new Set(contributed);
  return { uncontributed: [...r].filter((n) => !c.has(n)).sort(), unregistered: [...c].filter((n) => !r.has(n)).sort() };
}
