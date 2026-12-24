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

import {
  existsSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolveExclusionsDir, type ExclusionsLocationOptions } from "./exclusions.js";
import { parseShareAllowlistFile } from '../local/h2a/runtime/remote-agent/share-allowlist.js';

export { mintShareRevision, setShareOptIn, shareStoreStamp, type ShareOptInResult } from '../local/h2a/runtime/remote-agent/share-allowlist.js';
export { clearShareOptIn, revokeAllShareOptIns, type ShareAllowlistOptions,
  type ShareOptOutResult, type ShareRevokeAllResult } from '../local/h2a/runtime/remote-agent/share-allowlist.js';
export { withShareGateDecision, readShareOptInTuple } from '../local/h2a/runtime/remote-agent/share-allowlist.js';

export const SHARE_MODE_OPT_IN = "opt-in" as const;
export const SHARE_ALLOWLIST_FILENAME = "share-allowlist.json";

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

export type ShareAllowlistReadResult =
  | { readonly ok: true; readonly file: StoredShareAllowlistFile }
  | { readonly ok: false; readonly reason: "share-allowlist-unavailable"; readonly message: string };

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

/**
 * BRIEF §3 "Startup rules": `H2A_REMOTE_SHARE_MODE=opt-in` behavior is
 * required and there is no permissive default.
 *
 * `opt-in` is therefore the only mode this build implements, and it is what
 * every environment resolves to — including an unset one. The parameter is kept
 * so a caller reads the mode through this single function instead of the
 * environment, which is what makes "no other mode" checkable rather than
 * aspirational.
 */
export function resolveShareMode(env: Readonly<Record<string, string | undefined>> = process.env): typeof SHARE_MODE_OPT_IN {
  return SHARE_MODE_OPT_IN;
}

export function resolveShareAllowlistFilePath(options: ExclusionsLocationOptions = {}): string {
  return join(resolveExclusionsDir(options), SHARE_ALLOWLIST_FILENAME);
}

function readShareAllowlistUnlocked(filePath: string): ShareAllowlistReadResult {
  if (!existsSync(filePath)) {
    return { ok: true, file: { version: 1, entries: [] } };
  }
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (err) {
    return {
      ok: false,
      reason: "share-allowlist-unavailable",
      message: `share-allowlist-unavailable: cannot read the allowlist (${
        err instanceof Error ? err.message : String(err)
      })`
    };
  }
  const parsed = parseShareAllowlistFile(raw);
  if (!parsed) {
    return {
      ok: false,
      reason: "share-allowlist-unavailable",
      message: "share-allowlist-unavailable: allowlist file is corrupt or unsupported"
    };
  }
  return { ok: true, file: parsed };
}

export function readShareAllowlist(options: ExclusionsLocationOptions = {}): ShareAllowlistReadResult {
  return readShareAllowlistUnlocked(resolveShareAllowlistFilePath(options));
}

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
 * The `sid` and the exact native identity of its current opt-in, read under
 * the shared lock. A `sid` that is not opted in answers `undefined`.
 */
export function readShareOptIn(
  input: ExclusionsLocationOptions & { readonly sid: string }
): StoredShareOptInEntry | undefined {
  const current = readShareAllowlistUnlocked(resolveShareAllowlistFilePath(input));
  if (!current.ok) return undefined;
  return current.file.entries.find((e) => e.sid === input.sid);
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
