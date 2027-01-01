// Whether Flow is the mode in this window, for the parts that stop to ask: in Flow they settle it themselves. The setting alone does not say it: the editor
// refuses to save while the person's settings file has unsaved changes, and Flow is then on in this window only. Pure: the cockpit says it, nobody else.

let shown: () => boolean = () => false;
export const setFlowLive = (on: () => boolean): void => void (shown = on);
export const flowIsLive = (): boolean => shown();
