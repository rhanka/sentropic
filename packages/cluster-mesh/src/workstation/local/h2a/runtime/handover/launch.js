import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { digest } from './wire.js';
import {
  prepareAuthority,
  currentIdentity,
  ownerLiveness,
  observeProcess,
  readMarkerObservation,
  probeOwnerHealth,
  evictUnresponsiveOwnerLocked,
  centralMcpPing,
  resolvePingPolicy
} from './admission.js';
import { acquirePreclaim } from './authority.js';
import { classifyDurableProcFrame } from './proc-identity.js';
import { starterPlan } from './selection.js';
import { readState, publishState, replaceState, StateIncarnationChangedError } from './state.js';
import { reserveSuccessorAttempt, recordSuccessor, failSuccessor, markSuccessorFailed } from './successor.js';
import { isolateCentralSystemdScope } from './central-scope.js';

export const CENTRAL_MAX_OLD_SPACE_ENV = 'H2A_CENTRAL_MAX_OLD_SPACE_MB';
export const CENTRAL_MAX_OLD_SPACE_DEFAULT_MB = 1024;
const CENTRAL_MAX_OLD_SPACE_MIN_MB = 256, CENTRAL_MAX_OLD_SPACE_MAX_MB = 4096;

/**
 * V8 old-space cap of the central, in MB. The override is a plain decimal
 * integer within [256, 4096]. A rejected override never blocks a start: the
 * default applies and the rejection is reported in the startup log.
 * @param {Record<string, string | undefined>} [environment]
 */
export function centralMaxOldSpaceMb(environment = process.env) {
  const raw = environment?.[CENTRAL_MAX_OLD_SPACE_ENV];
  if (raw === undefined || raw === '') return { mb: CENTRAL_MAX_OLD_SPACE_DEFAULT_MB, source: 'default' };
  const mb = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : NaN;
  if (!(mb >= CENTRAL_MAX_OLD_SPACE_MIN_MB && mb <= CENTRAL_MAX_OLD_SPACE_MAX_MB)) {
    return { mb: CENTRAL_MAX_OLD_SPACE_DEFAULT_MB, source: 'default', rejected: String(raw).slice(0, 32) };
  }
  return { mb, source: 'env' };
}

/** @param {*} options */
export async function launchCentral({ directory, root, installation, physicalPrefix, fallbackEntry, environment, kind = 'shim', allowSpawn = true, onSpawn, logPath, probeOptions, evictionOptions, scopeOptions, stderr, handoverFrom, startupBudgetMs, acquirePreclaim: acquirePreclaimFn = acquirePreclaim }) {
  const identity = currentIdentity();
  const authority = await prepareAuthority({ directory, root, physicalPrefix: installation?.canonicalPrefix ?? physicalPrefix, frame: identity });
  let plan, child, ticket, startupLog, candidate;
  const stateDirectory = authority.stateDirectory;
  const slotPath = join(stateDirectory, 'startup-reservation.json');
  const pingFn = probeOptions?.ping ?? centralMcpPing;
  // Reuse ping and unresponsive verdict share one load-aware budget.
  const pingPolicy = resolvePingPolicy(probeOptions);
  const observeMarkerUnlocked = () => {
    try { return readMarkerObservation(authority.domain.canonicalMarkerLocation); }
    catch (error) {
      if (error.code === 'ENOENT' || error.message === 'marker_compare_failed') return undefined;
      throw error;
    }
  };
  const tryReuseLiveMarker = async () => {
    const observed = observeMarkerUnlocked();
    if (!observed) return undefined;
    if (observed.value.prefixId && observed.value.prefixId !== authority.domain.prefixId) {
      throw new Error('foreign_installation_authority');
    }
    if (ownerLiveness(observed.value, identity) !== 'alive') return undefined;
    const ping = await pingFn(observed.value.endpoint, pingPolicy.pingTimeoutMs).catch(() => ({ kind: 'ambiguous' }));
    return ping.kind === 'generation' && ping.generation === observed.value.generation
      ? { reused: true, marker: observed.value } : undefined;
  };
  if (!handoverFrom) {
    const live = await tryReuseLiveMarker();
    if (live) return live;
  }
  if (!allowSpawn) {
    throw Object.assign(
      new Error('memory_central_deployment_managed: h2a.memory is configured; auto-start of unbound h2a mcp-central-serve is refused (start the central via its deployment host launcher)'),
      { code: 'memory_central_deployment_managed' }
    );
  }
  let waitDeadline = Date.now() + (startupBudgetMs ?? 10_000);
  const hasLiveReservation = () => {
    try {
      const slot = readState(slotPath, 'startupReservation');
      if (slot && ['RESERVED', 'STARTING'].includes(slot.value.state)) {
        const holder = slot.value.candidateIdentity ?? slot.value.starterIdentity;
        if (ownerLiveness({ processIdentity: holder }, identity) === 'alive') return true;
      }
    } catch (error) {
      if (error instanceof StateIncarnationChangedError) return true;
      throw error;
    }
    const marker = observeMarkerUnlocked();
    return Boolean(marker && ownerLiveness(marker.value, identity) === 'alive');
  };
  const waitForReservation = async () => {
    while (Date.now() < waitDeadline) {
      const live = await tryReuseLiveMarker();
      if (live) return live;
      try {
        const slot = readState(slotPath, 'startupReservation');
        if (slot && ['RESERVED', 'STARTING'].includes(slot.value.state)) {
          const holder = slot.value.candidateIdentity ?? slot.value.starterIdentity;
          if (ownerLiveness({ processIdentity: holder }, identity) === 'dead') return undefined;
        } else if (!slot || slot.value.state === 'FAILED') return undefined;
      } catch (error) {
        if (!(error instanceof StateIncarnationChangedError)) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return undefined;
  };
  let deferReason;
  for (;;) {
  if (deferReason && Date.now() >= waitDeadline) throw new Error(deferReason);
  let lock;
  try { lock = await acquirePreclaimFn(authority.domain, identity, authority.lockKey, classifyDurableProcFrame); }
  catch (error) {
    const isEaddr = error.cause?.code === 'EADDRINUSE';
    const isLiveReserved = error.message === 'startup_reserved' && hasLiveReservation();
    if (isEaddr && !handoverFrom && Date.now() >= waitDeadline) throw new Error('central_start_in_progress', { cause: error });
    if (handoverFrom || (!isEaddr && !isLiveReserved) || Date.now() >= waitDeadline) throw error;
    if (isLiveReserved) deferReason = 'startup_reserved';
    const live = await tryReuseLiveMarker();
    if (live) return live;
    await new Promise(resolve => setTimeout(resolve, 25));
    continue;
  }
  let nextDeferReason;
  locked: try {
    plan = starterPlan({ installation, directory: stateDirectory, kind, fallbackEntry });
    const marker = readMarkerObservation(authority.domain.canonicalMarkerLocation);
    // An unmanaged successor replaces a live source that declared STANDBY; the
    // successor itself re-verifies that proof under preclaim before swapping.
    if (handoverFrom && marker?.value.generation !== handoverFrom.sourceGeneration) throw new Error('handover_source_not_standby');
    if (marker && !handoverFrom) {
      if (marker.value.prefixId && marker.value.prefixId !== authority.domain.prefixId) {
        throw new Error('foreign_installation_authority');
      }
      const probeStartedAt = Date.now();
      const probe = await probeOwnerHealth(authority.domain.canonicalMarkerLocation, marker, authority, probeOptions, true);
      if (probe.status === 'healthy') return { reused: true, marker: probe.marker };
      if (probe.status === 'starting') { nextDeferReason = 'startup_reserved'; break locked; }
      if (probe.status === 'unknown') throw new Error('owner_liveness_unknown');
      if (probe.status === 'unresponsive') {
        // A caller-pinned ping budget carries into the final confirmation ping;
        // the load-scaled probe timeout never does, so the eviction stays
        // bounded. Explicit eviction options still win.
        // The eviction happens before `startupLog` is resolved, so name the file
        // explicitly: a relauncher's stderr is not a durable record.
        const evicted = await evictUnresponsiveOwnerLocked(authority, marker, {
          probePolicy: probe.effective,
          probeSilence: probe.silence,
          ...(probe.effective?.scaled === false ? { finalPingTimeoutMs: probe.effective.pingTimeoutMs } : {}),
          ...evictionOptions,
          logPath: evictionOptions?.logPath ?? ((typeof logPath === 'function' ? logPath() : logPath) || join(directory, 'mcp-central.log'))
        });
        if (!evicted.evicted && evicted.reason === 'healthy' && evicted.marker) {
          return { reused: true, marker: evicted.marker };
        }
        if (!evicted.evicted && evicted.reason === 'generation_changed' && evicted.marker) {
          const fresh = readMarkerObservation(authority.domain.canonicalMarkerLocation);
          if (fresh) {
            const recheck = await probeOwnerHealth(authority.domain.canonicalMarkerLocation, fresh, authority, probeOptions, false);
            if (recheck.status === 'healthy') return { reused: true, marker: recheck.marker };
            if (recheck.status === 'starting') { nextDeferReason = 'startup_reserved'; break locked; }
            if (recheck.status !== 'dead') throw new Error('central_start_in_progress');
          }
        }
      }
      // Probe and eviction time is not reservation-wait time: exclude it from
      // waitDeadline so load-aware probe defaults (> 10 s) still allow the
      // post-eviction spawn, while preserving explicit startupBudgetMs: 0.
      waitDeadline += Math.max(0, Date.now() - probeStartedAt);
    }
    const owner = readState(join(stateDirectory, 'component-control.json'), 'componentControl');
    if (owner?.value.ownerState === 'ACTIVE') {
      if (handoverFrom) throw new Error('handover_source_not_standby');
      const liveness = ownerLiveness({ processIdentity: owner.value.ownerIdentity }, identity);
      if (liveness !== 'dead') throw new Error(liveness === 'alive' ? 'owner_alive' : 'owner_liveness_unknown');
    }
    const old = readState(slotPath, 'startupReservation');
    if (old && ['RESERVED', 'STARTING'].includes(old.value.state)) {
      const holder = old.value.candidateIdentity ?? old.value.starterIdentity;
      const liveness = ownerLiveness({ processIdentity: holder }, identity);
      if (liveness === 'alive') {
        if (handoverFrom) throw new Error('startup_reserved');
        nextDeferReason = 'startup_reserved';
        break locked;
      }
      if (liveness !== 'dead') throw new Error('candidate_liveness_unknown');
      if (!old.value.candidateIdentity) throw new Error('spawn_outcome_unknown');
    }
    if (!handoverFrom && Date.now() >= waitDeadline) throw new Error(deferReason ?? 'startup_budget_exhausted');
    if (plan.reservation && !['READY', 'ABORTED'].includes(plan.reservation.state)) {
      const tx = plan.reservation;
      if (tx.source.processIdentity.bootId !== identity.bootId) throw new Error("transaction_boot_changed");
      const sourceLiveness = tx.state === 'STOPPED' ? 'dead' : ownerLiveness({ processIdentity: tx.source.processIdentity }, identity);
      const candidateLiveness = tx.successorReservation.candidateIdentity ? ownerLiveness({ processIdentity: tx.successorReservation.candidateIdentity }, identity) :
        tx.state === 'STARTING' ? 'unknown' : 'dead';
      ticket = reserveSuccessorAttempt(plan.transactionPath, { sourceLiveness, candidateLiveness,
        selectionEpoch: plan.selection.selectionEpoch, targetManifestDigest: plan.selection.manifestDigest, paused: false });
    }
    const slot = { schemaVersion: 1, revision: (old?.value.revision ?? 0) + 1, starterIdentity: identity,
      candidateIdentity: null, entrypoint: plan.entrypoint, createdAt: Date.now(), state: 'RESERVED' };
    const reserved = old ? replaceState(slotPath, slot, 'startupReservation', old) : publishState(slotPath, slot, 'startupReservation');
    startupLog = (typeof logPath === 'function' ? logPath() : logPath) || join(directory, 'mcp-central.log');
    const log = fs.openSync(startupLog, 'a', 0o600);
    const heap = centralMaxOldSpaceMb(environment);
    try {
      try {
        fs.writeSync(log, `h2a mcp-central: V8 old-space cap ${heap.mb} MB (${heap.source}${heap.rejected === undefined ? '' :
          `; ignored ${CENTRAL_MAX_OLD_SPACE_ENV}=${JSON.stringify(heap.rejected)}, expected an integer within ${CENTRAL_MAX_OLD_SPACE_MIN_MB}..${CENTRAL_MAX_OLD_SPACE_MAX_MB}`})\n`);
      } catch { /* best-effort log diagnostic */ }
      child = spawn(process.execPath, [`--max-old-space-size=${heap.mb}`, plan.entrypoint, 'mcp-central-serve', '--root', root,
        '--runtime-base', dirname(directory), '--auto-start', ...(ticket ? ['--handover-id', ticket.handoverId,
          '--transaction-epoch', String(ticket.transactionEpoch), '--successor-attempt', String(ticket.attempt)] : []),
          ...(handoverFrom ? ['--handover-from', handoverFrom.sourceGeneration, '--unmanaged-handover-id', handoverFrom.handoverId] : [])],
        { detached: true, cwd: environment.HOME, env: environment, stdio: ['ignore', log, log] });
      await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    } catch (error) {
      replaceState(slotPath, { ...slot, revision: reserved.value.revision + 1, state: 'FAILED' }, 'startupReservation', reserved);
      if (ticket) failSuccessor(plan.transactionPath, ticket, 'spawn_failed', 'dead');
      throw error;
    } finally { fs.closeSync(log); }
    const proc = observeProcess(child.pid);
    if (!Number.isSafeInteger(proc.startTime)) throw new Error('candidate_identity_unknown');
    candidate = { ...identity, pid: child.pid, startTime: proc.startTime };
    replaceState(slotPath, { ...slot, revision: reserved.value.revision + 1, candidateIdentity: candidate, state: 'STARTING' }, 'startupReservation', reserved);
    if (ticket) recordSuccessor(plan.transactionPath, ticket, candidate);
    child.unref();
  } finally { await lock.release(); }
  deferReason = nextDeferReason;
  if (!deferReason) break;
  const waited = await waitForReservation();
  if (waited) return waited;
  if (Date.now() >= waitDeadline) throw new Error(deferReason);
  }
  // Scope placement is best-effort. It can wait on the user bus, while the
  // recorded candidate needs the preclaim to publish its ready marker.
  if (ownerLiveness({ processIdentity: candidate }, identity) === 'alive') {
    const generationToken = `${ticket ? `t${ticket.transactionEpoch}-a${ticket.attempt}-` : ''}${child.pid}-${randomUUID().slice(0, 8)}`;
    const scopeResult = await isolateCentralSystemdScope(child.pid, {
      environment,
      generation: generationToken,
      ...(scopeOptions ?? {})
    });
    try { fs.appendFileSync(startupLog, `${scopeResult.message}\n`, { mode: 0o600 }); } catch { /* best-effort log diagnostic */ }
    if (!scopeResult.isolated && environment?.H2A_MCP_CENTRAL_QUIET_SCOPE_FALLBACK !== '1') {
      try { (stderr ?? process.stderr).write(`${scopeResult.message}\n`); } catch { /* best-effort fallback diagnostic */ }
    }
    onSpawn?.(child, scopeResult);
    const budget = startupBudgetMs ?? plan.manifest?.startupWaitBudgetMs ?? 10_000, deadline = Date.now() + budget;
    while (Date.now() < deadline) {
      const marker = observeMarkerUnlocked();
      try {
        const slot = readState(slotPath, 'startupReservation');
        const transactionReady = !ticket || readState(plan.transactionPath, 'componentTransaction')?.value.state === 'READY';
        if (marker?.value.pid === child.pid && marker.value.state === 'ready' && slot?.value.state === 'READY' && transactionReady) {
          const ping = await centralMcpPing(marker.value.endpoint, 800);
          if (ping.kind === 'generation' && ping.generation === marker.value.generation) {
            return { reused: false, marker: marker.value, spawnedPid: child.pid };
          }
        }
      } catch (error) {
        // The candidate can atomically replace either record while we poll
        // without preclaim. Retry that observation within the same budget.
        if (!(error instanceof StateIncarnationChangedError)) throw error;
      }
      if (ownerLiveness({ processIdentity: candidate }, identity) === 'dead') break;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  // A candidate can exit as preclaim is released, before it can publish.
  // Settle that failure through the same locked path as a startup timeout.
  if (ticket) {
    const deadline = Date.now() + 10_000;
    let again;
    while (!again) {
      try { again = await acquirePreclaim(authority.domain, identity, authority.lockKey, classifyDurableProcFrame); }
      catch (error) {
        if (error.cause?.code !== 'EADDRINUSE' || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
    try {
      const tx = readState(plan.transactionPath, 'componentTransaction')?.value;
      if (tx?.state === 'STARTING' && tx.handoverId === ticket.handoverId && tx.transactionEpoch === ticket.transactionEpoch &&
          tx.successorReservation.attempts === ticket.attempt) {
        const liveness = ownerLiveness({ processIdentity: candidate }, identity);
        if (liveness === 'dead') failSuccessor(plan.transactionPath, ticket, 'startup_failed', liveness);
        else markSuccessorFailed(plan.transactionPath, ticket, 'startup_budget_expired_candidate_fenced');
      }
    } finally { await again.release(); }
  }
  throw new Error('successor_startup_failed');
}

export function checkStartupReservation(directory, entrypoint, identity) {
  const path = join(directory, 'startup-reservation.json'), slot = readState(path, 'startupReservation');
  if (!slot || !['RESERVED', 'STARTING'].includes(slot.value.state)) return;
  const candidate = slot.value.candidateIdentity;
  if (!candidate || digest(candidate) !== digest(identity) || slot.value.entrypoint !== entrypoint) throw new Error('startup_reserved');
}
export function markStartupReady(directory, identity) {
  const path = join(directory, 'startup-reservation.json'), slot = readState(path, 'startupReservation');
  if (slot?.value.candidateIdentity && digest(slot.value.candidateIdentity) === digest(identity))
    replaceState(path, { ...slot.value, revision: slot.value.revision + 1, state: 'READY' }, 'startupReservation', slot);
}
