// The AWS connector in the editor: J.O.B.S's AwsCli over the person's installed AWS CLI, with the `jobs.aws.*` settings read per call
// (the environments of `jobs.aws.profiles`, else `jobs.aws.profile` / `jobs.aws.region` as one environment named default).
// The chat tools get one only while `jobs.aws.enabled` is on; the setup wizard's AWS step gets one whatever it says (it is what turns it on).

import * as vscode from 'vscode';
import { AwsCli } from './cli.js';
import { nodeAwsExec, resolveAws } from './node.js';
import { awsEnvsFrom } from './profiles.js';
import type { AwsWizardPort } from '../wizard/awsStep.js';

function cli(over?: { profile: string; region: string }): AwsCli {
  const cfg = vscode.workspace.getConfiguration('jobs.aws');
  const base = { exec: nodeAwsExec, resolve: resolveAws, cliPath: cfg.get<string>('cliPath') || 'aws' };
  if (over) return new AwsCli({ ...base, profile: over.profile, region: over.region });
  return new AwsCli({
    ...base,
    envs: awsEnvsFrom({ profiles: cfg.get('profiles'), profile: cfg.get<string>('profile'), region: cfg.get<string>('region') }),
    defaultEnv: cfg.get<string>('defaultProfile') ?? '',
  });
}

/** The AWS CLI as the chat tools use it; undefined while AWS is off in the J.O.B.S settings. */
export function vsCodeAws(): AwsCli | undefined {
  return vscode.workspace.getConfiguration('jobs.aws').get<boolean>('enabled') === true ? cli() : undefined;
}

/** The setup wizard's AWS step: looks for the CLI and its profiles, and proves a profile before it is saved. */
export function vsCodeAwsWizardPort(): AwsWizardPort {
  return {
    detect: () => cli().detect(),
    whoAmI: (profile, region) => cli({ profile, region }).whoAmI(profile || undefined, region || undefined),
  };
}
