// Jira's refusal of a create often names ONE field the create screen cannot take ("The field Severity is not available for defects in the
// Checkout component."). A plain Retry then fails the same way, so the card offers "Create without <field>" first. Pure, `vscode`-free.

const PATTERNS: readonly RegExp[] = [
  /\bThe field ['"“]?([A-Za-z][\w /-]{0,40}?)['"”]? (?:is not available|is not on the appropriate screen|cannot be set|can not be set|is not editable)/i,
  /\bField ['"“]([^'"”]{1,40})['"”] cannot be set/i,
  /\b([A-Za-z][\w /-]{0,40}?) is not available for\b/i,
  /\bFor field ['"“]?([A-Za-z][\w /-]{0,40}?)['"”]?,/i,
];

/** The field Jira's refusal names as one that cannot be set, or undefined when it names none. */
export function fieldNamedIn(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  for (const re of PATTERNS) {
    const m = re.exec(reason);
    const name = m?.[1]?.replace(/^(?:the|a)\s+/i, '').trim();
    if (name && name.length > 1) return name.charAt(0).toUpperCase() + name.slice(1);
  }
  return undefined;
}

/** The system fields a create can leave out of the form and say in the description instead. */
export const FORM_FIELDS = ['priority', 'labels', 'components', 'epic', 'epic link'] as const;
