import { randomBytes } from 'node:crypto';
import type { ClockWatcher } from '../config/startup.ts';
import { brokerAuthBootCapMs } from './broker-generation.ts';
import type { ClockProbe } from './clock-probe.ts';
import { clockReadGuardMs, samplesContinuous, type QualifiedClockPort, type QualifiedClockSample } from './qualified-clock.ts';

const validityMs = 1_500;
const timeoutMs = 500;
const tripMs = 50;

interface Round {
  nodeUid: string;
  sequence: number;
  bootTimeMs: number;
  utcMs: number;
  errorMs: number;
  rhoPpm: number;
  allowanceMs: number;
}

function safe(round: Round, now: QualifiedClockSample): boolean {
  const age = now.bootTimeMs - round.bootTimeMs;
  if (age < 0 || age >= 450_000) return false;
  const growth = (ms: number) => round.rhoPpm * ms / 1_000_000;
  // Project from the original measurement through detection (including
  // transport and enforcement), then a whole grant even if close is lost.
  const projected = tripMs + growth(age + validityMs + brokerAuthBootCapMs) + round.allowanceMs;
  return round.errorMs + growth(age) + round.allowanceMs <= tripMs &&
    projected < 100 && projected <= now.utcErrorBoundMs &&
    Math.abs(now.utcMs - round.utcMs - age) <= clockReadGuardMs + growth(age);
}

export function createClockMonitor(
  watcher: ClockWatcher, bootId: string, raw: QualifiedClockPort, probe: ClockProbe,
  onLoss: () => void, monotonic = () => performance.now(),
) {
  let round: Round | undefined;
  let counter = -1;
  let validFrom: number | undefined;
  let previous: QualifiedClockSample | undefined;
  let previousTick: number | undefined;
  let flight: AbortController | undefined;
  let stopped = false;
  let failed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;

  function lose(): null {
    clearTimeout(expiry);
    previous = undefined;
    validFrom = undefined;
    flight?.abort();
    if (!failed && !stopped) {
      failed = true;
      onLoss();
    }
    return null;
  }

  function read() {
    const now = raw.sample();
    const tick = monotonic();
    if (!now || (previous && (!samplesContinuous(previous, now) ||
        now.bootTimeMs - previous.bootTimeMs + clockReadGuardMs < tick - previousTick!))) return lose();
    // Keep an independent progress anchor across rapid reads within one tick.
    if (!previous || previous.bootTimeMs !== now.bootTimeMs) {
      previous = now;
      previousTick = tick;
    }
    if (validFrom !== undefined && (!round || now.bootTimeMs - validFrom >= validityMs ||
        !safe(round, now))) return lose();
    return now;
  }

  function accept(data: unknown, nonce: string, now: QualifiedClockSample): boolean {
    if (!data || typeof data !== 'object') return false;
    const v = data as Record<string, unknown>;
    if (v.nonce !== nonce || v.inventory !== watcher.inventory || v.revision !== watcher.revision ||
        v.nodeName !== watcher.nodeName || v.bootId !== bootId ||
        typeof v.nodeUid !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(v.nodeUid) || (round && v.nodeUid !== round.nodeUid) ||
        typeof v.redEvents !== 'number' || !Number.isSafeInteger(v.redEvents) || v.redEvents < 0 || v.redEvents < counter) return false;
    const missed = counter >= 0 && counter !== v.redEvents;
    counter = v.redEvents;
    if (missed || v.fleetGreen !== true || v.hostGreen !== true ||
        typeof v.sources !== 'number' || !Number.isSafeInteger(v.sources) || v.sources < 2 ||
        typeof v.windowMaxMs !== 'number' || !(v.windowMaxMs >= 0 && v.windowMaxMs <= tripMs)) return false;
    const { nodeUid, sequence, bootTimeMs, utcMs, errorMs, rhoPpm, allowanceMs } = v as unknown as Round;
    if (![sequence, bootTimeMs, utcMs, errorMs, rhoPpm, allowanceMs].every(n => Number.isFinite(n) && n >= 0) ||
        !Number.isSafeInteger(sequence) || sequence !== Math.floor(bootTimeMs) ||
        rhoPpm === 0 || allowanceMs !== 0) return false;
    const next = { nodeUid, sequence, bootTimeMs, utcMs, errorMs, rhoPpm, allowanceMs };
    if (round && (sequence < round.sequence || (sequence === round.sequence
      ? JSON.stringify(round) !== JSON.stringify(next)
      : bootTimeMs <= round.bootTimeMs))) return false;
    if (!safe(next, now)) return false;
    round = next;
    return true;
  }

  async function poll() {
    if (flight || stopped) return;
    const start = read();
    if (!start) return;
    const nonce = randomBytes(32).toString('hex');
    const controller = flight = new AbortController();
    const timer = setTimeout(lose, timeoutMs);
    try {
      const data = await probe(nonce, controller.signal);
      if (stopped || controller.signal.aborted) return;
      const now = read();
      if (!now || now.bootTimeMs - start.bootTimeMs >= timeoutMs || !accept(data, nonce, now)) {
        lose();
        return;
      }
      // An idle broker must also close sockets at expiry even if the next
      // poll starts late. sample() independently enforces this after suspend.
      clearTimeout(expiry);
      expiry = setTimeout(lose, validityMs - (now.bootTimeMs - start.bootTimeMs)).unref();
      validFrom = start.bootTimeMs;
      failed = false;
    } catch { lose(); }
    finally { clearTimeout(timer); flight = undefined; }
  }

  return {
    sample: () => validFrom === undefined ? null : read(),
    poll,
    start() {
      interval ??= setInterval(() => void poll(), 1_000).unref();
      return poll();
    },
    stop() {
      stopped = true;
      clearInterval(interval);
      clearTimeout(expiry);
      validFrom = undefined;
      flight?.abort();
    },
  };
}
