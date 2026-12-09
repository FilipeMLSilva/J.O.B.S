// The ticket's text as research reads it, from a Jira issue (What / Why / edge cases / ACCs under the description's headings, the Acceptance Criteria field
// when the site has one) or from a Create draft. Pure; no `vscode`.

import { fieldText } from '../../live/acceptanceField.js';
import { stripProvenanceMarker } from '../../provenance/marker.js';
import { parseSections } from '../../po/cockpit/detail.js';
import type { TicketDraft } from '../../po/create/model.js';
import type { JiraRawIssue } from '../../jira/types.js';
import type { PoTicketText } from './types.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const bullets = (s: string): string[] => s.split(/\r?\n/).map((l) => l.replace(/^\s*(?:[-*#]+|\d+[.)])\s*/, '').trim()).filter(Boolean);

export function ticketTextFromIssue(key: string, raw: JiraRawIssue, acFieldIds: readonly string[] = [], lifecycleLabels: readonly string[] = []): PoTicketText {
  const f = obj(raw['fields']);
  const text = stripProvenanceMarker(str(f['description'])).replace(/\\([\][(){}*_+#!|`~^-])/g, '$1').trim();
  const sec = parseSections(text);
  const acText = acFieldIds.map((id) => fieldText(f[id]).trim()).find(Boolean) ?? '';
  const parent = str(obj(f['parent'])['key']);
  const lifecycle = new Set(lifecycleLabels.map((l) => l.toLowerCase()));
  const labels = (Array.isArray(f['labels']) ? (f['labels'] as unknown[]).map(str) : []).filter(Boolean);
  const comps = Array.isArray(f['components']) ? (f['components'] as unknown[]).map((c) => str(obj(c)['name'])).filter(Boolean) : [];
  return {
    key,
    project: str(obj(f['project'])['key']) || key.replace(/-\d+$/, ''),
    title: str(f['summary']),
    what: sec.what || (sec.why || sec.edge || sec.accs ? sec.rest : text),
    why: sec.why,
    accs: bullets(acText || sec.accs),
    edgeCases: bullets(sec.edge),
    ...(comps.length > 0 ? { components: comps } : {}),
    ...(parent ? { epic: parent } : {}),
    classificationSet: comps.length > 0 || !!parent || labels.some((l) => !lifecycle.has(l.toLowerCase())),
    // the edge cases the ticket lists are read as settled: a ticket in Jira has no per-case mark, and the Refine by Devs tag is its own label
    edgeStates: bullets(sec.edge).map(() => 'settled' as const),
    ...(labels.some((l) => lifecycle.has(l.toLowerCase()) && /refine/i.test(l)) ? { refineByDevs: true } : {}),
  };
}

export function ticketTextFromDraft(d: TicketDraft): PoTicketText {
  return {
    key: d.id,
    project: d.project,
    title: d.title,
    what: d.what,
    why: d.why,
    accs: d.accs.map((a) => a.text),
    edgeCases: d.edgeCases.map((e) => e.text),
    intentConfirmed: d.intentConfirmed,
    classificationSet: !!d.classification.priority || d.classification.components.length > 0 || d.classification.labels.length > 0 || !!d.classification.epic,
    edgeStates: d.edgeCases.map((e) => e.state),
    refineByDevs: d.edgeCases.some((e) => e.state === 'inconclusive'),
    ...(d.classification.components && d.classification.components.length > 0 ? { components: [...d.classification.components] } : {}),
  };
}
