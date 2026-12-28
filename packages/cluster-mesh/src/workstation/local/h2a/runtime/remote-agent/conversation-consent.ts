/** Adapt the local share stores to the read-only conversation gate. */
import { join } from "node:path";
import { createRegistry, probeRoot, readRoot } from "../../../../conversation/adapters/registry.js";
import type { Binding, Cli } from "../../../../conversation/adapters/contract.js";
import { ClaudeMetadataUnreadable } from "../../../../conversation/claude-session.js";
import type { CaptureSource } from "../../../../conversation/handoff.js";
import { matchesClaude, transcriptProof, type FindClaude } from "./resume-shares.js";
import type { RemoteNativeSessionSnapshot } from "./catalogue-watch.js";
import { checkStores } from "../../../../conversation/read-gate.js";
import {
  isSidExcluded, parseExclusionsFile, resolveExclusionsFilePath, resolveExclusionsLockPath,
  type ExclusionsLocationOptions
} from "./exclusions.js";
import { isRemoteControlEnabled, isRemoteControlKilledByEnv } from "./flag.js";
import { resolveShareServingStatePath } from "./serving-state.js";
import { captureBindingProof, captureShareIdentity } from "./launch-share.js";
import {
  parseShareAllowlistFile, resolveShareAllowlistFilePath, resolveShareMode, SHARE_MODE_OPT_IN, type ShareTriple
} from "./share-allowlist.js";

export async function isConversationAllowed(input: ExclusionsLocationOptions & ShareTriple & {
  readonly root: string;
  readonly shareRevision: string;
  readonly aliases?: readonly string[];
  readonly tool?: Cli | null;
  readonly owner?: RemoteNativeSessionSnapshot;
  readonly source?: CaptureSource | null;
  readonly finishedSummary?: true;
  readonly findClaude?: FindClaude;
}): Promise<boolean> {
  if (!isRemoteControlEnabled(input.env) || isRemoteControlKilledByEnv(input.env) ||
      resolveShareMode(input.env) !== SHARE_MODE_OPT_IN) return false;
  const tool = input.tool === undefined ? "claude" : input.tool;
  const source = input.source;
  if (!tool) return false;
  let proof = source && "cli" in source && input.owner ? captureBindingProof(source, input.owner) : undefined;
  let expectedClaude: string | undefined;
  const check = () => checkStores({
    share: resolveShareAllowlistFilePath(input), exclusion: resolveExclusionsFilePath(input),
    lock: resolveExclusionsLockPath(input), serving: resolveShareServingStatePath(input.root),
    kill: join(input.root, "remote-control", "kill")
  }, (share, exclusion) => {
    const entry = parseShareAllowlistFile(share)?.entries.find(item => item.sid === input.sid);
    if (!entry || entry.incarnation !== input.incarnation || entry.hostGeneration !== input.hostGeneration ||
        entry.shareRevision !== input.shareRevision || entry.liveChatRevision !== input.shareRevision ||
        entry.historyRevision !== input.shareRevision) return false;
    expectedClaude = entry.claudeProof;
    if (tool !== "claude" ? entry.captureConsent?.tool !== tool ||
        (proof !== undefined && entry.captureConsent.proof !== proof) : entry.captureConsent !== undefined) return false;
    const excluded = exclusion === null ? { version: 2 as const, entries: [] } : parseExclusionsFile(exclusion);
    return excluded !== null && !isSidExcluded(excluded, input.sid, [...input.aliases ?? [], ...entry.priorSids ?? []]);
  });
  if (!await check()) return false;
  if (tool === "claude") {
    if (source && "cli" in source) return false;
    if (source && expectedClaude && transcriptProof(source) !== expectedClaude) return false;
    if (input.finishedSummary) return !!source;
    if (!expectedClaude && !source) return true;
    if (!input.owner) return false;
    const expected = expectedClaude;
    try {
      return await matchesClaude(input.owner, input.env ?? process.env, input.findClaude, source, expected) &&
        await check() && expectedClaude === expected;
    } catch (error) {
      if (error instanceof ClaudeMetadataUnreadable && (!await check() || expectedClaude !== expected)) return false;
      throw error;
    }
  }
  if (!input.owner || input.finishedSummary || (source && (!("cli" in source) || source.cli !== tool))) return false;
  proof = await captureProof(tool, input.sid, input.owner, input.shareRevision, source);
  return proof !== undefined && await check();
}

/** Prove the selected reader against the same root and revision used on watch. */
export async function captureProof(tool: Exclude<Cli, "claude">, sid: string,
  owner: RemoteNativeSessionSnapshot, revision: string, sampled?: Binding | null): Promise<string | undefined> {
  if (!owner.pid || owner.status !== "running") return;
  const identity = captureShareIdentity({ sid, generation: owner.generation, incarnation: owner.incarnation }, revision);
  try {
    const root = await readRoot(sid, identity, owner.pid);
    const adapter = await createRegistry()(tool);
    if (!root || !adapter) return;
    const result = await probeRoot(adapter, root, sampled ?? null, AbortSignal.timeout(1500));
    if (result.state !== "bound") return;
    return captureBindingProof(result.binding, owner);
  } catch { return; }
}
