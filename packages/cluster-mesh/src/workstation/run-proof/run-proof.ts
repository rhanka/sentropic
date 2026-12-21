// Remote V6 increment 15 · Run proof (DESIGN §3 Q, local half).
// Launch, process birth, native sid/generation/incarnation and provider session/thread form one execution
// tuple, keyed by a local secret into a stable, opaque runId. Every proof, resolution and post-wait recheck
// re-reads the trusted local sources; unavailable, incomplete or malformed evidence refuses. Pairing (Q) is later.
import { createHmac, timingSafeEqual } from "node:crypto";
import { types } from "node:util";
export interface AgentProcessIdentity { readonly bootId: string; readonly pidNamespace: string; readonly pid: number; readonly startTime: number; }
/**
 * Minimal structural subset of h2a `provider-evidence.ts`
 * (`ReturnType<typeof observe>`): only `launchId` and `agentProcessIdentity`
 * are read here via `Pick`, so callers must not assume full field parity with
 * h2a's richer evidence record.
 */
export interface ProviderEvidence { readonly launchId: string; readonly agentProcessIdentity: AgentProcessIdentity; }
import type { RemoteNativeInventoryReader } from "../link/catalogue-watch.js";
import { nativeCatalogueSid } from "../shared/wire-ids.js";

const TEXT = ["launchId", "bootId", "pidNamespace", "sid", "generation", "incarnation", "providerSession", "providerThread"] as const;
const INT = ["pid", "startTime"] as const;
const FIELDS = [...TEXT, ...INT].sort();
const RUN_ID = /^run_[A-Za-z0-9_-]{43}$/;
const SAME_EXECUTION = [["launchId"], ["bootId", "pidNamespace", "pid"], ["sid"]] as const; // any shared key = one execution

export type RunTuple = { readonly [K in typeof TEXT[number]]: string } & { readonly [K in typeof INT[number]]: number };
export type RunRefusal = {
  readonly ok: false;
  readonly reason: "malformed-evidence" | "run-not-live" | "run-changed" | "unknown-run" | "ambiguous-run";
};
export type RunProof = { readonly ok: true; readonly runId: string; readonly tuple: RunTuple };

/** One live provider, as the trusted local adapter (directProvider) observed it. */
export interface ProviderRunObservation {
  readonly evidence: Pick<ProviderEvidence, "launchId" | "agentProcessIdentity">;
  readonly nativeId: string; readonly providerSession: string; readonly providerThread: string;
}
export interface RunSources {
  readonly readNativeInventory: RemoteNativeInventoryReader;
  readonly readProviderRuns: () => Promise<{ readonly complete: boolean; readonly runs: readonly ProviderRunObservation[] }>;
}

const refuse = (reason: RunRefusal["reason"]): RunRefusal => ({ ok: false, reason });

function tupleOf(value: unknown): RunTuple | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join() !== FIELDS.join()) return undefined;
  for (const key of TEXT) {
    const v = record[key];
    if (typeof v !== "string" || !v.trim() || v.length > 256 || /[\u0000-\u001f\u007f]/.test(v)) return undefined;
  }
  for (const key of INT) if (!Number.isSafeInteger(record[key]) || (record[key] as number) <= 0) return undefined;
  return Object.fromEntries(FIELDS.map((key) => [key, record[key]])) as RunTuple;
}

function idOf(key: Uint8Array, tuple: RunTuple): string {
  if (key.length < 32) throw new Error("run-proof key must be at least 32 bytes");
  const mac = createHmac("sha256", key).update(JSON.stringify(FIELDS.map((f) => tuple[f]))).digest("base64url");
  return `run_${mac}`;
}

// Both sides are format-checked first, so the buffers always have equal length.
const sameId = (a: string, b: string) => RUN_ID.test(a) && RUN_ID.test(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** A fresh copy of own data slots 0..length-1: no caller method, prototype, proxy trap or accessor is trusted. */
function plainCopy<T>(a: readonly T[] | undefined): T[] | undefined {
  if (!Array.isArray(a) || types.isProxy(a)) return undefined;
  const out: T[] = [];
  for (let i = 0; i < a.length; i++) { const d = Object.getOwnPropertyDescriptor(a, i); if (!d || !("value" in d)) return undefined; out[i] = d.value; }
  return out;
}

/** Fresh live tuples, or undefined when any source is unavailable, incomplete, sparse or array-like. */
async function observeRuns(sources: RunSources): Promise<unknown[] | undefined> {
  try {
    const [inventory, providers] = await Promise.all([sources.readNativeInventory({}), sources.readProviderRuns()]);
    const sessions = plainCopy(inventory?.sessions), runs = plainCopy(providers?.runs);
    if (inventory?.complete !== true || providers?.complete !== true || !sessions || !runs) return undefined;
    const tuples = runs.map((run) => {
      const owners = sessions.filter((s) => s.id === run.nativeId);
      const p = run.evidence?.agentProcessIdentity;
      if (owners.length !== 1 || owners[0]!.status !== "running" || !p) return undefined;
      return { launchId: run.evidence.launchId, bootId: p.bootId, pidNamespace: p.pidNamespace, pid: p.pid, startTime: p.startTime,
        sid: nativeCatalogueSid(owners[0]!.id), generation: owners[0]!.generation, incarnation: owners[0]!.incarnation,
        providerSession: run.providerSession, providerThread: run.providerThread };
    });
    return tuples.some((t) => !t) ? undefined : tuples;
  } catch { return undefined; }
}

const project = (t: RunTuple, keys: readonly string[]) => JSON.stringify(keys.map((k) => t[k as keyof RunTuple]));
/** A complete, well-formed inventory where no two claims name one execution. */
function inventoryOf(candidates: unknown): RunTuple[] | RunRefusal {
  if (!Array.isArray(candidates)) return refuse("malformed-evidence");
  const tuples = Array.from(candidates, tupleOf);
  if (tuples.some((t) => !t)) return refuse("malformed-evidence");
  for (const keys of SAME_EXECUTION) {
    const seen = new Set((tuples as RunTuple[]).map((t) => project(t, keys)));
    if (seen.size !== tuples.length) return refuse("ambiguous-run");
  }
  return tuples as RunTuple[];
}

/** Exactly one current candidate must carry the runId; never by partial match. Private: live inventories only. */
function resolveRun(key: Uint8Array, runId: unknown, candidates: unknown): RunProof | RunRefusal {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return refuse("malformed-evidence");
  const tuples = inventoryOf(candidates);
  if (!Array.isArray(tuples)) return tuples;
  const hits = tuples.filter((t) => sameId(idOf(key, t), runId));
  return hits.length === 1 ? { ok: true, runId, tuple: hits[0]! } : refuse("unknown-run");
}

/** The launch pins and a fresh live observation of the same process must agree on every member. */
export async function proveLiveRun(key: Uint8Array, pinned: unknown, sources: RunSources): Promise<RunProof | RunRefusal> {
  const launch = tupleOf(pinned);
  if (!launch) return refuse("malformed-evidence");
  const runId = idOf(key, launch);
  const observed = await observeRuns(sources);
  const tuples = observed ? inventoryOf(observed) : refuse("run-not-live");
  if (!Array.isArray(tuples)) return tuples;
  const live = tuples.find((t) => project(t, SAME_EXECUTION[1]) === project(launch, SAME_EXECUTION[1]));
  if (!live) return refuse("run-not-live");
  if (FIELDS.some((f) => live[f] !== launch[f])) return refuse("run-changed");
  return { ok: true, runId, tuple: launch };
}

/** Resolve a runId against a fresh live inventory only. */
export async function resolveLiveRun(key: Uint8Array, runId: unknown, sources: RunSources): Promise<RunProof | RunRefusal> {
  const observed = await observeRuns(sources);
  return observed ? resolveRun(key, runId, observed) : refuse("run-not-live");
}

/** Run one wait, then re-read the sources: the result is used only if the execution is unchanged. */
export async function awaitLiveRun<T>(key: Uint8Array, proof: RunProof, wait: () => Promise<T>,
  sources: RunSources): Promise<{ readonly ok: true; readonly runId: string; readonly value: T } | RunRefusal> {
  const value = await wait();
  const again = await proveLiveRun(key, proof.tuple, sources);
  return !again.ok ? again : sameId(again.runId, proof.runId) ? { ok: true, runId: again.runId, value } : refuse("run-changed");
}
