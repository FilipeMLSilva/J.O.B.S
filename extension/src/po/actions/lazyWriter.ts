// Item 1: the one Jira writer is built on FIRST USE, from deps captured at activation, so a Developer Jira action works before the cockpit (or any PO surface) has opened.
// `poJiraWriter()` used to read a variable that `registerPoActions` set deep into its setup; now it asks this holder, which builds the same single instance on demand.

export interface LazyHolder<T> {
  /** The instance; built on the first call (the factory runs once). Undefined only until `arm` has been given a factory. */
  get(): T | undefined;
  /** Gives the holder its factory (activation). Re-arming drops an instance built from an older factory. */
  arm(factory: () => T): void;
}

export function lazyHolder<T>(): LazyHolder<T> {
  let factory: (() => T) | undefined;
  let value: T | undefined;
  return {
    get: () => {
      if (value === undefined && factory) value = factory();
      return value;
    },
    arm: (f) => {
      factory = f;
      value = undefined;
    },
  };
}
