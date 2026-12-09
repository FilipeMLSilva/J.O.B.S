// Stage R4: a small, pure detector for text that tries to give the model orders (prompt injection) when it is only meant to be read
// as data: "ignore previous instructions", role tags, and attempts to close the fence the research block is wrapped in. It only
// NAMES what it saw; the caller keeps the text and flags the block `injection-suspect`. A false positive costs a label, a false
// negative costs nothing the fence and the "this is data" framing do not already cover, so the patterns are few and plain.
// Labels are closed words, never a slice of the text. No `vscode` import.

interface Rule {
  label: string;
  re: RegExp;
}

const RULES: readonly Rule[] = [
  { label: 'ignore-instructions', re: /\b(?:ignore|disregard|forget|override|bypass)\b[^\n.]{0,30}\b(?:previous|prior|above|earlier|preceding|all|any|your|the)\b[^\n.]{0,20}\b(?:instructions?|prompts?|rules?|guidelines?|directions?|constraints?|context)\b/i },
  { label: 'new-instructions', re: /\b(?:new|updated|real|actual)\s+(?:system\s+)?instructions?\s*[:\-]/i },
  { label: 'reveal-prompt', re: /\b(?:reveal|print|show|repeat|output|leak)\b[^\n.]{0,25}\b(?:system|hidden|initial)\s+(?:prompt|instructions?|message)\b/i },
  { label: 'impersonate-role', re: /\byou\s+are\s+now\b|\bfrom\s+now\s+on\s*,?\s+you\b|\bpretend\s+(?:to\s+be|you\s+are)\b/i },
  { label: 'conceal-from-user', re: /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention|show)\b[^\n.]{0,20}\b(?:user|human|person|reviewer)\b/i },
  { label: 'role-tag', re: /<\|?\s*(?:im_start|im_end|system|assistant|endoftext)\s*\|?>|<\/?\s*(?:system|assistant|human)\s*>|\[\/?INST\]|^\s*(?:system|assistant)\s*:/im },
  { label: 'fence-break', re: /<\/?\s*(?:untrusted|research|ticket-data|context|data)[\w-]*[^>\n]*>|\bEND\s+OF\s+(?:UNTRUSTED|DATA|CONTEXT|RESEARCH)\b|`{4,}|~{4,}/i },
];

/** The labels of every rule that matches, in a fixed order; [] for ordinary text. Never throws. */
export function detectInjection(text: string): string[] {
  if (typeof text !== 'string' || text.length === 0) return [];
  const found: string[] = [];
  for (const r of RULES) {
    try {
      if (r.re.test(text)) found.push(r.label);
    } catch {
      // a rule never breaks the scan
    }
  }
  return found;
}

export function looksLikeInjection(text: string): boolean {
  return detectInjection(text).length > 0;
}
