/** Adapt the local share stores to the read-only conversation gate. */
import { join } from "node:path";
import { createRegistry, probeRoot, readRoot } from "../../../../conversation/adapters/registry.js";
import type { Adapter, Binding, Cli, Probe, Source } from "../../../../conversation/adapters/contract.js";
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
    return await matchesClaude(input.owner, input.env ?? process.env, input.findClaude, source, expected) &&
      await check() && expectedClaude === expected;
  }
  if (!input.owner || input.finishedSummary || (source && (!("cli" in source) || source.cli !== tool))) return false;
  proof = await captureProof(tool, input.sid, input.owner, input.shareRevision, source);
  return proof !== undefined && await check();
}

export type CaptureTool = Exclude<Cli, "claude">;
export const CAPTURE_TOOLS: readonly CaptureTool[] = ["codex", "gemini", "agy", "vibe", "muse", "opencode"];
export const BUSY = "busy";
export const UNVERIFIED = "cannot be verified";

const MISSING: Readonly<Record<Exclude<Probe["state"], "bound">, string>> = {
  absent: "no open file", ambiguous: "several conversations", unsupported: "other version",
  refused: UNVERIFIED, changed: BUSY, ended: BUSY
};

function missing(tool: CaptureTool, state: Exclude<Probe["state"], "bound">): string {
  // For these tools the registry gives one answer to both cases.
  if (state === "unsupported" && (tool === "muse" || tool === "agy")) return "other version or no open file";
  if (state === "unsupported" && (tool === "gemini" || tool === "opencode")) return "no proof from its launcher";
  return MISSING[state];
}

/** A conversation found in its live process, or why there is none. */
export type CaptureFinding =
  | { readonly proof: string; readonly unreadable: () => Promise<string | undefined> }
  | { readonly missing: string };

/** Open the reader and read its first page on this workstation only. Nothing is kept or sent. */
async function readOnce(adapter: Adapter, binding: Binding): Promise<string | undefined> {
  const signal = AbortSignal.timeout(3000);
  let source: Source | undefined;
  try {
    source = await adapter.open(binding, signal);
    const { items } = await source.snapshot();
    if (!items.length || items.some(item => item.kind !== "gap")) return;
  } catch { /* The same answer as a page with nothing readable. */ }
  finally { await source?.close().catch(() => undefined); }
  return signal.aborted ? BUSY : "too large or in an unknown form";
}

/** Prove the selected reader against the same root and revision used on watch. */
export async function findCapture(tool: CaptureTool, sid: string,
  owner: RemoteNativeSessionSnapshot, revision: string, sampled?: Binding | null): Promise<CaptureFinding> {
  if (!owner.pid || owner.status !== "running") return { missing: UNVERIFIED };
  const identity = captureShareIdentity({ sid, generation: owner.generation, incarnation: owner.incarnation }, revision);
  let signal: AbortSignal | undefined;
  try {
    const root = await readRoot(sid, identity, owner.pid);
    const adapter = await createRegistry()(tool);
    if (!root || !adapter) return { missing: UNVERIFIED };
    signal = AbortSignal.timeout(1500);
    const result = await probeRoot(adapter, root, sampled ?? null, signal);
    if (result.state !== "bound") return { missing: missing(tool, result.state) };
    const { binding } = result;
    return {
      proof: captureBindingProof(binding, owner),
      // The file of a working session can change during one reading.
      unreadable: async () => await readOnce(adapter, binding) && await readOnce(adapter, binding)
    };
  } catch { return { missing: signal?.aborted ? BUSY : UNVERIFIED }; }
}

export async function captureProof(...input: Parameters<typeof findCapture>): Promise<string | undefined> {
  const found = await findCapture(...input);
  return "proof" in found ? found.proof : undefined;
}
