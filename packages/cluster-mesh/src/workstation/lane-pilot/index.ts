import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFileCapacityAdmission, evaluateLaneAdmission, type AdmissionProbes } from './admission.js';
import { verifyCallerCgroup, type PeerCredReader } from './caller-cgroup.js';
import { runLanePilotDoctor, type DoctorDeps } from './doctor.js';
import { DEFAULT_WORKSTATION_POLICY, loadWorkstationPolicy, resolveLaneModel, resolveStateDir } from './policy.js';
import { resolveProfileGateDir } from './profile-gate.js';
import { checkNodeRuntimeVersion } from './runtime-pin.js';
import { buildSupervisorServiceArgs, reapOrphanedLanes } from './scope-runner.js';
import { executeSupervisedLane, type SupervisorDeps, type SupervisorRunPlan } from './supervisor.js';
import { writeJsonAtomic } from './teardown.js';
import { claimJob, readJob, saveRefusal, validJob } from './stp-job.js';
import {
  LANE_RECEIPT_SCHEMA, LANE_SLICE,
  type FleetStatusSnapshot, type HeadlessEngineProfile, type HeadlessLaneReceipt,
  type HeadlessLaneRequest, type LaneErrorCode, type LaneOwnershipManifest,
  type LanePilotPort, type WorkstationDoctorReport, type WorkstationPolicy,
} from './types.js';
import { acquireExternalWorktreeLock, verifyDedicatedWorktree } from './worktree.js';

export * from './types.js'; export * from './policy.js'; export * from './worktree.js';
export * from './caller-cgroup.js'; export * from './admission.js'; export * from './profile-gate.js';
export * from './cage-sockets.js'; export * from './cage-mounts.js'; export * from './git-audit.js';
export * from './scope-runner.js'; export * from './teardown.js'; export * from './supervisor.js';
export * from './runtime-pin.js'; export * from './doctor.js';
export * from './profiles/agy.js'; export * from './profiles/vibe.js';
export * from './profiles/stp.js';

const LANE_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const readOpt = (p: string): string | undefined => { try { return readFileSync(p, 'utf8'); } catch { return undefined; } };

export interface LanePilotOptions {
  readonly policy?: WorkstationPolicy; readonly supervisorDeps?: SupervisorDeps;
  readonly admissionProbes?: AdmissionProbes; readonly doctorDeps?: DoctorDeps;
  readonly ipcSocket?: unknown; readonly expectedUid?: number;
  readonly peerCredReader?: PeerCredReader; readonly readCgroup?: (pid: number) => string;
  readonly systemdRunBin?: string; readonly systemdRunTimeoutMs?: number;
}

/** Create the headless workstation lane-pilot port (sibling to `process-pilot`). */
export function createLanePilot(opts: LanePilotOptions = {}): LanePilotPort {
  const getPolicy = (): { ok: true; policy: WorkstationPolicy } | { ok: false; reason: string } => {
    if (opts.policy) return { ok: true, policy: opts.policy };
    const loaded = loadWorkstationPolicy();
    return loaded.ok ? { ok: true, policy: loaded.policy } : { ok: false, reason: loaded.reason };
  };
  const baseReceipt = (req: HeadlessLaneRequest, runId: string, stateDir: string): Omit<HeadlessLaneReceipt, 'state' | 'requestedModel' | 'effectiveModel'> => ({
    schema: LANE_RECEIPT_SCHEMA, runId, laneName: req.laneName, conductor: req.conductor, profile: req.profile,
    retrySafe: false, gateWaitMs: 0, runDurationMs: 0, denials: 0, auditedCommits: [], allowDocker: false,
    networkMode: 'shared-loopback-deferred-m1', nodeVersion: process.versions.node,
    ...(req.profile === 'stp' && { jobId: req.laneName, networkMode: 'none' as const }),
    logs: { stdout: join(stateDir, 'runs', `${runId}.stdout.log`), stderr: join(stateDir, 'runs', `${runId}.stderr.log`) },
    resultPath: join(stateDir, 'runs', `${runId}.result.json`),
  });
  const refused = (req: HeadlessLaneRequest, runId: string, stateDir: string, code: LaneErrorCode, reason: string): HeadlessLaneReceipt => ({
    ...baseReceipt(req, runId, stateDir), state: 'failed', code, reason, requestedModel: req.model ?? '', effectiveModel: '',
  });

  return {
    async launchHeadlessLane(req: HeadlessLaneRequest): Promise<HeadlessLaneReceipt> {
      const runId = `${Date.now()}-${randomBytes(4).toString('hex')}`;
      const polRes = getPolicy();
      if (!polRes.ok) return refused(req, runId, '/tmp', 'lane-cage-unavailable', polRes.reason);
      const policy = polRes.policy, stateDir = resolveStateDir(policy);
      const nodeCheck = checkNodeRuntimeVersion(opts.doctorDeps?.nodeVersion);
      if (!nodeCheck.ok) return refused(req, runId, stateDir, 'lane-runtime-unsupported-node', nodeCheck.reason ?? 'unsupported node');
      if (!LANE_NAME_RE.test(req.laneName) || !LANE_NAME_RE.test(req.conductor)) return refused(req, runId, stateDir, 'lane-worktree-invalid', 'invalid laneName or conductor');
      const caller = verifyCallerCgroup({
        ...(req.callerPid !== undefined ? { callerPid: req.callerPid } : {}),
        ...(opts.ipcSocket !== undefined ? { ipcSocket: opts.ipcSocket } : {}),
        ...(opts.expectedUid !== undefined ? { expectedUid: opts.expectedUid } : {}),
        ...(opts.peerCredReader ? { peerCredReader: opts.peerCredReader } : {}),
        ...(opts.readCgroup ? { readCgroup: opts.readCgroup } : {}),
      });
      if (!caller.ok) return refused(req, runId, stateDir, caller.code, caller.reason);
      const stp = req.profile === 'stp';
      if (stp && !validJob(req)) return refused(req, runId, stateDir, 'lane-job-invalid', 'stp requires a foreground review, a private brief and limits within 30 turns, 600000 tokens and 3 hours');
      const modelRes = resolveLaneModel(policy, req.profile, req.model, req.effort);
      if (!modelRes.ok) return refused(req, runId, stateDir, modelRes.code, modelRes.reason);
      const wt = verifyDedicatedWorktree(req.worktree, req.authorizedRepoRoot);
      if (!wt.ok) return refused(req, runId, stateDir, wt.code, wt.reason);
      reapOrphanedLanes(stateDir);
      if (stp) {
        const prior = await claimJob(stateDir, req, wt.info, { ...baseReceipt(req, runId, stateDir),
          state: 'started', requestedModel: modelRes.model, effectiveModel: '' });
        if (prior) return prior;
      }
      const reject = (code: LaneErrorCode, reason: string) => {
        const receipt = refused(req, runId, stateDir, code, reason);
        return stp ? saveRefusal(receipt) : receipt;
      };
      const lock = acquireExternalWorktreeLock(stateDir, wt.info.worktree);
      if (!lock.ok) return reject(lock.code, lock.reason);
      const capacity = opts.supervisorDeps?.capacity ?? opts.admissionProbes?.capacity ?? createFileCapacityAdmission({ stateDir, policy, generationId: 'lane-pilot' });
      const adm = evaluateLaneAdmission({ policy, role: req.role, conductor: req.conductor }, { ...opts.admissionProbes, capacity });
      if (!adm.admitted) { lock.handle.release(); return reject(adm.code, adm.reason); }
      const runsDir = join(stateDir, 'runs'), runTmp = join(stateDir, 'tmp', runId);
      mkdirSync(runsDir, { recursive: true, mode: 0o700 });
      const resultPath = join(runsDir, `${runId}.result.json`), manifestPath = join(runsDir, `${runId}.lane.json`), doneFile = join(runsDir, `${runId}.done`);
      const plan: SupervisorRunPlan = { runId, req, policy, stateDir, worktree: wt.info, model: modelRes.model, runTmp, resultPath, manifestPath, doneFile, lock: lock.handle };
      if (stp || req.foreground) { lock.handle.stampSupervisor(process.pid); return executeSupervisedLane(plan, { ...opts.supervisorDeps, capacity }); }
      // N3: detached supervisor runs inside its own transient user service, decoupled from caller cgroup.
      const stateFile = join(runsDir, `${runId}.sup-state.json`);
      const lockRef = { lockDir: lock.handle.lockDir, lockFile: lock.handle.lockFile, token: lock.handle.token };
      writeJsonAtomic(stateFile, { ...plan, lock: undefined, lockRef });
      const svc = buildSupervisorServiceArgs({ runId, nodeBin: process.execPath, cliPath: fileURLToPath(new URL('./cli.js', import.meta.url)), supervisorStatePath: stateFile });
      const timeoutMs = opts.systemdRunTimeoutMs ?? 10_000;
      const spawnRes = await new Promise<{ ok: true } | { ok: false; reason: string }>((resolveSpawn) => {
        let settled = false, stderrBuf = '';
        const finishSpawn = (r: { ok: true } | { ok: false; reason: string }) => {
          if (settled) return;
          settled = true; clearTimeout(timer); resolveSpawn(r);
        };
        const child = spawn(opts.systemdRunBin ?? 'systemd-run', [...svc.argv], { stdio: ['ignore', 'ignore', 'pipe'], detached: true });
        const timer = setTimeout(() => {
          try { child.kill('SIGTERM'); } catch { /* exited */ }
          child.stderr?.destroy();
          finishSpawn({ ok: false, reason: `systemd-run timed out after ${timeoutMs}ms` });
        }, timeoutMs);
        timer.unref();
        child.stderr?.on('data', (chunk: Buffer) => { if (stderrBuf.length < 4096) stderrBuf += chunk.toString('utf8'); });
        child.once('error', (err) => finishSpawn({ ok: false, reason: `systemd-run failed: ${err.message}` }));
        child.once('exit', (code, signal) => {
          if (code === 0) finishSpawn({ ok: true });
          else finishSpawn({ ok: false, reason: `systemd-run exited with ${signal ?? code}${stderrBuf.trim() ? `: ${stderrBuf.trim()}` : ''}` });
        });
      });
      if (!spawnRes.ok) {
        try { rmSync(stateFile, { force: true }); } catch { /* best-effort */ }
        lock.handle.release();
        return refused(req, runId, stateDir, 'lane-cage-unavailable', spawnRes.reason);
      }
      writeFileSync(join(runsDir, `${runId}.supervisor-unit`), `${svc.unit}\n`, { mode: 0o600 });
      return { ...baseReceipt(req, runId, stateDir), state: 'started', requestedModel: modelRes.model, effectiveModel: modelRes.model, supervisorUnit: svc.unit };
    },
    async readLaneStatus(query): Promise<HeadlessLaneReceipt | null> {
      const polRes = getPolicy(); if (!polRes.ok) return null;
      if (query.mirrorDir) {
        const raw = readOpt(join(query.mirrorDir, `${query.laneName}.result.json`));
        if (raw) return JSON.parse(raw) as HeadlessLaneReceipt;
      }
      const runsDir = join(resolveStateDir(polRes.policy), 'runs');
      const claimed = LANE_NAME_RE.test(query.laneName) ? readJob(resolveStateDir(polRes.policy), query.laneName) : null;
      const conflictRunId = claimed && readOpt(claimed.resultPath + '.conflict');
      const job = claimed && conflictRunId ? { ...claimed, conflictRunId } : claimed;
      if (!existsSync(runsDir)) return job;
      const time = (id: string) => Number(id.split('-', 1)[0]);
      for (const f of readdirSync(runsDir).filter(n => n.endsWith('.result.json')).sort((a, b) => time(b) - time(a))) {
        if (job && time(f) <= time(job.runId)) break;
        const raw = readOpt(join(runsDir, f)); if (!raw) continue;
        const parsed = JSON.parse(raw) as HeadlessLaneReceipt;
        if (parsed.laneName === query.laneName && parsed.code !== 'lane-job-conflict') return parsed;
      }
      return job;
    },
    async readFleetStatus(): Promise<FleetStatusSnapshot> {
      const polRes = getPolicy();
      const policy = polRes.ok ? polRes.policy : DEFAULT_WORKSTATION_POLICY;
      const runsDir = join(resolveStateDir(policy), 'runs'), lanes: LaneOwnershipManifest[] = [];
      if (existsSync(runsDir)) {
        for (const f of readdirSync(runsDir)) {
          if (!f.endsWith('.lane.json')) continue;
          const raw = readOpt(join(runsDir, f));
          if (raw) { try { lanes.push(JSON.parse(raw) as LaneOwnershipManifest); } catch { /* skip */ } }
        }
      }
      const quotaBlocked: Record<HeadlessEngineProfile, string | null> = { agy: null, vibe: null, stp: null };
      for (const p of ['agy', 'vibe', 'stp'] as const) {
        const dir = resolveProfileGateDir(p);
        quotaBlocked[p] = dir ? (readOpt(join(dir, 'quota-block'))?.trim() ?? null) : null;
      }
      return { slice: LANE_SLICE, activeLanes: lanes.filter((l) => !['done', 'failed', 'stalled'].includes(l.state)).length, lanes, quotaBlocked };
    },
    async runWorkstationDoctor(): Promise<WorkstationDoctorReport> {
      const polRes = getPolicy();
      if (!polRes.ok) return { ok: false, nodeVersion: process.versions.node, checks: [{ name: 'policy', ok: false, detail: polRes.reason }] };
      return runLanePilotDoctor(polRes.policy, opts.doctorDeps);
    },
  };
}
