import type * as Real from "../accountkey.ts";

/** Stands in for web/accountkey.ts in the sample: there is no account and no key. */
const none = async () => undefined;
export const configureAccountKey: typeof Real.configureAccountKey = () => {};
export const onAccountChange: typeof Real.onAccountChange = () => {};
export const browserSigner = none, openNotice = none, githubKey = none, currentInbox = none, currentRevocations = none, proofFor = none, checkDeviceAccount = none;
export const accountDevices: typeof Real.accountDevices = async () => ({ devices: [], removed: [] });
export const retireGone: typeof Real.retireGone = async () => {};
export const syncAccount: typeof Real.syncAccount = async () => false;
export const localState = async () => ({ supported: true, trusted: false, hasRoot: false });
