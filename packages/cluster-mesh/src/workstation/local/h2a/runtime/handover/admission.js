import fs from 'node:fs';
import os from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { dirname, join, basename, resolve } from 'node:path';
import { digest } from './wire.js';
import { validate } from './formats.js';
import { privateDirectory, readState, publishState, replaceState } from './state.js';
import { acquirePreclaim, establishDomain } from './authority.js';
import { readProcessFrame, classifyDurableProcFrame } from './proc-identity.js';
import { readWriterGate, writerDirectory } from './mutation.js';
import { assertTrustedPrefixDirectory } from './upg-trust.js';

const CENTRAL_PING_PATH = '/_h2a-central/ping';
const DEFAULT_PING_TIMEOUT_MS = 1_500;
const DEFAULT_FINAL_PING_TIMEOUT_MS = 1_500;
const TERMINAL_TX_STATES = new Set(['ABORTED', 'READY', 'STOPPED']);

function isLoopbackHost(hostname) {
  return hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function parseLoopbackEndpoint(value) {
  if (!value || typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('H2A_MCP_CENTRAL_ENDPOINT must be a non-empty absolute http URL');
  }
  let endpoint;
  try { endpoint = new URL(value); }
  catch { throw new Error('H2A_MCP_CENTRAL_ENDPOINT must be a non-empty absolute http URL'); }
  if (
    endpoint.protocol !== 'http:' ||
    !isLoopbackHost(endpoint.hostname) ||
    !endpoint.port ||
    Number(endpoint.port) < 1 ||
    Number(endpoint.port) > 65_535 ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error('H2A_MCP_CENTRAL_ENDPOINT must be an absolute http URL with an explicit port');
  }
  return endpoint.href;
}

function errorHasCode(error, expectedCode) {
  let current = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    if (current.code === expectedCode) return true;
    current = current.cause;
  }
  return false;
}

export async function centralMcpPing(endpoint, timeoutMs = DEFAULT_PING_TIMEOUT_MS) {
  const canonicalEndpoint = parseLoopbackEndpoint(endpoint);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new URL(CENTRAL_PING_PATH, canonicalEndpoint), { signal: controller.signal });
    if (!response.ok) return { kind: 'ambiguous' };
    try {
      const body = await response.json();
      return typeof body?.generation === 'string' && body.generation.length > 0
        ? { kind: 'generation', generation: body.generation }
        : { kind: 'ambiguous' };
    } catch {
      return { kind: 'ambiguous' };
    }
  } catch (error) {
    return errorHasCode(error, 'ECONNREFUSED') ? { kind: 'dead' } : { kind: 'ambiguous' };
  } finally {
    clearTimeout(timeout);
  }
}

function sleepMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Scale individual ping budgets on a saturated host.
const SILENCE_MS = 60_000;
const MAX_SILENCE_PROBE_MS = 300_000;
const PING_CLOCK_INTERVAL_MS = 100;
const PING_CLOCK_TOLERANCE_MS = 500;
const BASE_PING_ATTEMPTS = 4;
const BASE_STARTUP_GRACE_MS = 20_000;
const PING_TIMEOUT_MS_PER_LOAD_FACTOR = 3_000;
const PING_TIMEOUT_MS_PER_LOAD_CEILING = 15_000;
const PING_BACKOFF_MS_PER_LOAD_FACTOR = 50;
const PING_BACKOFF_MS_CEILING = 250;
const DEFAULT_CPU_COUNT = 1;
// Hard upper ceilings for programmatic overrides so a misconfigured caller
// cannot stretch failover probes or signal waits indefinitely.
const MAX_PING_TIMEOUT_MS = 30_000;
const MAX_PING_ATTEMPTS = 10;
const MAX_PING_BACKOFF_MS = 5_000;
const MAX_STARTUP_GRACE_MS = 120_000;
const MAX_FINAL_PING_TIMEOUT_MS = 15_000;
const MAX_SIGTERM_WAIT_MS = 10_000;
const MAX_SIGKILL_WAIT_MS = 5_000;
const MAX_POLL_INTERVAL_MS = 1_000;

function boundedInt(value, fallback, min, max) {
  return Number.isSafeInteger(value) && value >= min ? Math.min(max, value) : fallback;
}

/** CPU count the load average is measured against (at least 1). */
export function readCpuCount() {
  const count = os.availableParallelism?.() ?? os.cpus?.().length;
  return Number.isSafeInteger(count) && count > 0 ? count : DEFAULT_CPU_COUNT;
}

/**
 * Default load source: the kernel 1-minute load average (`/proc/loadavg`) and
 * the CPU count it is expressed against. Returns undefined when unavailable so
 * the caller falls back to the base timeouts instead of guessing.
 */
export function readLoadAverage() {
  try {
    const oneMinute = Number(fs.readFileSync('/proc/loadavg', 'utf8').trim().split(/\s+/)[0]);
    return Number.isFinite(oneMinute) && oneMinute >= 0 ? { oneMinute, cpuCount: readCpuCount() } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Load-aware ping policy shared by the health probe and the eviction. The ratio
 * is saturated at 0 (idle host: every base timeout stands, factor 1) and every
 * budget keeps a hard ceiling so a pathologically high load cannot stretch a
 * failover past the operator's patience. Explicit options always win: tests,
 * CI and the supervised path pin their own timings.
 */
export function resolvePingPolicy(options = {}) {
  const { loadSource = readLoadAverage } = options;
  let measured;
  try { measured = loadSource(); } catch { measured = undefined; }
  const oneMinute = measured && Number.isFinite(measured.oneMinute) && measured.oneMinute >= 0 ? measured.oneMinute : null;
  const cpuCount = Number.isSafeInteger(measured?.cpuCount) && measured.cpuCount > 0 ? measured.cpuCount : DEFAULT_CPU_COUNT;
  const ratio = oneMinute === null ? null : oneMinute / cpuCount;
  const factor = ratio === null ? 1 : Math.max(1, ratio);
  const scaled = (value, base, ceiling) => Math.min(ceiling, Math.round(base * value));
  const hasExplicitTimeout = Number.isSafeInteger(options.pingTimeoutMs) && options.pingTimeoutMs > 0;
  const boundedTimeout = hasExplicitTimeout ? Math.min(MAX_PING_TIMEOUT_MS, options.pingTimeoutMs) : undefined;
  const basePingTimeoutMs = boundedTimeout ?? PING_TIMEOUT_MS_PER_LOAD_FACTOR;
  const pingTimeoutMs = boundedTimeout
    ?? scaled(factor, PING_TIMEOUT_MS_PER_LOAD_FACTOR, PING_TIMEOUT_MS_PER_LOAD_CEILING);
  const pingBackoffMs = boundedInt(
    options.pingBackoffMs,
    scaled(factor, PING_BACKOFF_MS_PER_LOAD_FACTOR, PING_BACKOFF_MS_CEILING),
    0,
    MAX_PING_BACKOFF_MS
  );
  return {
    load: ratio,
    loadavg1: oneMinute,
    cpuCount,
    loadFactor: factor,
    scaled: !hasExplicitTimeout,
    basePingTimeoutMs,
    pingTimeoutMs,
    pingAttempts: boundedInt(options.pingAttempts, BASE_PING_ATTEMPTS, 1, MAX_PING_ATTEMPTS),
    pingBackoffMs,
    startupGraceMs: boundedInt(options.startupGraceMs, BASE_STARTUP_GRACE_MS, 1, MAX_STARTUP_GRACE_MS)
  };
}

// performance.now() measures ping time. Wall time detects suspend on systems
// where the monotonic clock stops, and the heartbeat detects a stalled relauncher.
function samplePingClock(last) {
  const tick = performance.now(), wall = Date.now();
  if (!last) return { tick, wall, gaps: 0 };
  const elapsed = tick - last.tick;
  const gap = elapsed > PING_CLOCK_TOLERANCE_MS ||
    Math.abs(wall - last.wall - elapsed) > PING_CLOCK_TOLERANCE_MS;
  return { tick, wall, gaps: last.gaps + Number(gap) };
}

function watchPingClock(last = samplePingClock()) {
  const sample = () => (last = samplePingClock(last));
  const timer = setInterval(sample, PING_CLOCK_INTERVAL_MS);
  timer.unref?.();
  return { sample, close: () => clearInterval(timer) };
}

/**
 * Probe health of an observed marker owner without sending any signal.
 * Combines `/proc` liveness with bounded loopback HTTP pings whose budget
 * scales with the machine load. Only the preclaim holder confirms silence.
 */
export async function probeOwnerHealth(markerPath, observedMarker, authority, options = {}, confirmSilence = false) {
  const {
    ping = centralMcpPing,
    now = () => Date.now()
  } = options;
  const policy = resolvePingPolicy(options);
  const { pingTimeoutMs, pingAttempts, pingBackoffMs, startupGraceMs } = policy;
  // The probe's own duration must never age a young owner past startup grace.
  const probedAtMs = now();
  const marker = observedMarker.value;
  const liveness = ownerLiveness(marker, authority.frame, authority.observe);
  if (liveness === 'dead') return { status: 'dead', marker, effective: policy };
  if (liveness === 'unknown') return { status: 'unknown', marker, effective: policy };

  const expectedRoot = authority.domain?.canonicalRoot;
  const pinned = !policy.scaled || (Number.isSafeInteger(options.pingAttempts) && options.pingAttempts > 0);
  const requireSilence = confirmSilence && !pinned;
  const minimumPings = confirmSilence || pinned ? pingAttempts : 1;
  const clock = watchPingClock();
  const first = clock.sample();
  let silenceSince, silenceMs = 0, pings = 0, last = first, refused = false;
  const elapsed = ({ tick }) => silenceSince === undefined ? 0 : tick - silenceSince;
  const remaining = ({ tick, wall }) => requireSilence
    ? MAX_SILENCE_PROBE_MS - Math.max(tick - first.tick, wall - first.wall) : Infinity;
  const delay = (ms, sample) => requireSilence
    ? Math.max(1, Math.ceil(Math.min(ms, remaining(sample), SILENCE_MS - elapsed(sample)))) : ms;
  try {
  for (;;) {
    const started = clock.sample();
    if (remaining(started) <= 0) throw new Error('owner_probe_deadline_exceeded');
    if (started.gaps !== last.gaps) silenceSince = undefined;
    if (requireSilence && pings >= minimumPings && elapsed(started) >= SILENCE_MS) {
      silenceMs = elapsed(started);
      last = started;
      break;
    }
    let result;
    try {
      result = await ping(marker.endpoint, delay(pingTimeoutMs, started));
    } catch {
      result = { kind: 'ambiguous' };
    }
    if (result.kind === 'generation') {
      if (result.generation === marker.generation) {
        return { status: 'healthy', marker, effective: policy };
      }
      // Another healthy generation responded (B-08): re-read marker immediately
      // and reuse if compatible — never signal a healthy successor.
      try {
        const fresh = readMarkerObservation(markerPath);
        if (
          fresh &&
          fresh.value.generation === result.generation &&
          fresh.value.protocol === 2 &&
          (!expectedRoot || fresh.value.root === expectedRoot)
        ) {
          return { status: 'healthy', marker: fresh.value, effective: policy };
        }
      } catch { /* ignore transient marker read failure */ }
    }
    const finished = clock.sample();
    if (remaining(finished) <= 0) throw new Error('owner_probe_deadline_exceeded');
    refused = result.kind === 'dead';
    if (refused || finished.gaps !== started.gaps) silenceSince = undefined;
    else silenceSince ??= started.tick;
    silenceMs = elapsed(finished);
    last = finished;
    pings++;
    if (pings >= minimumPings) {
      if (ownerIsStarting()) return { status: 'starting', marker, effective: policy };
      if (!requireSilence || refused || silenceMs >= SILENCE_MS) break;
    }
    if (requireSilence) {
      const current = ownerLiveness(marker, authority.frame, authority.observe);
      if (current !== 'alive') return { status: current, marker, effective: policy };
    }
    if (pingBackoffMs > 0) await sleepMs(delay(pingBackoffMs, finished));
  }
  } finally { clock.close(); }

  return { status: 'unresponsive', marker, effective: policy, silence: { silenceMs, pings, last, requireSilence, refused } };

  function ownerIsStarting() {
    const startedAtMs = Date.parse(marker.startedAt);
    if (Number.isFinite(startedAtMs) && probedAtMs - startedAtMs < startupGraceMs) return true;
    const stateDir = authority.stateDirectory ?? marker.stateDirectory ?? dirname(markerPath);
    try {
      const slot = readState(join(stateDir, 'startup-reservation.json'), 'startupReservation')?.value;
      return slot?.state === 'STARTING' && slot.candidateIdentity?.pid === marker.pid &&
        ownerLiveness({ processIdentity: slot.candidateIdentity }, authority.frame, authority.observe) === 'alive';
    } catch { return false; }
  }
}

function defaultCentralLogPath(authority) {
  const dir =
    authority?.directory ??
    (typeof authority?.domain?.canonicalMarkerLocation === 'string'
      ? dirname(authority.domain.canonicalMarkerLocation)
      : undefined) ??
    authority?.stateDirectory;
  return typeof dir === 'string' && dir.length > 0 ? join(dir, 'mcp-central.log') : undefined;
}

/**
 * A relauncher lives for seconds and its stderr is captured nowhere durable: an
 * eviction reported only there is invisible after the fact (the incident that
 * lost pid 3293006). `logPath` is the same file the central itself appends to,
 * so the eviction keeps its place in the central's history.
 * @param {string | (() => string) | undefined} logPath
 * @param {string} line
 */
function recordEvictionLog(logPath, line) {
  try {
    const file = typeof logPath === 'function' ? logPath() : logPath;
    if (!file) return;
    fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
  } catch { /* the stderr line below remains the record of last resort */ }
}

/**
 * Unique eviction owner. Caller MUST already hold `acquirePreclaim`.
 * Enforces O(1) transaction & writer-gate guards (0 reads of operation-*.json),
 * strict processIdentity.pid + startTime verification, and bounded SIGTERM -> SIGKILL.
 */
export async function evictUnresponsiveOwnerLocked(authority, oldMarker, options = {}) {
  const {
    finalPingTimeoutMs,
    sigtermWaitMs = 1_000,
    sigkillWaitMs = 500,
    pollIntervalMs = 50,
    ping = centralMcpPing,
    killProcess = (pid, sig) => process.kill(pid, sig),
    writeStderr = (line) => process.stderr.write(line),
    // Default to the central's own log: an eviction must be durable even when a
    // caller forgets the option, since the relauncher's stderr is not.
    logPath = defaultCentralLogPath(authority)
  } = options;
  // Carry the probe's measured policy into the eviction log when available,
  // while keeping the final confirmation ping explicitly bounded (never scaled
  // up to 15 s) unless the caller overrides finalPingTimeoutMs.
  const policy = options.loadSource
    ? resolvePingPolicy(options)
    : (options.probePolicy ?? resolvePingPolicy(options));
  const silence = options.probeSilence;
  const evidence = silence && { silenceMs: Math.floor(silence.silenceMs), pings: silence.pings };
  const finalTimeoutMs = boundedInt(finalPingTimeoutMs, DEFAULT_FINAL_PING_TIMEOUT_MS, 1, MAX_FINAL_PING_TIMEOUT_MS);
  const boundedSigtermWaitMs = boundedInt(sigtermWaitMs, 1_000, 1, MAX_SIGTERM_WAIT_MS);
  const boundedSigkillWaitMs = boundedInt(sigkillWaitMs, 500, 1, MAX_SIGKILL_WAIT_MS);
  const boundedPollIntervalMs = boundedInt(pollIntervalMs, 50, 1, MAX_POLL_INTERVAL_MS);
  const path = authority.domain.canonicalMarkerLocation;
  const stateDir = authority.stateDirectory ?? oldMarker?.value?.stateDirectory ?? dirname(path);

  // 1. Re-read marker under already-held preclaim. A marker that moved to
  // another inode (successor swap) or another generation is never signalled.
  const freshMarker = readMarkerObservation(path);
  if (!freshMarker) return { evicted: false, reason: 'marker_absent' };
  if (freshMarker.value.generation !== oldMarker.value.generation) {
    return { evicted: false, reason: 'generation_changed', marker: freshMarker.value };
  }

  // 2. Strict target PID identity & /proc liveness check before any HTTP ping
  // (fast-path #677: a dead PID never waits for a lingering socket timeout).
  const identity = freshMarker.value.processIdentity;
  if (!identity || freshMarker.value.pid !== identity.pid) {
    throw new Error('marker_corrupt');
  }
  const initialLiveness = ownerLiveness(freshMarker.value, authority.frame, authority.observe);
  if (initialLiveness === 'unknown') {
    throw new Error('owner_liveness_unknown');
  }
  const targetPid = identity.pid;
  // A process must never signal itself during eviction: matching pid + startTime
  // proves this very process is the live owner.
  if (initialLiveness === 'alive' && targetPid === process.pid) {
    throw new Error('owner_alive');
  }

  // 3. Final bounded confirmation ping for live owners before guards/SIGTERM.
  let finalSample;
  if (initialLiveness === 'alive') {
    const clock = silence && watchPingClock(silence.last);
    let refused = false;
    try {
      const finalPing = await ping(freshMarker.value.endpoint, finalTimeoutMs);
      refused = finalPing.kind === 'dead';
      if (finalPing.kind === 'generation') {
        if (finalPing.generation === freshMarker.value.generation) {
          return { evicted: false, reason: 'healthy', marker: freshMarker.value };
        }
        const latest = readMarkerObservation(path);
        if (
          latest &&
          latest.value.generation === finalPing.generation &&
          latest.value.protocol === 2 &&
          latest.value.root === authority.domain.canonicalRoot
        ) {
          return { evicted: false, reason: 'healthy', marker: latest.value };
        }
      }
    } catch { /* proceed to eviction checks */ }
    finally {
      finalSample = clock?.sample();
      clock?.close();
    }
    if (evidence) evidence.pings++;
    if (silence?.requireSilence && !refused && (silence.refused || finalSample.gaps !== silence.last.gaps)) {
      throw new Error('owner_probe_interrupted');
    }
    const afterPing = readMarkerObservation(path);
    if (!afterPing) return { evicted: false, reason: 'marker_absent' };
    if (afterPing.value.generation !== freshMarker.value.generation) {
      return { evicted: false, reason: 'generation_changed', marker: afterPing.value };
    }
  }

  // 4. O(1) guards: active non-terminal transaction or non-OPEN writer gate (0 reads of operation-*.json).
  const controlPath = join(stateDir, 'component-control.json');
  const control = readState(controlPath, 'componentControl');
  if (control?.value.activeTransaction) {
    const tx = readState(join(stateDir, control.value.activeTransaction), 'componentTransaction')?.value;
    if (!tx || !TERMINAL_TX_STATES.has(tx.state)) {
      throw new Error('eviction_refused_active_transaction');
    }
  }
  let gate;
  try {
    gate = readWriterGate(writerDirectory(authority.domain.canonicalRoot));
  } catch {
    gate = undefined;
  }
  if (gate !== undefined && gate !== 'OPEN') {
    throw new Error('eviction_refused_writer_gate_closed');
  }

  // 5. Re-check the target immediately before signalling: the marker must still
  // name this generation and /proc must still show the SAME process (pid and
  // startTime). An owner that exited, was recycled into another pid, or was
  // succeeded while this eviction waited is retired, never killed.
  const currentMarker = readMarkerObservation(path);
  if (!currentMarker) return { evicted: false, reason: 'marker_absent' };
  if (currentMarker.value.generation !== freshMarker.value.generation) {
    return { evicted: false, reason: 'generation_changed', marker: currentMarker.value };
  }
  const currentLiveness = ownerLiveness(currentMarker.value, authority.frame, authority.observe);
  if (currentLiveness === 'unknown') throw new Error('owner_liveness_unknown');
  if (currentLiveness === 'dead') return retireDeadOwnerLocked(authority, currentMarker, policy, { logPath, writeStderr });
  if (silence?.requireSilence && samplePingClock(finalSample).gaps !== finalSample.gaps) {
    throw new Error('owner_probe_interrupted');
  }

  // 5. Bounded SIGTERM -> SIGKILL escalation of the process re-proven alive above.
  // The signal that actually ended the owner is what the log must name.
  let signal = 'none';
  try { killProcess(targetPid, 'SIGTERM'); signal = 'SIGTERM'; }
  catch (error) { if (error?.code !== 'ESRCH') throw error; }

  const termDeadline = Date.now() + boundedSigtermWaitMs;
  let liveness = ownerLiveness(freshMarker.value, authority.frame, authority.observe);
  while (liveness === 'alive' && Date.now() < termDeadline) {
    await sleepMs(boundedPollIntervalMs);
    liveness = ownerLiveness(freshMarker.value, authority.frame, authority.observe);
  }

  if (liveness === 'alive') {
    // Anti-PID-recycling re-verification right before SIGKILL.
    if (ownerLiveness(freshMarker.value, authority.frame, authority.observe) === 'alive') {
      try { killProcess(targetPid, 'SIGKILL'); signal = 'SIGKILL'; }
      catch (error) { if (error?.code !== 'ESRCH') throw error; }
    }
    const killDeadline = Date.now() + boundedSigkillWaitMs;
    const killPollMs = Math.min(boundedPollIntervalMs, 20);
    liveness = ownerLiveness(freshMarker.value, authority.frame, authority.observe);
    while (liveness !== 'dead' && Date.now() < killDeadline) {
      await sleepMs(killPollMs);
      liveness = ownerLiveness(freshMarker.value, authority.frame, authority.observe);
    }
    if (liveness !== 'dead') {
      throw new Error('eviction_kill_unconfirmed');
    }
  } else if (liveness !== 'dead') {
    throw new Error('eviction_kill_unconfirmed');
  }

  // 6. Remove marker, mark component-control.json CLOSED if matching generation, log to central log and stderr.
  return retireOwnerLocked(authority, freshMarker, {
    policy,
    verb: 'evicted unresponsive owner',
    signal,
    evidence,
    logPath,
    writeStderr
  });
}

/** The load and the budget an unresponsive verdict actually used, for the eviction line. */
function describeLoadPolicy(policy) {
  return `load=${policy.loadavg1 === null ? 'unavailable' : policy.loadavg1} cpu=${policy.cpuCount} loadFactor=${Number(policy.loadFactor.toFixed(2))}`
    + ` pingTimeoutMs=${policy.pingTimeoutMs} pingAttempts=${policy.pingAttempts} startupGraceMs=${policy.startupGraceMs}`;
}

/**
 * Retire an owner PROVEN dead at signal time: no signal is sent, the stale
 * marker is removed under the same guards as an eviction. Caller holds preclaim.
 */
function retireDeadOwnerLocked(authority, marker, policy, { logPath, writeStderr = (line) => process.stderr.write(line) } = {}) {
  return retireOwnerLocked(authority, marker, {
    policy,
    verb: 'retired dead owner',
    signal: 'none',
    logPath,
    writeStderr,
    reason: 'dead_before_signal'
  });
}

/** Shared tail of an eviction: drop the marker, close the control, report once. */
function retireOwnerLocked(authority, marker, { policy, verb, signal = 'none', evidence, logPath, writeStderr = (line) => process.stderr.write(line), reason }) {
  const path = authority.domain.canonicalMarkerLocation;
  const stateDir = authority.stateDirectory ?? marker.value?.stateDirectory ?? dirname(path);
  const controlPath = join(stateDir, 'component-control.json');
  const pid = marker.value.processIdentity?.pid ?? marker.value.pid;
  const generation = marker.value.generation;
  removeMarker(path, marker);
  const latestControl = readState(controlPath, 'componentControl');
  if (
    latestControl &&
    latestControl.value.ownerState === 'ACTIVE' &&
    latestControl.value.sourceGeneration === generation
  ) {
    replaceState(
      controlPath,
      { ...latestControl.value, revision: latestControl.value.revision + 1, ownerState: 'CLOSED' },
      'componentControl',
      latestControl
    );
  }
  const measured = evidence ? ` silenceMs=${evidence.silenceMs} pings=${evidence.pings}` : '';
  const evictionLine =
    `h2a central: ${verb} pid=${pid} generation=${generation} signal=${signal} ${describeLoadPolicy(policy)}${measured}\n`;
  recordEvictionLog(logPath, evictionLine);
  writeStderr(evictionLine);
  return { evicted: true, pid, generation, signal, ...(reason ? { reason } : {}) };
}

export function currentIdentity() {
  const frame = readProcessFrame();
  if (!frame.machineId || !frame.bootId || !frame.pidNamespace || !frame.nsNet || !Number.isSafeInteger(frame.startTime)) throw new Error('authority_namespace_unknown');
  return { machineId: frame.machineId, bootId: frame.bootId, pidNamespace: frame.pidNamespace,
    nsNet: frame.nsNet, startTime: frame.startTime, pid: process.pid };
}
export function canonicalRootPath(path) {
  let cursor = resolve(path); const suffix = [];
  for (;;) {
    try { return join(fs.realpathSync(cursor), ...suffix.reverse()); }
    catch (error) {
      if (error.code !== 'ENOENT' || dirname(cursor) === cursor) throw error;
      suffix.push(basename(cursor)); cursor = dirname(cursor);
    }
  }
}

// This primitive reads a recorded owner, never uses HTTP as a death oracle.
export function observeProcess(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = raw.lastIndexOf(') ');
    const startTime = end >= 0 ? Number(raw.slice(end + 2).split(' ')[19]) : NaN;
    return Number.isSafeInteger(startTime) && startTime >= 0 ? { startTime } : {};
  } catch (error) {
    if (error.code !== 'ENOENT') return {};
    try { fs.readFileSync('/proc/self/stat'); return { absent: true, visible: true }; } catch { return {}; }
  }
}

export function ownerLiveness(marker, current, observe = observeProcess) {
  const recorded = marker.processIdentity;
  if (!recorded) return 'unknown'; // Legacy provenance is not retroactively invented.
  const verdict = classifyDurableProcFrame(recorded, current);
  if (verdict === 'stale-boot') return 'dead';
  if (verdict !== 'current' || recorded.nsNet !== current.nsNet) return 'unknown';
  const proc = observe(recorded.pid);
  if (proc.absent && proc.visible) return 'dead';
  if (!Number.isSafeInteger(proc.startTime)) return 'unknown';
  return proc.startTime === recorded.startTime ? 'alive' : 'dead';
}

export function readMarkerObservation(path) {
  privateDirectory(dirname(path));
  let info;
  try { info = fs.lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o600) throw new Error('private_state_required');
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.uid !== process.getuid() || (opened.mode & 0o777) !== 0o600 ||
      opened.dev !== info.dev || opened.ino !== info.ino) throw new Error('marker_compare_failed');
    const value = JSON.parse(fs.readFileSync(fd, 'utf8'));
    if (value.schemaVersion !== undefined) validate('marker', value);
    else if (!value.endpoint || !value.generation || !Number.isSafeInteger(value.pid) || value.pid < 1) throw new Error('marker_corrupt');
    return { value, dev: opened.dev, ino: opened.ino, digest: digest(value) };
  } finally { fs.closeSync(fd); }
}

export function compareMarker(path, expected) {
  const now = readMarkerObservation(path);
  if (!now || now.dev !== expected.dev || now.ino !== expected.ino || now.digest !== expected.digest ||
    now.value.generation !== expected.value.generation || digest(now.value.publicationEpoch ?? null) !== digest(expected.value.publicationEpoch ?? null)) throw new Error('marker_compare_failed');
  return now;
}
// Caller holds preclaim or a generation's serialized stop critical section.
export function removeMarker(path, expected) {
  compareMarker(path, expected);
  fs.unlinkSync(path);
  const fd = fs.openSync(dirname(path), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } catch (cause) { throw new Error('persistence_indeterminate:reconcile_before_mutation', { cause }); }
  finally { fs.closeSync(fd); }
}

export async function prepareAuthority({ directory, root, physicalPrefix, frame = readProcessFrame(), observe = observeProcess, upgOptions = undefined }) {
  if (process.platform !== 'linux' || ![22, 24].includes(Number(process.versions.node.split('.')[0])) ||
    !process.report.getReport().header.glibcVersionRuntime) throw new Error('authority_profile_unqualified');
  fs.mkdirSync(directory, { mode: 0o700, recursive: true }); privateDirectory(directory);
  const canonicalPrefix = fs.realpathSync(physicalPrefix), canonicalRoot = canonicalRootPath(root);
  assertTrustedPrefixDirectory(canonicalPrefix, process.getuid(), upgOptions);
  const prefixId = digest({ canonicalPrefix, uid: process.getuid() });
  const canonicalMarkerLocation = join(directory, 'marker.json');
  const path = join(directory, 'authority-domain.json');
  const prior = readState(path, 'authorityDomain');
  if (prior && (prior.value.prefixId !== prefixId || prior.value.canonicalRoot !== canonicalRoot || prior.value.uid !== process.getuid())) throw new Error('foreign_installation_authority');
  let stateDirectory = directory, namespaceId = prior?.value.namespaceId ?? randomUUID();
  const managedRoot = join(canonicalPrefix, 'h2a-managed', String(process.getuid()));
  if (fs.existsSync(managedRoot)) {
    privateDirectory(managedRoot);
    const installation = readState(join(managedRoot, 'installation.json'), 'installation')?.value;
    if (!installation || installation.prefixId !== prefixId || installation.canonicalPrefix !== canonicalPrefix ||
      installation.managedRoot !== managedRoot || installation.uid !== process.getuid()) throw new Error('foreign_installation_authority');
    const registryDirectory = join(managedRoot, 'state', 'namespaces');
    fs.mkdirSync(registryDirectory, { recursive: true, mode: 0o700 });
    const registryPath = join(registryDirectory, 'namespace.json');
    let registry = readState(registryPath, 'namespace');
    if (!registry) {
      const candidate = { schemaVersion: 1, namespaceId, prefixId, uid: process.getuid(), canonicalRoot,
        canonicalMarkerLocation, stateDirectory: join(managedRoot, 'state', 'mcp', namespaceId),
        machineIdentity: frame.machineId, authorityDomainReference: 'authority-domain.json' };
      try { registry = publishState(registryPath, candidate, 'namespace'); }
      catch (error) { if (error.code !== 'EEXIST') throw error; registry = readState(registryPath, 'namespace'); }
    }
    if (!registry || registry.value.prefixId !== prefixId || registry.value.canonicalRoot !== canonicalRoot ||
      registry.value.uid !== process.getuid() || registry.value.machineIdentity !== frame.machineId) throw new Error('foreign_installation_authority');
    if (registry.value.canonicalMarkerLocation !== canonicalMarkerLocation) throw new Error('authority_reference_required');
    namespaceId = registry.value.namespaceId; stateDirectory = registry.value.stateDirectory;
    if (prior && prior.value.namespaceId !== namespaceId) throw new Error('authority_namespace_mismatch');
    fs.mkdirSync(stateDirectory, { recursive: true, mode: 0o700 }); privateDirectory(stateDirectory);
  }
  const processFrame = Object.fromEntries(['machineId', 'bootId', 'pidNamespace', 'nsNet'].map(k => [k, frame[k]]));
  const binding = digest({ canonicalMarkerLocation, prefixId, uid: process.getuid() });
  const secret = (purpose, mustExist) => {
    const ref = `${purpose}-key.json`, path = join(stateDirectory, ref);
    let result = readState(path, 'secret');
    if (!result && mustExist) throw new Error('authority_incomplete');
    if (!result) {
      try { result = publishState(path, { schemaVersion: 1, authorityBinding: binding, purpose, key: randomBytes(32).toString('hex') }, 'secret'); }
      catch (error) { if (error.code !== 'EEXIST') throw error; result = readState(path, 'secret'); }
    }
    if (!result || result.value.purpose !== purpose || result.value.authorityBinding !== binding) throw new Error('foreign_installation_authority');
    return { ref, key: Buffer.from(result.value.key, 'hex') };
  };
  // Reject an existing foreign anchor before any publication of auxiliary state.
  if (prior && (prior.value.prefixId !== prefixId || prior.value.canonicalRoot !== canonicalRoot || prior.value.uid !== process.getuid())) throw new Error('foreign_installation_authority');
  const lock = secret('lock', Boolean(prior));
  const auth = secret('authentication', Boolean(prior));
  const domain = establishDomain(path, { schemaVersion: 1, namespaceId, prefixId,
    uid: process.getuid(), canonicalMarkerLocation, canonicalRoot, processFrame,
    lockSecretReference: lock.ref, revision: 1 });
  return { directory, stateDirectory, domain, frame, observe, rootKey: auth.key, lockKey: lock.key, authKeyReference: auth.ref };
}

async function acquireAdmissionPreclaim(authority, startupCandidate) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      return await acquirePreclaim(authority.domain, authority.frame, authority.lockKey, classifyDurableProcFrame);
    } catch (error) {
      if (!startupCandidate || error.cause?.code !== 'EADDRINUSE' || Date.now() >= deadline) throw error;
      const slot = readState(join(authority.stateDirectory, 'startup-reservation.json'), 'startupReservation')?.value;
      // The launched child may get here before its own parent finishes the
      // RESERVED -> STARTING write. Other contenders must still fail closed.
      if (!slot || slot.starterIdentity.pid !== process.ppid ||
          ownerLiveness({ processIdentity: slot.starterIdentity }, authority.frame) !== 'alive' ||
          !(slot.state === 'RESERVED' || (slot.state === 'STARTING' && digest(slot.candidateIdentity) === digest(authority.frame)))) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

export async function admitGeneration(authority, ready, afterPublish = (_publication) => {}, options = {}) {
  const lock = await acquireAdmissionPreclaim(authority, options.startupCandidate);
  try {
    const path = authority.domain.canonicalMarkerLocation;
    const old = readMarkerObservation(path);
    // Unmanaged quiesce-and-swap: the live source stays alive and keeps its
    // marker until this successor atomically replaces it. Only a source that
    // durably declared STANDBY for this exact handover can be replaced.
    const swap = options?.handoverFrom && old?.value.generation === options.handoverFrom.sourceGeneration
      ? verifyHandoverStandby(authority, old, options.handoverFrom) : undefined;
    if (options?.handoverFrom && !swap) throw new Error('handover_source_not_standby');
    if (old && !swap) {
      if (old.value.prefixId && old.value.prefixId !== authority.domain.prefixId) throw new Error('foreign_installation_authority');
      if (options?.evictUnresponsive) {
        const probe = await probeOwnerHealth(path, old, authority, options.probeOptions, true);
        if (probe.status === 'healthy') throw new Error('owner_alive');
        if (probe.status === 'starting') throw new Error('startup_reserved');
        if (probe.status === 'unknown') throw new Error('owner_liveness_unknown');
        if (probe.status === 'unresponsive') {
          // A caller that pinned a tight ping budget (tests, CI, the supervised
          // path) keeps it for the final confirmation ping; otherwise the
          // eviction uses its own bounded default, never the load-scaled probe
          // timeout, so an eviction stays as fast as it was before the verdict
          // became load-aware. Explicit eviction options always win.
          const evicted = await evictUnresponsiveOwnerLocked(authority, old, {
            probePolicy: probe.effective,
            probeSilence: probe.silence,
            ...(probe.effective?.scaled === false ? { finalPingTimeoutMs: probe.effective.pingTimeoutMs } : {}),
            ...options.evictionOptions
          });
          if (!evicted.evicted) {
            if (evicted.reason === 'healthy') throw new Error('owner_alive');
            if (evicted.reason === 'generation_changed') {
              const latest = readMarkerObservation(path);
              if (latest) {
                const recheck = await probeOwnerHealth(path, latest, authority, options.probeOptions, false);
                if (recheck.status === 'healthy') throw new Error('owner_alive');
                if (recheck.status === 'starting') throw new Error('startup_reserved');
                if (recheck.status === 'unknown') throw new Error('owner_liveness_unknown');
                if (recheck.status === 'dead') removeMarker(path, latest);
                else throw new Error('owner_alive');
              }
            }
          }
        } else {
          removeMarker(path, old);
        }
      } else {
        const liveness = ownerLiveness(old.value, authority.frame, authority.observe);
        if (liveness !== 'dead') throw new Error(liveness === 'alive' ? 'owner_alive' : 'owner_liveness_unknown');
        removeMarker(path, old);
      }
    }
    const control = readState(join(authority.stateDirectory, 'component-control.json'), 'componentControl');
    if (control?.value.ownerState === 'ACTIVE') {
      const liveness = ownerLiveness({ processIdentity: control.value.ownerIdentity }, authority.frame, authority.observe);
      if (liveness !== 'dead') throw new Error(liveness === 'alive' ? 'owner_alive' : 'owner_liveness_unknown');
    }
    const epochsPath = join(authority.stateDirectory, 'epochs.json');
    const previous = readState(epochsPath, 'epochs');
    const epochs = { schemaVersion: 1, revision: (previous?.value.revision ?? 0) + 1,
      bootId: authority.frame.bootId, counter: previous?.value.bootId === authority.frame.bootId ? previous.value.counter + 1 : 1 };
    if (previous) replaceState(epochsPath, epochs, 'epochs', previous); else publishState(epochsPath, epochs, 'epochs');
    const value = await ready({ bootId: epochs.bootId, counter: epochs.counter });
    if (value.prefixId !== authority.domain.prefixId || value.namespaceId !== authority.domain.namespaceId ||
      value.root !== authority.domain.canonicalRoot) throw new Error('authority_publication_mismatch');
    let publication;
    if (swap) {
      // Same preclaim: the source can only restore or re-read under it. The
      // compare-and-rename keeps a marker visible at every instant, so no
      // shim observes an absent marker and races ensure() against this swap.
      publication = replaceState(path, value, 'marker', old);
    } else publication = publishState(path, value, 'marker');
    await afterPublish(publication);
    return publication;
  } finally { await lock.release(); }
}

/** Standby proof of a live unmanaged source; caller holds preclaim. */
export function verifyHandoverStandby(authority, observed, handoverFrom) {
  const current = readMarkerObservation(authority.domain.canonicalMarkerLocation);
  if (!current || current.dev !== observed.dev || current.ino !== observed.ino || current.digest !== observed.digest ||
      current.value.generation !== handoverFrom.sourceGeneration) throw new Error('handover_source_not_standby');
  const control = readState(join(authority.stateDirectory, 'component-control.json'), 'componentControl')?.value;
  const standby = readState(join(authority.stateDirectory, 'unmanaged-handover-standby.json'), 'unmanagedHandoverStandby')?.value;
  if (!control || control.sourceGeneration !== handoverFrom.sourceGeneration || control.ownerState !== 'CLOSED' ||
      !standby || standby.handoverId !== handoverFrom.handoverId || standby.sourceGeneration !== handoverFrom.sourceGeneration ||
      digest(standby.sourceProcessIdentity) !== digest(current.value.processIdentity) ||
      digest(control.ownerIdentity) !== digest(current.value.processIdentity)) throw new Error('handover_source_not_standby');
  return true;
}
