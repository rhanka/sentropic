/**
 * REVUE PR #691 P0-2: the one place `h2a remote up` builds the native effect
 * boundary.
 *
 * Before this module, `createNativeEffectGate` existed and was tested on its
 * own, `createRemoteUpRunner` took a `runnerAuthority` option nobody supplied,
 * and `TrunkClient.getRunnerAuthority()` returned a value nobody read. The
 * result in production was the opposite of the guarantee the boundary is for:
 * `terminal-input.ts` fell back to `denyAllRunnerAuthority`, so EVERY remote
 * effect was refused -- a dead feature that looked like a wired gate.
 *
 * This module is the wiring, not another gate. It composes the pieces that
 * already exist so that `up`, the runner and the PTY boundary cannot disagree
 * about who authorizes an effect:
 *
 * 1. ONE gate, built from the runner's own store locations after the durable
 *    authority exists. The gate re-reads the record on every check, so the
 *    identity is never a copy a later generation could leave stale. It is
 *    built by `createRunnerEffectGate`, which takes its identity from the
 *    record `ready` published: a gate with no identity can only check that a
 *    record exists, never that it is the link this runner serves under.
 * 2. ONE consumer, the terminal bridge, holding the terminal input that asks
 *    that gate in the same synchronous turn as the PTY dispatch.
 * 3. ONE getter, so a check installed after `up` is honoured and a check
 *    withdrawn is not: the boundary asks `getRunnerAuthority()` each time
 *    rather than keeping the function it saw at construction.
 */

import { readLauncherCaptureEvidence } from "./capture-launcher.js";
import { findClaudeSession } from "../../../../conversation/claude-session.js";
import { createConversationModule } from "../../../../conversation/index.js";
import type { CatalogueProjector } from "./catalogue-watch.js";
import { createLeaseDeadlineClock, readProcUptime, type LeaseDeadlineClock } from "./lease-deadline.js";
import { createRunnerEffectGate } from "./native-effect-gate.js";
import { readPublishedQualifiedClock, type QualifiedClockAnchor } from "./qualified-clock-anchor.js";
import { readBootMs, readRunnerAuthority, type RunnerAuthorityRecord } from "./runner-authority-store.js";
import type { RunnerAuthorityCheck } from "./runner-authority.js";
import type { RunnerAuthorityStoreOptions } from "./runner-authority-store.js";
import { createTerminalBridge, type TerminalBridge, type TerminalBridgeOptions } from "./terminal-bridge.js";
import { createTerminalInput, type TerminalInputOptions } from "./terminal-input.js";
import type { TrunkTerminalConsumer } from "./trunk-client.js";
import { readShareAllowlist } from "./share-allowlist.js";
import { createClaudeInFront, createTypingGuard, createTypingState } from "./typing-guard.js";
import { AttachmentDirectory } from "./file-directory.js";
import { SessionFileStore } from "./file-store.js";

/**
 * The catalogue the bridge reads. In production this is
 * `createCatalogueProjector`; a caller that has none cannot share a session at
 * all, so the wiring refuses to invent one.
 */
export type RemoteUpCatalogue = Pick<
  CatalogueProjector,
  "resolveOpen" | "withShareAllowed" | "onUnavailable"
> & Partial<Pick<CatalogueProjector, "withLiveChatAllowed" | "conversationAllowed" | "catalogueStale" | "captureInstalled">>;

export interface RemoteUpNativeEffectsOptions extends RunnerAuthorityStoreOptions {
  readonly monotonicNow?: () => number;
  /** The store root: link status, kill flag, serving latch, clock anchor. */
  readonly root: string;
  readonly catalogue: RemoteUpCatalogue;
  /** The per-account scope the terminal input logs under. */
  readonly scope: string;
  /** The terminal bridge's own knobs, minus the ones this wiring owns. */
  readonly bridge?: Omit<TerminalBridgeOptions, "catalogue" | "input">;
  /** The terminal input's own knobs, minus the ones this wiring owns. */
  readonly input?: Omit<TerminalInputOptions, "root" | "scope" | "withShareAllowed" | "runnerAuthority">;
  /**
   * Where the boundary reads the current gate. Defaults to the gate this
   * function builds; `up` passes the runner client's
   * `getRunnerAuthority()` so the boundary follows the live link.
   */
  readonly readRunnerAuthority?: () => RunnerAuthorityCheck | undefined;
}

export interface RemoteUpNativeEffects {
  /** The consumer `up` hands to the trunk client. */
  readonly terminalConsumer: TrunkTerminalConsumer;
  /**
   * The same bridge, as a bridge: the runner asks it which channels a `sid`
   * has open so the acknowledgment record of an `off` names them.
   */
  readonly bridge: TerminalBridge;
  /** The check `up` hands to the runner, so both sides share one object. */
  readonly runnerAuthority: RunnerAuthorityCheck;
  /**
   * REVUE DELTA PR #691 E, H6: the per-lease deadline the PTY boundary judges,
   * built from the authority the LAST `ready` published. This is a live
   * binding, not a value: it is re-read on every access, so the clock appears
   * when `ready` publishes an authority and disappears when the link is
   * fenced. `undefined` means no deadline is judged — the honest state, since
   * a deadline that cannot be judged is not one this process can enforce.
   */
  readonly deadlineClock?: LeaseDeadlineClock;
  /** H6/H9: how many leases the boundary still holds. */
  heldLeaseCount(): number;
  /** RA-3b §7.4 / H7: run the continuity check now, without waiting for a tick. */
  checkClockContinuity(): void;
  dispose(): void;
}

/**
 * The per-lease deadline clock, built from what `up` published.
 *
 * REVUE DELTA PR #691 E: without this the boundary's `leaseExpired` answered
 * `false` for every lease, so a controller that obtained a short lease could
 * keep typing for as long as the gate said yes. Both anchors are read from
 * disk, not invented:
 *
 * - the server reading is the record's own `serverNowMs`/`serverBootMs` pair;
 * - the qualified sample and bound come from the matching anchor.
 *
 * Either one missing means `undefined`: a lease whose deadline cannot be judged
 * is one whose expiry this process cannot enforce, and `terminal-input`
 * documents `undefined` as "no deadline is judged" rather than "no deadline".
 *
 * Ready and renewals publish both records. Keep the lease projections and
 * continuity baseline for that link, including when a renewal arrives between
 * a suspend and the next tick.
 */
interface LeaseClockBinding {
  readonly key: string;
  readonly record: RunnerAuthorityRecord;
  readonly anchor: QualifiedClockAnchor;
}

function readLeaseClockBinding(options: RemoteUpNativeEffectsOptions): LeaseClockBinding | null {
  const record = readRunnerAuthority(options);
  if (record.state !== "valid") return null;
  const published = readPublishedQualifiedClock({ root: options.root });
  if (published.state !== "valid") return null;
  const ready = record.record;
  const anchor = published.anchor;
  if (anchor.brokerGeneration !== ready.brokerGeneration || anchor.bootId !== ready.bootId ||
      anchor.trunkId !== ready.trunkId) return null;
  const key = JSON.stringify([ready.brokerGeneration, ready.bootId, ready.trunkId, ready.runnerIncarnation]);
  return { key, record: ready, anchor };
}

function buildLeaseDeadlineClock(
  options: RemoteUpNativeEffectsOptions,
  binding: LeaseClockBinding
): LeaseDeadlineClock {
  return createLeaseDeadlineClock({
    wallNow: () => Date.now(),
    monoNow: () => performance.now(),
    // The same suspend-aware source the authority store judges its own deadline
    // with, so the lease and the authority can never disagree about how much
    // boot time has passed.
    bootNow: () => {
      const read = options.readBootMs ?? (() => readProcUptime()?.bootMs ?? null);
      const bootMs = read();
      if (bootMs === null || !Number.isFinite(bootMs)) throw new Error("boottime-unavailable");
      return bootMs;
    },
    readyServerTimeMs: binding.record.serverNowMs,
    bootWhenAuthWasSentMs: binding.record.serverBootMs,
    monoWhenAuthWasSentMs: performance.now()
  });
}

/**
 * Build the native effect boundary for one `up`.
 *
 * Fail-closed by default: with no published authority the gate denies, and with
 * no gate at all the boundary denies. Nothing here makes an effect possible
 * that the gate would refuse.
 */
export function createRemoteUpNativeEffects(
  options: RemoteUpNativeEffectsOptions
): RemoteUpNativeEffects {
  const gate = createRunnerEffectGate({
    ...options,
    catalogueStale: options.catalogue.catalogueStale?.bind(options.catalogue),
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {})
  });
  // The boundary asks this on every effect, so a gate installed or withdrawn
  // after construction is honoured. While the link names no gate of its own --
  // `cli-up-runner` answers `undefined` for the whole WSS handshake -- the
  // boundary asks the gate `up` built rather than reporting `no-runner-authority`
  // for a session that is merely not yet attached (REVUE DELTA PR #691 B.4).
  const readRunnerAuthority = options.readRunnerAuthority ?? (() => gate);
  // H6: the live lease clock. Re-read on every access, rebuilt when the identity
  // it was built from changed, and `undefined` whenever the record or the anchor
  // is gone — which is what "the link was fenced" looks like from here.
  let boundKey: string | undefined;
  let boundClock: LeaseDeadlineClock | undefined;
  function deadlineClock(): LeaseDeadlineClock | undefined {
    const next = readLeaseClockBinding(options);
    if (next === null || boundKey !== next.key) {
      boundKey = undefined;
      boundClock = undefined;
    }
    if (next === null) return undefined;
    // Two writes publish a renewal. Keep the old history through a split
    // write for this identity, but do not judge a deadline until both agree.
    if (next.anchor.boundExpiresAtMs !== next.record.authorityExpiresAtMs) return undefined;
    if (boundClock === undefined) {
      boundKey = next.key;
      boundClock = buildLeaseDeadlineClock(options, next);
    }
    boundClock.updatePublishedAuthority(next.anchor, next.record.serverNowMs, next.record.serverBootMs);
    return boundClock;
  }

  const grantOf = (sid: string) => {
    const shares = readShareAllowlist(options);
    return shares.ok ? shares.file.entries.find(entry => entry.sid === sid) ?? null : undefined;
  };
  const findClaude = (pid: number) => findClaudeSession(pid, { env: options.env ?? process.env });
  const typingGuard = createTypingGuard({
    claudeInFront: createClaudeInFront(findClaude),
    agreed({ sid }) {
      const grant = grantOf(sid);
      if (grant === undefined) return undefined;
      // Without an agreement there is no chat, and the share gate still decides on the terminal.
      return grant?.captureConsent?.tool ?? (grant?.liveChatRevision === undefined ? null : "claude");
    },
    state: createTypingState({
      claudeProof: ({ sid }) => grantOf(sid)?.claudeProof,
      findClaude,
      installed: async ({ sid, shareRevision }, binding) => shareRevision !== undefined &&
        await options.catalogue.captureInstalled?.(sid, shareRevision, binding) === true
    })
  });

  const runtime = (options.env ?? process.env).XDG_RUNTIME_DIR;
  let fileStore: SessionFileStore | undefined;
  if (runtime) {
    try {
      fileStore = new SessionFileStore(new AttachmentDirectory(runtime), {
        liveShares: () => {
          const shares = readShareAllowlist(options);
          return shares.ok ? new Map(shares.file.entries.map(entry => [entry.sid, entry.shareRevision])) : null;
        },
        shareAt: (sid, generation, incarnation) => {
          const share = grantOf(sid);
          if (share?.hostGeneration === generation && share.incarnation === incarnation) return share.shareRevision;
        },
      });
    } catch { /* Invalid or unavailable private runtime directory. */ }
  }

  const input = createTerminalInput({
    ...(options.input ?? {}),
    root: options.root,
    scope: options.scope,
    ...(options.configDir !== undefined ? { configDir: options.configDir } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    readDeadlineClock: deadlineClock,
    fileStore,
    typingGuard,
    withLiveChatAllowed: options.catalogue.withLiveChatAllowed?.bind(options.catalogue),
    withShareAllowed: (sid, enqueue, frame) =>
      options.catalogue.withShareAllowed(sid, enqueue, frame),
    runnerAuthority: (request, identity) => {
      const current = readRunnerAuthority() ?? gate;
      // The identity is the one the LIVE link was authenticated as. Without it
      // the built gate is asked about the record as a whole, which is the most
      // it can prove before a `ready` names a generation.
      return identity === undefined ? current(request) : current(request, identity);
    }
  } as TerminalInputOptions);

  const bridge: TerminalBridge = createTerminalBridge({
    readCaptureEvidence: readLauncherCaptureEvidence,
    ...(options.bridge ?? {}),
    catalogue: options.catalogue,
    conversation: options.bridge?.conversation ?? createConversationModule({
      env: options.env ?? process.env,
      readBootMs: () => readBootMs(options),
      monotonicNow: options.monotonicNow
    }),
    input,
    fileStore
  });

  return {
    terminalConsumer: bridge,
    bridge,
    runnerAuthority: gate,
    get deadlineClock() {
      return deadlineClock();
    },
    heldLeaseCount() {
      return input.heldLeaseCount();
    },
    checkClockContinuity() {
      input.checkClockContinuity();
    },
    dispose() {
      bridge.dispose();
    }
  };
}
