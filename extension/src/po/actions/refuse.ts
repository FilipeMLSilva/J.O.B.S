// A handler throws this to refuse in plain words; `PoActionRegistry.invoke` turns it into a result. Its own leaf module so that the
// registry and the action list can both import it without a require cycle.

import type { PoRefusal } from './types.js';

export class PoRefuse extends Error {
  constructor(
    readonly refusal: PoRefusal,
    message: string,
  ) {
    super(message);
  }
}
