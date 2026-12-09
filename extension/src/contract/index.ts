export { CAPABILITIES, SLOT_IDS, WRITE_CAPABILITIES, isCapability } from './types.js';
export type { ActionContract, Capability, Finding, Limits, RunCtx, Schema, SchemaResult, SlotId } from './types.js';
export { CATALOGUE, SESSION_TOOLS, buildCatalogue, coverageGaps } from './catalogue.js';
export type { CatalogueEntry, CoverageGaps, EntryKind } from './catalogue.js';
export { UnknownCapabilityError, checkCapabilities, toolNamesFor, toolsFor } from './resolver.js';
