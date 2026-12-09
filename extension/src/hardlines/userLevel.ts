// The rules-loosening settings (`jobs.rules.warn`, `jobs.aws.allowedWrites`) are read from the user/global level ONLY. A repository's
// `.vscode/settings.json` (a workspace or folder value) must never loosen a rule or allow an AWS write, so such a value is ignored, with one trace line.
// Free of `vscode`: the caller passes what `getConfiguration().inspect()` returned.

export interface Inspected<T> {
  defaultValue?: T;
  globalValue?: T;
  workspaceValue?: T;
  workspaceFolderValue?: T;
  globalLanguageValue?: T;
  workspaceLanguageValue?: T;
  workspaceFolderLanguageValue?: T;
}

export function userLevelValue<T>(name: string, inspected: Inspected<T> | undefined, trace: (line: string) => void): T | undefined {
  if (!inspected) return undefined;
  const repoLevel = inspected.workspaceValue !== undefined || inspected.workspaceFolderValue !== undefined || inspected.workspaceLanguageValue !== undefined || inspected.workspaceFolderLanguageValue !== undefined;
  if (repoLevel) trace(`\u26a0 ${name} is set in a workspace or folder: ignored. Only your user settings can loosen a rule or allow an AWS change.`);
  return inspected.globalValue;
}
