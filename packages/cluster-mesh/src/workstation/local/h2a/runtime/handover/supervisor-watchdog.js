import { constants, existsSync, mkdirSync, writeSync } from 'node:fs';
import { appendFile, readdir, stat, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { workspaceRoot } from '../scoped-temp.mjs';
import { describeMutationHolder, watchMutationHolder } from './mutation.js';
import { privateDirectory } from './state.js';

export const DEFAULT_WATCHDOG_INTERVAL_MS = 2_000;
export const DEFAULT_WATCHDOG_TIMEOUT_MS = 1_000;
export const DEFAULT_WATCHDOG_MAX_FAILURES = 3;

export function watchdogThresholds(env) {
  const ignored = [];
  const bounded = (key, min, max, fallback) => {
    const raw = env?.[key];
    if (raw === undefined || raw === '') return fallback;
    const value = /^[0-9]{1,5}$/.test(raw) ? Number(raw) : NaN;
    if (value >= min && value <= max) return value;
    ignored.push(key);
    return fallback;
  };
  return {
    timeoutMs: bounded('H2A_CENTRAL_WATCHDOG_TIMEOUT_MS', 1_000, 30_000, DEFAULT_WATCHDOG_TIMEOUT_MS),
    maxFailures: bounded('H2A_CENTRAL_WATCHDOG_MAX_FAILURES', 3, 20, DEFAULT_WATCHDOG_MAX_FAILURES),
    ignored
  };
}

const WATCHDOG_MESSAGE = 'h2a mcp-central-serve: event_loop_unresponsive (watchdog), exiting 1 for supervisor restart\n';

const REPORT_SIGNAL = 'SIGUSR2';
const REPORT_WAIT_MS = 600;
const REPORT_LIMIT = 5;

function redactReport() {
  const report = process.report;
  if (typeof report?.excludeEnv !== 'boolean') return false;
  report.excludeEnv = true;
  if ('excludeNetwork' in report) report.excludeNetwork = true;
  return report.excludeEnv === true;
}

function armReport(logDirectory) {
  try {
    const report = process.report;
    if (typeof report?.excludeEnv !== 'boolean') {
      writeSync(2, 'freeze report disabled: excludeEnv unsupported\n');
      return;
    }
    // The central may have fallen back to a checkout-local runtime directory.
    const directory = join(logDirectory, 'freeze-reports');
    if (existsSync(join(workspaceRoot(directory), '.git'))) return;
    privateDirectory(logDirectory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    privateDirectory(directory);
    const filename = `freeze-${Date.now()}-${process.pid}.json`;
    const settings = { directory, filename, signal: REPORT_SIGNAL, reportOnSignal: true };
    const previous = { excludeEnv: report.excludeEnv };
    if ('excludeNetwork' in report) previous.excludeNetwork = report.excludeNetwork;
    for (const key of Object.keys(settings)) previous[key] = report[key];
    if (!redactReport()) return;
    Object.assign(report, settings);
    return {
      file: join(directory, filename),
      stop() {
        report.reportOnSignal = false;
        Object.assign(report, previous);
      }
    };
  } catch { /* evidence must never prevent watchdog startup */ }
}

async function requestReport(file) {
  process.kill(process.pid, REPORT_SIGNAL);
  await delay(50);
  // Node dispatches report signals on the blocked event loop. Interrupt V8
  // locally to capture the actual JS frames even inside Atomics.wait. No port.
  const written = await stat(file).catch(() => null);
  if (!written) {
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connectToMainThread();
    try {
      await session.post('Runtime.evaluate', {
        expression: "process.report.excludeEnv === true && process.report.writeReport(undefined, new Error('watchdog freeze'))"
      });
    } finally { session.disconnect(); }
  }
  // Leave the last five intact if a native call prevented report generation.
  await stat(file);
  const directory = dirname(file);
  const files = (await readdir(directory)).filter(name => /^freeze-\d{13}-\d+\.json$/.test(name));
  await Promise.all(files.sort().slice(0, -REPORT_LIMIT).map(name => unlink(join(directory, name))));
}

async function captureFreeze({ logDirectory, holder, file }) {
  const line = `h2a mcp-central: mutation_lock ${describeMutationHolder(holder)}\n`;
  const flag = constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;
  await Promise.all([
    appendFile(join(logDirectory, 'mcp-central.log'), line, { mode: 0o600, flag }),
    file && requestReport(file)
  ]);
}

if (!isMainThread && workerData && workerData.__h2aSupervisorWatchdog === true) {
  const {
    endpoint,
    intervalMs = DEFAULT_WATCHDOG_INTERVAL_MS,
    timeoutMs = DEFAULT_WATCHDOG_TIMEOUT_MS,
    maxFailures = DEFAULT_WATCHDOG_MAX_FAILURES,
    forceKillGraceMs = 150
  } = workerData;
  // Node embeds worker reports with per-isolate redaction settings.
  if (workerData.evidence?.file) redactReport();
  const pingUrl = new URL('/_h2a-central/ping', endpoint).href;
  let stopping = false;
  let consecutiveFailures = 0;
  let timer = null;

  parentPort?.on('message', (msg) => {
    if (msg && msg.type === 'stop') {
      stopping = true;
      if (timer) clearTimeout(timer);
      process.exit(0);
    }
  });

  const schedule = (ms) => {
    if (stopping) return;
    timer = setTimeout(probe, ms);
  };

  const triggerFailureExit = () => {
    if (stopping) return;
    stopping = true;
    try { writeSync(2, WATCHDOG_MESSAGE); } catch { /* ignore stderr write failure */ }
    try { parentPort?.postMessage({ type: 'unresponsive' }); } catch { /* ignore */ }
    // Give a responsive main thread a brief window to call process.exit(1) cleanly;
    // if the main thread is synchronously frozen (Atomics.wait / CPU spin), Node's
    // Worker process.exit(1) only exits the worker thread, so escalate to SIGKILL
    // on the process so systemd Restart=on-failure restarts the unit (< 7s at default thresholds).
    const kill = () => {
      try { process.kill(process.pid, 'SIGKILL'); } catch { /* ignore */ }
      process.exit(1);
    };
    setTimeout(() => {
      if (!workerData.evidence) return kill();
      setTimeout(kill, REPORT_WAIT_MS);
      captureFreeze(workerData.evidence).then(kill, () => { /* deadline remains armed */ });
    }, forceKillGraceMs);
  };

  const probe = async () => {
    timer = null;
    if (stopping) return;
    try {
      const response = await fetch(pingUrl, { signal: AbortSignal.timeout(timeoutMs) });
      if (response.ok) {
        const body = await response.json().catch(() => null);
        if (body && typeof body.generation === 'string' && body.generation.length > 0) {
          consecutiveFailures = 0;
          schedule(intervalMs);
          return;
        }
      }
      consecutiveFailures++;
    } catch {
      consecutiveFailures++;
    }
    if (stopping) return;
    if (consecutiveFailures >= maxFailures) {
      triggerFailureExit();
      return;
    }
    schedule(Math.min(500, intervalMs));
  };

  schedule(intervalMs);
}

/**
 * Start an OS-thread Worker watchdog probing `/_h2a-central/ping` on loopback.
 * Runs in its own libuv loop independent of main-thread freezes.
 */
export function startSupervisorWatchdog({
  endpoint,
  intervalMs = DEFAULT_WATCHDOG_INTERVAL_MS,
  timeoutMs = DEFAULT_WATCHDOG_TIMEOUT_MS,
  maxFailures = DEFAULT_WATCHDOG_MAX_FAILURES,
  root = '', logDirectory = '', env = process.env,
  onUnresponsive = undefined
}) {
  const watch = root && logDirectory && env.H2A_CENTRAL_FREEZE_REPORT !== '0' ? watchMutationHolder(root) : null;
  const report = watch && armReport(logDirectory);
  const worker = new Worker(new URL(import.meta.url), {
    execArgv: [],
    workerData: {
      __h2aSupervisorWatchdog: true,
      evidence: watch && { logDirectory, holder: watch.holder, file: report?.file },
      endpoint,
      intervalMs,
      timeoutMs,
      maxFailures
    }
  });
  let stopped = false;
  worker.on('message', (msg) => {
    if (stopped || !msg || msg.type !== 'unresponsive') return;
    if (typeof onUnresponsive === 'function') onUnresponsive();
    else process.exit(1);
  });
  worker.unref();
  return {
    worker,
    async stop() {
      if (stopped) return;
      stopped = true;
      try { worker.postMessage({ type: 'stop' }); } catch { /* ignore */ }
      await worker.terminate().catch(() => {});
      watch?.stop();
      report?.stop();
    }
  };
}
