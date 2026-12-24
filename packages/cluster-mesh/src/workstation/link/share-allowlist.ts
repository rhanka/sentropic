// Both public entry points operate on the same store. Keep the link's
// exports explicit so the internal parser stays behind the store API.
export {
  SHARE_ALLOWLIST_FILENAME, SHARE_MODE_OPT_IN,
  clearShareOptIn, isShareEntryOptedIn, isShareOptedIn, mintShareRevision,
  readShareAllowlist, readShareOptIn, readShareOptInTuple,
  resolveShareAllowlistFilePath, resolveShareMode, revokeAllShareOptIns,
  setShareOptIn, shareStoreStamp, validateAgainstAllowlist, withShareGateDecision,
  type ShareAllowlistOptions, type ShareAllowlistReadResult,
  type ShareGateDecision, type ShareGateFailureReason, type ShareGateResult,
  type ShareOptInResult, type ShareOptOutResult, type ShareRevokeAllResult,
  type ShareTriple, type StoredShareAllowlistFile, type StoredShareOptInEntry,
} from '../local/h2a/runtime/remote-agent/share-allowlist.js';
