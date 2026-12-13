// Remote client boundary (DESIGN-r4-clean section 3.2). Phase A registration
// is offline: it imports no storage SDK and never builds a client. This module
// is the single sanctioned construction point a later lot must use, so a test
// can install a counting factory and prove Lot 1 never constructs one.
export interface SessionArchiveRemoteClient {
  /** Present in later lots only; Lot 1 never calls it. */
  readonly description?: string;
}

export type SessionArchiveRemoteClientFactory = () => SessionArchiveRemoteClient;

let installed: SessionArchiveRemoteClientFactory | null = null;

/** Qualification seam: replaces the factory Lot 1 must never call. */
export const installSessionArchiveRemoteClientFactory = (next: SessionArchiveRemoteClientFactory | null): void => {
  installed = next;
};

/**
 * The only way a remote client can exist. Nothing in Lot 1 calls it, so an
 * accidental wiring fails loudly here instead of reaching the network.
 */
export const sessionArchiveRemoteClient = (): SessionArchiveRemoteClient => {
  if (installed === null) throw new Error('no session archive remote client factory is installed: Lot 1 registration is offline');
  return installed();
};
