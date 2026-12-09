// The names of the PO chat tools, in a leaf module (the chat offers them in PO mode; the declarations are in package.json).
import { PO_ACTIONS } from './actions.js';
import { toolNameOf } from './registry.js';

export const PO_TOOL_NAMES: readonly string[] = PO_ACTIONS.map((d) => toolNameOf(d.id));
