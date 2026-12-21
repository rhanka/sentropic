/**
 * The `h2a subcontractor webjob` seam: five verbs behind one enrolled signature
 * (QA-4 inc 6, r3 §1.2, r4 §2.2/§3.2, CLI contract).
 *
 * Every call arrives as a `WebjobSignedRequestV1` and is verified against a
 * `publicKeyPem` the instance has ENROLLED before any verb runs. The single
 * review found a forgery P0 here, so the door is one function, `authorize`, and
 * no verb reaches the writer without it. Diagnostics are static codes and never
 * echo a rejected value (r2 §2.3 zero-echo rule). The flag surface lives in
 * `webjobs-cli-verbs.ts` so the door stays readable on its own.
 */
// PORT-EDGE: inject (P8)
import { deriveWebjobSigner, enrolledKeyIds, signWebjobRequest,
  verifyWebjobRequest } from "@sentropic/h2a-runtime/subcontractors/webjobs-auth";
// PORT-EDGE: inject (P8)
import type { WebjobSignedRequestV1 } from "@sentropic/h2a-runtime/subcontractors/webjobs-auth";
// PORT-EDGE: inject (P8)
import { sweepExpiredWebjobs } from "@sentropic/h2a-runtime/subcontractors/webjobs-proc";
// PORT-EDGE: inject (P8)
import { commitWebjob } from "@sentropic/h2a-runtime/subcontractors/webjobs";
// PORT-EDGE: inject (P8)
import type { ProcessIdentity } from "@sentropic/h2a-runtime/subcontractors/webjobs";

import { ensureDurableDirectory } from "../identity/durable.js";
import { createLocalStore } from "../local-files/store.js";
import { readGrants, subcontractorPaths } from "./grants.js";
import { Refusal, listBody, mutationFor, parseVerb, primitiveArgs } from "./webjobs-cli-verbs.js";
import { procIdentityOf, requireEofStdin, requireOwnedRegistry, withGrantsLock } from "./webjobs-door.js";

/* The identity reader is the increment 7 seam `cli.ts` wires; it is re-exported
   here so the door module stays the only place that reads `/proc`. */
export { procIdentityOf };

export interface WebjobCliDeps {
  env: NodeJS.ProcessEnv; nowMs: number;
  /** The kernel boot id, or `undefined` on a host without procfs (r2 §5.1.3). */
  bootId: string | undefined;
  /** The live session key pair, or `undefined` when no session signs this call (`77`). */
  resolveSigner: () => { instance: string; privateKeyPem: string } | undefined;
  /** Test seam: inject the envelope a caller would have produced. */
  resolveSigned?: () => WebjobSignedRequestV1;
  /** Test seam: the stdin a guarded call must find at EOF. Absent means "not a pipe". */
  stdin?: { read: () => Buffer | null } | undefined;
  /** The liveness probe the fold and the writer share (increment 7). */
  isAlive?: (proc: ProcessIdentity) => boolean;
  /** Resolve the top-level pid to its immutable identity (increment 7 supersedes the default). */
  procIdentity?: (pid: number) => ProcessIdentity | undefined;
  /** The UID the enrollment files must belong to; the process's own unless a test says otherwise. */
  ownerUid?: () => number;
  /**
   * Test seam (AD-1 §2): told, around the mutation, whether the caller really holds
   * the OUTER `grants.lock` and whether the writer saw it held. The door forwards
   * `withLockSync`'s own state, so the flag cannot be asserted into existence.
   */
  observeGrantsLock?: (state: { outer: boolean; writerToldHeld: boolean }) => void;
}

interface Streams {
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

/**
 * The one door. `payload.root` must be this root, `(agentUuid, keyId)` must name
 * a key ENROLLED for `payload.instance`, and the signature must verify against
 * that enrolled key. A missing session, a mismatched root, an unenrolled pair, a
 * rewritten payload and a forged signature all answer `77`: they are one
 * refusal by construction, not four paths to keep in sync.
 */
function authorize(root: string, request: WebjobSignedRequestV1, enrolled: readonly string[]) {
  const { payload } = request;
  if (payload.root !== root) throw new Refusal(77, "the signature does not bind this root");
  const match = enrolled.map(pem => ({ pem, signer: deriveWebjobSigner(pem) }))
    .find(entry => entry.signer.agentUuid === payload.agentUuid && entry.signer.keyId === payload.keyId);
  if (match === undefined) throw new Refusal(77, "no enrolled key matches this identity");
  if (!verifyWebjobRequest(request, match.pem)) throw new Refusal(77, "the signature does not verify");
  return { agentUuid: payload.agentUuid, keyId: payload.keyId, instance: payload.instance };
}

/** One verb, under the enrolled door. Returns the exit code and writes one JSON line. */
function dispatch(root: string, argv: readonly string[], streams: Streams, deps: WebjobCliDeps): number {
  requireEofStdin(deps.stdin);
  const { verb, values } = parseVerb(argv);
  const session = deps.resolveSigner();
  if (session === undefined) throw new Refusal(77, "no live session signs this call");
  /* The enrollment is only evidence if this uid owns it (QA-3 §3). */
  requireOwnedRegistry(root, deps.ownerUid ?? (() => process.getuid?.() ?? -1));
  const store = createLocalStore({ root, initialize: false });
  const enrolled = store.listInstanceKeys(session.instance);
  if (enrolled.length === 0) throw new Refusal(77, "this instance has no enrolled key");
  const request = deps.resolveSigned?.() ?? signWebjobRequest({ root, subverb: verb, instance: session.instance,
    signer: deriveWebjobSigner(session.privateKeyPem), args: primitiveArgs(values) });
  const identity = authorize(root, request, enrolled);
  if (verb === "list") { streams.stdout.write(`${JSON.stringify(listBody({ root, nowMs: deps.nowMs, bootId: deps.bootId,
    ...(deps.isAlive === undefined ? {} : { isAlive: deps.isAlive }) }, values))}\n`); return 0; }
  /* A registration must name the boot it lives in; a host that cannot say is `65`. */
  if (deps.bootId === undefined) throw new Refusal(65, "no readable boot id");
  const bootId = deps.bootId;
  const pid = values.pid === undefined ? undefined : Number(values.pid);
  /* r3 §1.1 / r4: a pid is 1..4194304, so an out-of-range one is a `64`, not a `65`. */
  if (pid === undefined || !Number.isSafeInteger(pid) || pid < 1 || pid > 4_194_304) {
    throw new Refusal(64, "--pid is out of range");
  }
  const proc = deps.procIdentity?.(pid) ?? procIdentityOf(bootId, pid);
  if (proc === undefined) throw new Refusal(65, "the pid has no readable process identity");
  const mutation = mutationFor(verb, values, identity, proc);
  /* r3 §3.3 sweep, only behind the door and only for a mutation: an unauthenticated
     caller must never be able to grave another instance's jobs stale, and a pure
     read must never write (r2 §5.1.3). */
  sweepExpiredWebjobs(root, { nowMs: deps.nowMs, bootId: deps.bootId,
    ...(deps.isAlive === undefined ? {} : { isAlive: deps.isAlive }) });
  ensureDurableDirectory(subcontractorPaths(store).dir);
  /* AD-1 §1-§2: the gate and the journal append both happen under the OUTER
     `grants.lock`, so the writer is told "held" because it really is. */
  const result = withGrantsLock(store, { read: () => readGrants(subcontractorPaths(store)), nowMs: deps.nowMs,
    bootId },
    request, mutation, { observe: deps.observeGrantsLock ?? (() => {}) },
    () => commitWebjob(root, mutation, { nowMs: deps.nowMs, bootId,
      ...(deps.isAlive === undefined ? {} : { isAlive: deps.isAlive }),
      keyOwner: agentUuid => enrolledKeyIds([{ instance: session.instance, publicKeys: enrolled }]).get(agentUuid) }));
  if (result.code !== 0) throw new Refusal(result.code, "the writer refused the mutation");
  streams.stdout.write(`${JSON.stringify({ ok: true, v: 1, jobId: result.jobId, state: result.state,
    deduped: result.deduped ?? false })}\n`);
  return 0;
}

/** The verbs' entry point. Never throws: every refusal is an exit code. */
export async function runWebjobCli(input: { argv: readonly string[]; root: string; streams: Streams;
  deps: WebjobCliDeps }): Promise<number> {
  try {
    return dispatch(input.root, input.argv, input.streams, input.deps);
  } catch (error) {
    const code = error instanceof Refusal ? error.code : 1;
    input.streams.stderr.write(`h2a subcontractor webjob: ${code}\n`);
    return code;
  }
}
