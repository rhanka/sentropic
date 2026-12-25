/** Adapt the local share stores to the read-only conversation gate. */
import { join } from "node:path";
import { checkStores } from "../../../../conversation/read-gate.js";
import {
  isSidExcluded, parseExclusionsFile, resolveExclusionsFilePath, resolveExclusionsLockPath,
  type ExclusionsLocationOptions
} from "./exclusions.js";
import { isRemoteControlEnabled, isRemoteControlKilledByEnv } from "./flag.js";
import { resolveShareServingStatePath } from "./serving-state.js";
import {
  parseShareAllowlistFile, resolveShareAllowlistFilePath, resolveShareMode, SHARE_MODE_OPT_IN, type ShareTriple
} from "./share-allowlist.js";

export async function isConversationAllowed(input: ExclusionsLocationOptions & ShareTriple & {
  readonly root: string;
  readonly shareRevision: string;
  readonly aliases?: readonly string[];
}): Promise<boolean> {
  if (!isRemoteControlEnabled(input.env) || isRemoteControlKilledByEnv(input.env) ||
      resolveShareMode(input.env) !== SHARE_MODE_OPT_IN) return false;
  return checkStores({
    share: resolveShareAllowlistFilePath(input), exclusion: resolveExclusionsFilePath(input),
    lock: resolveExclusionsLockPath(input), serving: resolveShareServingStatePath(input.root),
    kill: join(input.root, "remote-control", "kill")
  }, (share, exclusion) => {
    const entry = parseShareAllowlistFile(share)?.entries.find(item => item.sid === input.sid);
    if (!entry || entry.incarnation !== input.incarnation || entry.hostGeneration !== input.hostGeneration ||
        entry.shareRevision !== input.shareRevision || entry.liveChatRevision !== input.shareRevision ||
        entry.historyRevision !== input.shareRevision) return false;
    const excluded = exclusion === null ? { version: 2 as const, entries: [] } : parseExclusionsFile(exclusion);
    return excluded !== null && !isSidExcluded(excluded, input.sid, [...input.aliases ?? [], ...entry.priorSids ?? []]);
  });
}
