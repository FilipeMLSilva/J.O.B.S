// The playbook registry. The Planner is the heavy-context model that gathers and orchestrates; Development executes what it hands over. Each RISKY capability has its own
// methods and security risks, so for every item or create that uses one the Planner must fill the REQUIRED fields below, each non-empty. The plan checks refuse a plan with a missing field
// (planContract.ts), naming the fields. Data only: nothing here executes anything. `vscode`-free.

import type { Capability } from './types.js';

export interface PlaybookField {
  key: string;
  /** What the Planner must say, in a line (it is shown to the Planner in its input). */
  hint: string;
}

export interface Playbook {
  capability: Capability;
  fields: readonly PlaybookField[];
}

export const PLAYBOOKS: readonly Playbook[] = [
  {
    capability: 'aws.write',
    fields: [
      { key: 'environment', hint: 'the AWS environment or account (dev, test, prod...)' },
      { key: 'prod', hint: '"yes" or "no": does it touch production' },
      { key: 'operations', hint: 'the exact AWS operations, for example ecs:RegisterTaskDefinition, ecs:CreateService' },
      { key: 'iam', hint: 'the IAM / least-privilege note: the narrowest permissions the operations need' },
      { key: 'rollback', hint: 'the rollback steps if it goes wrong' },
      { key: 'verification', hint: 'how to verify it worked afterwards' },
    ],
  },
  {
    capability: 'repo.provision',
    fields: [
      { key: 'name', hint: 'the repository name' },
      { key: 'owner', hint: 'the host and owner (organisation or user) it is created under' },
      { key: 'visibility', hint: '"private" unless the ticket says otherwise' },
      { key: 'purpose', hint: 'why it is created' },
      { key: 'initialContent', hint: 'what the first commit holds' },
      { key: 'branchProtection', hint: 'the branch protection to apply (it is applied LAST)' },
      { key: 'noSecrets', hint: 'confirm no secret goes into the content (say "none" and where secrets live instead)' },
    ],
  },
  {
    capability: 'repo.workflow',
    fields: [
      { key: 'secrets', hint: 'which secrets the workflow touches ("none" if none)' },
      { key: 'permissions', hint: 'the least `permissions:` block it needs, and which permissions it touches' },
      { key: 'triggers', hint: 'what triggers it (push, pull_request, schedule...), and on which branches' },
    ],
  },
  {
    capability: 'db.migration',
    fields: [
      { key: 'backup', hint: 'the backup or snapshot taken before it runs' },
      { key: 'reversible', hint: '"yes" or "no": can it be undone' },
      { key: 'downMigration', hint: 'the down-migration, or why there is none' },
      { key: 'dataLoss', hint: '"yes" or "no", then a statement of what data could be lost' },
      { key: 'stagedRollout', hint: 'the staged rollout: deprecate first, drop later' },
      { key: 'verification', hint: 'how to verify it afterwards' },
    ],
  },
  {
    capability: 'itsm.write',
    fields: [
      { key: 'record', hint: 'which ITSM record is written' },
      { key: 'why', hint: 'why it is written' },
      { key: 'consent', hint: 'confirm the write goes through the person\'s consent' },
    ],
  },
  {
    capability: 'jira.write',
    fields: [
      { key: 'record', hint: 'which Jira issue or record is written' },
      { key: 'why', hint: 'why it is written' },
      { key: 'consent', hint: 'confirm the write goes through the person\'s consent' },
    ],
  },
];

export const playbookFor = (capability: string): Playbook | undefined => PLAYBOOKS.find((p) => p.capability === capability);

/** The required fields of `capability` that `fields` lacks or leaves empty. A capability with no playbook needs none. */
export function missingFields(capability: string, fields: Readonly<Record<string, string>> | undefined): string[] {
  const pb = playbookFor(capability);
  return pb ? pb.fields.filter((f) => !(fields?.[f.key] ?? '').trim()).map((f) => f.key) : [];
}

/** What the Planner is shown: every playbook and its required fields. Deterministic. */
export function playbooksPrompt(): string {
  return PLAYBOOKS.map((p) => `- ${p.capability}: ${p.fields.map((f) => `${f.key} (${f.hint})`).join('; ')}`).join('\n');
}

/** Paths a database migration lives under (a migrations folder, Alembic versions, Flyway, Liquibase). */
export const isMigrationPath = (p: string): boolean => /(^|\/)(migrations?|migrate|alembic\/versions|flyway|liquibase)\//i.test(p.trim().split(String.fromCharCode(92)).join('/'));
