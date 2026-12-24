/**
 * Session opt-in allowlist — default-deny, bound to the exact triple
 * `(sid, hostGeneration, incarnation)` (MONDAY.md r3b `§4.3.4`, BRIEF §5).
 *
 * Stored beside `exclusions.json` under the same `<configDir>/remote-control/`
 * directory: `share-allowlist.json` (0600, v1 terminal, v2 live or v3 history, atomic rename under
 * the SHARED `.exclusions.lock` used by `off` / `on`). Directory mode is 0700.
 *
 * A missing file means an empty allowlist: nothing is shared. A corrupt or
 * unreadable file fails closed with `share-allowlist-unavailable`.
 *
 * r3b owner decision (`OC-S4`): an entry carries no isolation hash. Any local
 * session of the owner can be opted in; exclusions remain an additional deny.
 */


export { mintShareRevision, setShareOptIn, shareStoreStamp, type ShareOptInResult } from '../local/h2a/runtime/remote-agent/share-allowlist.js';
export { clearShareOptIn, revokeAllShareOptIns, type ShareAllowlistOptions,
  type ShareOptOutResult, type ShareRevokeAllResult } from '../local/h2a/runtime/remote-agent/share-allowlist.js';
export { withShareGateDecision, readShareOptInTuple } from '../local/h2a/runtime/remote-agent/share-allowlist.js';
export { readShareAllowlist, readShareOptIn, resolveShareAllowlistFilePath, resolveShareMode,
  type ShareAllowlistReadResult, SHARE_MODE_OPT_IN, SHARE_ALLOWLIST_FILENAME } from '../local/h2a/runtime/remote-agent/share-allowlist.js';


export interface StoredShareOptInEntry {
  readonly sid: string;
  readonly hostGeneration: string;
  readonly incarnation: string;
  readonly optedInAt: string;
  /**
   * Fresh 128-bit base64url value minted on every successful opt-in (BRIEF
   * r4 §5.3). A channel, lease or frame bound to a previous revision is
   * invalid the moment a new one is written.
   */
  readonly shareRevision: string;
  readonly liveChatRevision?: string;
  readonly historyRevision?: string;
}

export interface StoredShareAllowlistFile {
  readonly version: 1 | 2 | 3;
  readonly entries: readonly StoredShareOptInEntry[];
}

export interface ShareTriple {
  readonly sid: string;
  readonly hostGeneration: string;
  readonly incarnation: string;
}

export type ShareGateFailureReason =
  | "excluded"
  | "stale-incarnation"
  | "stale-share-revision"
  | "share-mode-not-opt-in"
  | "share-allowlist-unavailable";

export type ShareGateResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: ShareGateFailureReason;
    };

/** The gate's answer, in the vocabulary the terminal bridges already speak. */
export type ShareGateDecision = ShareGateResult;

/** Exact triple match: same `sid`, same host generation, same incarnation. */
export function isShareOptedIn(file: StoredShareAllowlistFile, triple: ShareTriple): boolean {
  return file.entries.some(
    (e) =>
      e.sid === triple.sid &&
      e.hostGeneration === triple.hostGeneration &&
      e.incarnation === triple.incarnation
  );
}

/**
 * Does the store hold the entry's exact triple? `triple` carries the
 * `hostGeneration` name the store uses; the catalogue calls the same value
 * `generation`.
 */
export function isShareEntryOptedIn(file: StoredShareAllowlistFile, triple: ShareTriple): boolean {
  return isShareOptedIn(file, triple);
}

/**
 * Gate for one `term.*` record: an exact triple match is allowed; a `sid`
 * that is listed under another generation or incarnation answers
 * `stale-incarnation`; nothing else is shared.
 */
export function validateAgainstAllowlist(
  file: StoredShareAllowlistFile | null,
  triple: ShareTriple
): ShareGateResult {
  if (file === null) return { allowed: false, reason: "share-allowlist-unavailable" };
  if (isShareOptedIn(file, triple)) return { allowed: true };
  if (file.entries.some((e) => e.sid === triple.sid)) {
    return { allowed: false, reason: "stale-incarnation" };
  }
  return { allowed: false, reason: "stale-incarnation" };
}
