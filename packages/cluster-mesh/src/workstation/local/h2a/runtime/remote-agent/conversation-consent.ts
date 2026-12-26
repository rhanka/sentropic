/** Adapt the local share stores to the read-only conversation gate. */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { createRegistry, probeRoot, readRoot } from "../../../../conversation/adapters/registry.js";
import type { Binding, Cli } from "../../../../conversation/adapters/contract.js";
import { claudeProof, type FindClaude } from "./resume-shares.js";
import type { RemoteNativeSessionSnapshot } from "./catalogue-watch.js";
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
  readonly tool?: Cli | null;
  readonly owner?: RemoteNativeSessionSnapshot;
  readonly findClaude?: FindClaude;
}): Promise<boolean> {
  if (!isRemoteControlEnabled(input.env) || isRemoteControlKilledByEnv(input.env) ||
      resolveShareMode(input.env) !== SHARE_MODE_OPT_IN) return false;
  const tool = input.tool === undefined ? "claude" : input.tool;
  if (!tool) return false;
  let proof: string | undefined;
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
    if (!expectedClaude || !input.owner) return true;
    const expected = expectedClaude;
    return await claudeProof(input.owner, input.env ?? process.env, input.findClaude) === expected &&
      await check() && expectedClaude === expected;
  }
  if (!input.owner) return false;
  proof = await captureProof(tool, input.sid, input.owner, input.shareRevision);
  return proof !== undefined && await check();
}

/** Prove the selected reader against the same root and revision used on watch. */
export async function captureProof(tool: Exclude<Cli, "claude">, sid: string,
  owner: RemoteNativeSessionSnapshot, revision: string): Promise<string | undefined> {
  if (!owner.pid || owner.status !== "running") return;
  const identity = JSON.stringify([sid, owner.generation, owner.incarnation, revision]);
  try {
    const root = await readRoot(sid, identity, owner.pid);
    const adapter = await createRegistry()(tool);
    if (!root || !adapter) return;
    const result = await probeRoot(adapter, root, null, AbortSignal.timeout(1500));
    if (result.state !== "bound") return;
    return bindingProof(result.binding, owner);
  } catch { return; }
}

export function bindingProof(binding: Binding, owner: Pick<RemoteNativeSessionSnapshot, "socketPath" | "startedAt">) {
  const { cli, root, pid, start, cwd, nativeId, sourceKey, version } = binding;
  return createHash("sha256").update(JSON.stringify([cli, root.identity, root.pid, root.start, root.uid,
    owner.socketPath, owner.startedAt, pid, start, cwd, nativeId, sourceKey, version])).digest("hex");
}
