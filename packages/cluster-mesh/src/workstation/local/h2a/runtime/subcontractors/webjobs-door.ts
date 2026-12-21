/**
 * Everything the door needs that is NOT the door itself: the immutable process
 * identity, the stdin and registry guards, and the AD-1 §1-§6 grant gate.
 *
 * Split out of `webjobs-cli.ts` so the door stays readable on its own (r4 §3.2,
 * AD-1 §7); the exported surface is exactly what `webjobs-cli.ts` calls.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Stats } from "node:fs";

// PORT-EDGE: inject (P8)
import { deriveWebjobSigner, webjobGrantAdmits } from "@sentropic/h2a-runtime/subcontractors/webjobs-auth";
// PORT-EDGE: inject (P8)
import type { WebjobSignedRequestV1 } from "@sentropic/h2a-runtime/subcontractors/webjobs-auth";
// PORT-EDGE: inject (P8)
import { readProcessIdentity } from "@sentropic/h2a-runtime/subcontractors/webjobs-proc";
// PORT-EDGE: inject (P8)
import { foldWebjobs, jobIdFor, scopedKeyFor } from "@sentropic/h2a-runtime/subcontractors/webjobs";
// PORT-EDGE: inject (P8)
import type { ProcessIdentity, WebjobMutation } from "@sentropic/h2a-runtime/subcontractors/webjobs";

import { withLockSync } from "../local-files/locks.js";
import type { LocalStore } from "../local-files/store.js";
import { localStorePaths } from "../local-files/paths.js";
import { readGrants, subcontractorPaths } from "./grants.js";
import { Refusal } from "./webjobs-cli-verbs.js";

type SubcontractorPaths = ReturnType<typeof subcontractorPaths>;

/**
 * The immutable 3-tuple `(bootId, pid, pidStartTime)` a registration captures
 * (r2 §0.3), read through the increment 7 `/proc` reader. An unreadable pid, a
 * host that cannot name its boot, or one running under a different boot than the
 * caller's has no identity here.
 */
export function procIdentityOf(bootId: string | undefined, pid: number): ProcessIdentity | undefined {
  if (bootId === undefined) return undefined;
  const live = readProcessIdentity(pid);
  return live === undefined || live.bootId !== bootId ? undefined : { bootId, pid, pidStartTime: live.pidStartTime };
}

/**
 * The stdin EOF guard (r2 §2.3): a call that inherits a pipe is refused before
 * any verb runs, so a caller's prompt text can never ride into a web-job
 * argument. An absent stdin (an embedded call) is not a pipe and passes.
 */
export function requireEofStdin(stdin: { read: () => Buffer | null } | undefined): void {
  if (stdin !== undefined && stdin.read() !== null) throw new Refusal(64, "stdin is not at EOF");
}

/**
 * QA-3 §3 same-UID gate: enrolment is only proof of ownership if nobody else
 * could have written it. The registry the door reads must belong to this uid and
 * be closed to group and world, because the store creates it `0775`/`0664` and
 * any other account could then append a key that reads as "enrolled" for an
 * instance that is not the caller's.
 */
export function requireOwnedRegistry(root: string, ownerUid: () => number): void {
  const uid = ownerUid();
  const registry = localStorePaths(root).registry;
  for (const path of [registry, join(registry, "instances.jsonl"), join(registry, "keys.jsonl")]) {
    let info: Stats | undefined;
    try { info = lstatSync(path, { throwIfNoEntry: false }); } catch { throw new Refusal(65, "the enrollment registry is unreadable"); }
    /* An absent file carries no enrollment, so it can smuggle none. */
    if (info === undefined) continue;
    if (info.uid !== uid || (info.mode & 0o077) !== 0) throw new Refusal(77, "the enrollment registry is not this uid's own");
  }
}

/** The admission deps `requireGrant` judges a caller with, read under the lock. */
interface GrantGate { read: () => ReturnType<typeof readGrants>; nowMs: number; bootId: string | undefined }

/**
 * The OUTER lock of the order `grants.lock` -> `webjobs.jsonl.lock` (AD-1 §1-§2).
 * Its own file in its own directory, so the label `withLockSync` logs names the
 * grants lock and never the journal one.
 */
export const grantsLockPath = (paths: SubcontractorPaths) => join(paths.dir, "grants.lock");

/**
 * AD-1 §3-§6, the grant gate, called with `grants.lock` already held. The grants
 * journal is read HERE and a journal that does not verify fails CLOSED, never
 * open: `readGrants` throws on a corrupt line, an unverifiable signature or an
 * absent pin, and every one of those answers `77`.
 *
 * §4: the key is judged as the store sees it. `listInstanceKeys` already subtracts
 * a `revoked` key, so a revoked one reaches no mutation at all.
 *
 * §5-§6: the grant is resolved for `(payload.agentUuid, payload.keyId)` and the
 * scope comes from the regime. A registration must hold the exact scope it would
 * record. A mutation on a KNOWN key must hold the scope that key's own record
 * carries — the fold's live record or its retained tombstone, never the caller's
 * word. Anything else needs at least one active `webjob.report*` grant, and is
 * refused `77` before the writer could answer `65` and name which keys exist.
 */
export function requireGrant(store: LocalStore, paths: SubcontractorPaths, request: WebjobSignedRequestV1,
  mutation: WebjobMutation, gate: GrantGate): void {
  const { agentUuid, keyId } = request.payload;
  /* §4: the store subtracts a `revoked` key, so an enrolment the store does not
     list is either revoked or never enrolled. Both are `77`. */
  const active = store.listInstanceKeys(request.payload.instance)
    .map(pem => deriveWebjobSigner(pem)).some(signer => signer.agentUuid === agentUuid && signer.keyId === keyId);
  if (!active) throw new Refusal(77, "the key is not active on this instance");
  const scopedKey = scopedKeyFor(agentUuid, mutation.key);
  const jobId = jobIdFor(scopedKey);
  /* The regime's scope: the one a registration records, or the one a KNOWN key's
     record carries. The fold writes nothing, so this stays a read. */
  const snapshot = mutation.authScope === undefined ? foldWebjobs(paths.root, { nowMs: gate.nowMs, bootId: undefined }) : undefined;
  const recorded = snapshot === undefined ? undefined
    : snapshot.records.get(jobId)?.authScope ?? snapshot.tombstones.get(jobId)?.authScope;
  /* §3/§6: the journal read and the regime live in `webjobGrantAdmits`, so the pane,
     the sweep and this door judge a caller by one function, never three. */
  const admitted = webjobGrantAdmits({ read: gate.read, agentUuid, keyId,
    required: mutation.authScope ?? recorded, atMs: gate.nowMs });
  if (!admitted) throw new Refusal(77, "an active owner-signed webjob.report grant is required");
}

/**
 * The locked mutation (AD-1 §1-§2): `grants.lock` is taken BEFORE anything reads
 * the grant journal or touches the webjobs one, so the writer is told "held"
 * because it really is. `observe` reads both states rather than asserting them:
 * `outer` comes from `withLockSync`'s own callback, `writerToldHeld` from what
 * the writer was handed, so the seam cannot report a lock nobody took.
 */
export function withGrantsLock(store: LocalStore, gate: GrantGate, request: WebjobSignedRequestV1,
  mutation: WebjobMutation, lock: { observe?: (state: { outer: boolean; writerToldHeld: boolean }) => void },
  // PORT-EDGE: inject (P8)
  commit: (store: LocalStore) => ReturnType<typeof import("@sentropic/h2a-runtime/subcontractors/webjobs").commitWebjob>) {
  const paths = subcontractorPaths(store);
  let outer = false, writerToldHeld = false;
  const result = withLockSync(grantsLockPath(paths), () => {
    outer = true;
    lock.observe?.({ outer, writerToldHeld });
    requireGrant(store, paths, request, mutation, gate);
    const committed = commit(store);
    writerToldHeld = true;
    lock.observe?.({ outer, writerToldHeld });
    return committed;
  });
  return result;
}
