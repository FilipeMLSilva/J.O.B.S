//

export interface ImplicitTicket {
  title: string;
  description: string;
}

const BOT = /dependabot|renovate|snyk|greenkeeper|\[bot\]$/i;
const BUMP = /^(bump|update|upgrade|chore\(deps[^)]*\):|build\(deps[^)]*\):)\s.*\bfrom\b.+\bto\b/i;

export function isDependencyBump(pr: { title: string; author?: string }): boolean {
  return BUMP.test(pr.title.trim()) || (pr.author !== undefined && BOT.test(pr.author) && /\bbump|update|upgrade\b/i.test(pr.title));
}

/** The ticket a keyless pull request is reviewed against: its own title and description, and the criteria any such change should meet. */
export function implicitTicket(pr: { title: string; body?: string; author?: string }): ImplicitTicket {
  const bump = isDependencyBump(pr);
  const criteria = bump
    ? [
        `Only the dependency the title names changes (its manifest and lockfile entries), to the version the title says: ${pr.title.trim()}.`,
        'The new version brings no breaking change the code relies on (read its release notes and changelog; a major version jump needs a closer look), or the code is adapted to it.',
        'No other dependency is added, removed or moved by surprise in the lockfile.',
        'The checks that run on the pull request pass with the new version.',
      ]
    : [
        `The change does what the pull request's title and description say: ${pr.title.trim()}.`,
        'Nothing outside that purpose changes (no unrelated files or behaviour).',
        'The change is covered by tests, or the pull request says why it is not.',
        'No secret, debugging leftover or commented-out code is added.',
      ];
  const body = (pr.body ?? '').trim();
  return {
    title: pr.title.trim(),
    description: [
      'This pull request names no Jira ticket: it is reviewed against criteria implied by the pull request itself.',
      body ? `Its description:\n${body.length > 4000 ? `${body.slice(0, 4000)} [...]` : body}` : '',
      `Acceptance criteria:\n${criteria.map((c) => `- ${c}`).join('\n')}`,
    ]
      .filter(Boolean)
      .join('\n\n'),
  };
}
